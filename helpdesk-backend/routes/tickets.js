const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const config = require("../config/config");
const { roleLike, isSharedAccount } = require("../services/userStore");
const { requireAuth } = require("../middleware/auth");
const { emit } = require("../services/notifications");
const { ticketNewKind } = require("../config/notifications");

const ALLOWED_MIME = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
]);
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15 МБ

const departments = require("../config/departments");
const { isHidden } = require("../services/executorGroups");

const TITLE_MAX = 50;
const DESCRIPTION_MAX = 140;
const COMMENT_MAX = 5000;

// Допустимые значения — те же, что в CHECK-ограничениях db/schema.sql.
// Проверяем их здесь, до похода в базу: иначе произвольная строка от
// клиента доезжала до SQLite, роняла запрос на CHECK и возвращала 500
// вместо внятного 400 — а строка при этом успевала осесть в
// status_history (у той таблицы CHECK нет) и потом отрисовывалась в
// истории заявки на фронтенде.
// deferred — «Отложена»: не значение колонки status, а отметка tickets.deferred у открытой
// заявки (см. schema.sql). Наружу — как обычный статус, через EFFECTIVE_STATUS_SQL.
const STATUSES = new Set(["new", "progress", "deferred", "closed"]);
const EFFECTIVE_STATUS_SQL = "CASE WHEN t.deferred = 1 AND t.status != 'closed' THEN 'deferred' ELSE t.status END";
const effectiveStatus = (t) => (t.deferred && t.status !== "closed" ? "deferred" : t.status);
// «Отложена» видят только те, кто заявкой управляет (исполнители отдела, администратор).
// Автору и остальным отложенная заявка показывается «в работе»: для сотрудника она по-прежнему
// выполняется, а то, что её отложили, — внутренняя кухня исполнителей.
const viewStatus = (status, manages) => (status === "deferred" && !manages ? "progress" : status);
// Откладывать можно только заявки отдела ИТ: отложенные нужны только ему. У ИТ208, ХОЗ, ЕГРПО и
// остальных ни статуса «Отложена», ни вкладки «Отложенные» нет.
const DEFER_ROLE = "it";
const canDefer = (category) => roleOfDept(category) === DEFER_ROLE;
const PRIORITIES = new Set(["low", "medium", "high", "critical"]);

// Идентификатор заявки в URL — только положительное целое. Проверять
// обязательно ДО любой работы с ним: :id подставлялся в путь папки для
// вложений, и значение вида "..%2f..%2f" уводило запись файла за пределы
// каталога загрузок.
function parseTicketId(raw) {
  if (!/^[1-9]\d{0,17}$/.test(String(raw))) return null;
  return Number(raw);
}

// Короткие необязательные поля (кабинет, добавочный): null — не заполнено,
// false — слишком длинное/не текст, иначе — обрезанная по краям строка.
const SHORT_FIELD_MAX = 50;
// ФИО заявителя под общей аварийной учёткой.
const REQUESTER_MAX = 120;
// Автор заявки для показа: под общей учёткой — вписанное ФИО с пометкой, иначе — ФИО учётки.
const AUTHOR_NAME_SQL = "CASE WHEN t.requester_name IS NOT NULL AND t.requester_name != '' THEN t.requester_name || ' (общая учётка)' ELSE creator.full_name END";

function optionalShortText(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > SHORT_FIELD_MAX) return false;
  return value.trim() || null;
}

// Карты выводятся из config/departments.js — добавили туда новый отдел,
// здесь ничего трогать не нужно.
// Справочник живой: группу, заведённую из панели, он получает сразу, поэтому
// здесь не карты, снятые при загрузке, а поиск в нём на каждый вызов.
const prefixOfDept = (name) => (departments.byName(name) || {}).prefix;
const roleOfDept = (name) => (departments.byName(name) || {}).role;
const deptOfRole = (role) => (departments.byRole(role) || {}).name;
// Отдел по умолчанию — для строк без категории (наследие ранних версий).
const defaultDeptRole = () => departments[0].role;
const defaultDepartment = () => departments[0].name;

// --- Оповещения по заявке ---------------------------------------------------
//
// Подстановки для писем собираются в одном месте: если каждая категория
// выбирала бы поля сама, набор {{переменных}} между письмами разъехался бы, и
// редактор шаблонов начал бы обещать то, чего в payload нет.

const PRIORITY_LABEL = { low: "низкая", medium: "обычная", high: "высокая", critical: "критическая" };
// Статусов ровно три. Прежние «ожидание», «выполнена» и «отменена» убраны: на
// практике «ожидание» от «в работе» никто не отличал, а «выполнена» и «отменена»
// обе означали, что заявкой больше не занимаются, то есть «закрыта». Старые
// значения в существующих базах переводятся при запуске (см. migrateStatuses в
// db/init.js), а в истории заявок остаются как были — переписывать прошлое
// незачем, для показа их подписи хранит клиент.
const STATUS_LABEL = { new: "новая", progress: "в работе", deferred: "отложена", closed: "закрыта" };
// Завершающий статус: у него своё письмо — «ваша заявка закрыта» читается
// совсем не так, как «статус изменён на в работе».
const DONE_STATUSES = new Set(["closed"]);

// forAuthor — письмо уходит автору заявки: статус «отложена» ему не показываем (см. viewStatus).
function ticketPayload(db, ticketId, { forAuthor = false } = {}) {
  const t = db.prepare(`
    SELECT t.display_id, t.title, t.description, t.room, t.priority, ${EFFECTIVE_STATUS_SQL} AS status,
           c.name AS category, ${AUTHOR_NAME_SQL} AS created_by_name,
           assignee.full_name AS assigned_to_name
    FROM tickets t
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN users creator ON creator.id = t.created_by
    LEFT JOIN users assignee ON assignee.id = t.assigned_to
    WHERE t.id = ?
  `).get(ticketId);
  if (!t) return {};
  return {
    "номер": t.display_id,
    "тема": t.title,
    "описание": t.description || "",
    "автор": t.created_by_name || "",
    "кабинет": t.room || "—",
    "важность": PRIORITY_LABEL[t.priority] || t.priority,
    "отдел": t.category || "",
    "статус": STATUS_LABEL[viewStatus(t.status, !forAuthor)] || t.status,
    "исполнитель": t.assigned_to_name || "не назначен",
    // Без PUBLIC_URL ссылку собрать не из чего — тогда подсказка, где искать.
    "ссылка": config.publicUrl ? `${config.publicUrl}/#detail/${ticketId}` : `«Центр» → заявка ${t.display_id}`,
  };
}

const ticketSubject = (payload) => `${payload["номер"]} — ${payload["тема"]}`;

// Кому зажечь бейдж у «Входящих заявок». Это персональная отметка, поэтому
// исполнителей ищем по роли отдела: очередь разбирает любой из них.
// Сотрудники отдела — по СПИСКУ отделов, а не по единственной роли: человек
// может состоять и в ИТ, и в ХОЗ, и уведомления о новых заявках должны
// приходить ему по обоим.
const deptUserIds = (db, role, exceptId) =>
  db.prepare("SELECT id FROM users WHERE roles LIKE ? AND id != ?")
    .all(roleLike(role), exceptId || 0).map((u) => u.id);

/** Названия отделов, в которых человек исполнитель. Пусто — он не исполнитель. */
function userDepts(user) {
  const roles = user.roles && user.roles.length ? user.roles : (user.role ? [user.role] : []);
  return roles.map((r) => deptOfRole(r)).filter(Boolean);
}

// Единое правило видимости конкретной заявки, используется во всех местах,
// где нужно решить "может ли этот человек её увидеть/менять":
// — администратор видит всё (признак is_admin, выдаётся группой из .env);
// — исполнитель видит очереди ВСЕХ отделов, где он состоит, ПЛЮС собственные
//   заявки в любом отделе (если сотрудник хозотдела сам завёл заявку в ИТ, он
//   её не теряет);
// — все остальные — только то, что сами создали или на что назначены.
function canAccessTicket(user, ticket) {
  if (user.is_admin) return true;
  // Общая аварийная учётка: под ней подают заявки разные люди — чужие (да и свои
  // прошлые) им не видны. Только создать заявку и приложить к ней файлы.
  if (isSharedAccount(user)) return false;
  if (userDepts(user).includes(ticket.category)) return true;
  return ticket.created_by === user.id || ticket.assigned_to === user.id;
}

// Общая аварийная учётка и заявка, которую под ней только что подали: к ней ещё можно
// приложить файлы и скачать служебную записку (форма делает это сразу после отправки).
const SHARED_FRESH_MS = 30 * 60 * 1000;
function sharedJustCreated(user, ticket) {
  return isSharedAccount(user) && ticket.created_by === user.id
    && Date.now() - Date.parse(`${String(ticket.created_at).replace(" ", "T")}Z`) < SHARED_FRESH_MS;
}

// Право МЕНЯТЬ заявку (статус, исполнитель, приоритет) — уже, чем право её
// видеть: только администраторы и исполнители того отдела, куда заявка заведена.
// Ровно это и показывает фронтенд (блок "Управление" виден по тому же
// условию), но раньше проверка была только на клиенте — по API заявитель
// мог сменить статус, приоритет и назначить исполнителем кого угодно.
function canManageTicket(user, ticket) {
  if (user.is_admin) return true;
  return userDepts(user).includes(ticket.category);
}

module.exports = function ticketRoutes(db) {
  const router = express.Router();
  router.use(requireAuth);

  // Заявка из :id с именем отдела — то, с чем работают проверки прав.
  //
  // Раньше этот запрос и три проверки за ним были скопированы в пять
  // обработчиков, и правка правила доступа в одном из них не доезжала до
  // остальных. Теперь отказ у всех одинаковый: кривой номер — 400, нет заявки —
  // 404, нет прав — 403 (см. тест «все маршруты одной заявки отказывают одинаково»).
  //
  // Ответ об отказе отправляет сама и возвращает null — вызывающему остаётся
  // только выйти. `can` — какое право нужно: видеть (по умолчанию) или управлять.
  function ticketFromParams(req, res, { can = canAccessTicket, denied = "Недостаточно прав" } = {}) {
    const id = parseTicketId(req.params.id);
    if (id === null) {
      res.status(400).json({ error: "Некорректный идентификатор заявки" });
      return null;
    }
    const ticket = db.prepare(`
      SELECT t.*, c.name AS category FROM tickets t
      LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ?
    `).get(id);
    if (!ticket) {
      res.status(404).json({ error: "Заявка не найдена" });
      return null;
    }
    if (!can(req.session.user, ticket)) {
      res.status(403).json({ error: denied });
      return null;
    }
    return ticket;
  }

  const upload = multer({
    // Имя файла в multipart приходит байтами UTF-8, а busboy по умолчанию
    // читает их как latin1 — и «записка.txt» оседала в базе как
    // «Ð·Ð°Ð¿Ð¸Ñ\x81ÐºÐ°.txt». В организации, где по-русски названо всё,
    // это означало искажённое имя у каждого вложения — и в карточке, и при
    // скачивании. Одна строка вместо ручного перекодирования Buffer из latin1:
    // так правка не сломается, если multer однажды сменит умолчание.
    defParamCharset: "utf8",
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        // req.ticket проставлен в authorizeAttachment ниже — там же :id уже
        // проверен как целое число, поэтому в путь не может попасть ни "..",
        // ни слэш. Собирать путь напрямую из req.params.id нельзя: Express
        // отдаёт параметр уже раскодированным, и "..%2f..%2f" превращался в
        // настоящий переход по каталогам (файл уезжал за пределы uploads/).
        const dir = path.join(config.uploadsDir, "tickets", String(req.ticket.id));
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        const safe = Date.now() + "_" + path.basename(file.originalname).replace(/[^\w.\-]+/g, "_");
        cb(null, safe);
      },
    }),
    limits: { fileSize: MAX_FILE_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
      if (!ALLOWED_MIME.has(file.mimetype)) {
        return cb(new Error("Недопустимый тип файла"));
      }
      cb(null, true);
    },
  });

  // Проверка прав ДО multer: иначе файл успевал записаться на диск ещё до
  // того, как выяснится, что заявки нет или доступа к ней нет.
  // Общая аварийная учётка заявку не видит (canAccessTicket), но файлы к только что
  // поданной приложить должна: форма отправляет их сразу после создания.
  const canAttach = (user, ticket) => canAccessTicket(user, ticket) || sharedJustCreated(user, ticket);

  function authorizeAttachment(req, res, next) {
    const ticket = ticketFromParams(req, res, { can: canAttach, denied: "Недостаточно прав на прикрепление файлов к этой заявке" });
    if (!ticket) return;
    req.ticket = ticket;
    // ?comment_id= — файл к комментарию (скриншот, документ): только к своему комментарию этой же
    // заявки. Видимость такого файла — как у комментария (внутренняя заметка — только тем, кто ведёт
    // заявку; см. getTicketDetail и скачивание ниже).
    if (req.query.comment_id !== undefined) {
      const commentId = parseTicketId(String(req.query.comment_id));
      const comment = commentId === null ? null
        : db.prepare("SELECT id, user_id FROM comments WHERE id = ? AND ticket_id = ?").get(commentId, ticket.id);
      if (!comment || comment.user_id !== req.session.user.id) {
        return res.status(403).json({ error: "Файл можно приложить только к своему комментарию в этой заявке" });
      }
      req.commentId = comment.id;
    }
    next();
  }

  // GET /api/tickets?status=&category=&q=&mine=1&page=N
  // status: пусто = открытые, кроме отложенных; "deferred" = отложенные; "archive" = закрытые;
  // "all" = вообще без фильтра по статусу (для дашборда); конкретное
  // значение = точное совпадение.
  // mine=1 — "Мои заявки": строго то, что человек сам создал, независимо
  // от роли и отдела. Без mine — "Входящие": для it это вообще все заявки,
  // для исполнителя (hoz/egrpo/...) — очередь именно его отдела, для
  // обычного пользователя — то, что он создал или на что назначен.
  router.get("/", (req, res) => {
    // Повторённый параметр (?status=a&status=b) Express отдаёт массивом, а
    // node:sqlite умеет привязывать только скаляры и падал бы на нём — берём
    // строку в любом случае.
    const asText = (v) => (Array.isArray(v) ? v[0] : v);
    const status = asText(req.query.status);
    const category = asText(req.query.category);
    const q = asText(req.query.q);
    const mine = asText(req.query.mine);
    const page = asText(req.query.page);
    const user = req.session.user;
    // Общая аварийная учётка списков не видит: под ней подают заявки разные люди.
    if (isSharedAccount(user)) return res.json({ tickets: [], total: 0, limit: 50, page: 1, pages: 1 });

    if ([status, category, q, page].some((v) => v !== undefined && typeof v !== "string")) {
      return res.status(400).json({ error: "Некорректные параметры фильтра" });
    }
    if (page !== undefined && page !== "" && !/^[1-9]\d{0,6}$/.test(page)) {
      return res.status(400).json({ error: "Некорректный номер страницы" });
    }

    const clauses = [];
    const params = {};

    // Вкладка «Отложенные» — только во «Входящих» исполнителя и администратора. В «Моих заявках» и у
    // сотрудника без отдела отложенные лежат в открытых и выглядят «в работе» (см. viewStatus).
    const deferredTab = mine !== "1" && (Boolean(user.is_admin) || userDepts(user).some(canDefer));
    if (status === "archive") { clauses.push("t.status = 'closed'"); }
    else if (status === "deferred") { clauses.push(deferredTab ? "t.status != 'closed' AND t.deferred = 1" : "0"); }
    else if (status === "progress" && !deferredTab) { clauses.push("t.status != 'closed' AND (t.status = 'progress' OR t.deferred = 1)"); }
    else if (status && status !== "all") { clauses.push("t.status = @status AND t.deferred = 0"); params.status = status; }
    else if (!status) { clauses.push(deferredTab ? "t.status != 'closed' AND t.deferred = 0" : "t.status != 'closed'"); }

    if (category) { clauses.push("c.name = @category"); params.category = category; }
    if (q) { clauses.push("(t.title LIKE @q OR t.display_id LIKE @q)"); params.q = `%${q}%`; }

    if (mine === "1") {
      clauses.push("t.created_by = @uid");
      params.uid = user.id;
    } else if (user.is_admin) {
      // "Входящие" для администратора — без ограничений, видит все отделы.
      // Исполнитель отдела ИТ сюда не попадает: его отсекает следующая ветка,
      // и он видит очередь своего отдела, как исполнители остальных отделов.
    } else if (userDepts(user).length) {
      // Отделов может быть несколько — во «Входящих» показываем очереди всех,
      // где человек исполнитель.
      const depts = userDepts(user);
      const места = depts.map((_, i) => `@dept${i}`).join(", ");
      clauses.push(`c.name IN (${места})`);
      depts.forEach((name, i) => { params[`dept${i}`] = name; });
    } else {
      clauses.push("(t.created_by = @uid OR t.assigned_to = @uid)");
      params.uid = user.id;
    }

    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";

    // Предел на выдачу.
    //
    // Раньше маршрут отдавал ВСЮ таблицу. На 5000 заявок это 1,27 МБ ответа и
    // 22-30 мс, которые node:sqlite и сериализация JSON держат синхронно — то
    // есть платформа в это время не отвечает никому: ни другому сотруднику, ни
    // проксируемому модулю. А список опрашивается таймером раз в 20 секунд с
    // КАЖДОГО открытого рабочего места: при десяти таких местах замеренная
    // задержка цикла событий доходила до 149 мс. Кэш браузера тут не помогает —
    // ответ 304 стоит столько же, потому что тело всё равно строится: по нему
    // считается ETag.
    //
    // Заявок только прибывает: маршрута удаления в платформе нет вовсе.
    //
    // Поэтому список — по страницам. Раньше отдавались первые 200 строк с
    // подписью «200 из N — уточните фильтр», и до более старых заявок можно было
    // добраться только поиском.
    const PAGE_SIZE = 50;

    // Полное число нужно подписи «N заявок»: без него на экране было бы
    // написано «200 заявок» независимо от того, сколько их на самом деле.
    // Отдельный COUNT дешевле выдачи строк — он не собирает тексты и не ходит
    // в users за именами.
    const total = db.prepare(`
      SELECT COUNT(*) AS n
      FROM tickets t
      LEFT JOIN categories c ON c.id = t.category_id
      ${where}
    `).get(params).n;

    // Страница за пределами списка (заявки закрыли, фильтр сузился, пока человек
    // смотрел пятую) — отдаём последнюю, а не пустую: пустая страница выглядит
    // как «заявок нет».
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const pageNum = Math.min(Number(page) || 1, pages);

    // Наборы параметров РАЗНЫЕ: node:sqlite отвергает именованный параметр,
    // которого нет в запросе («Unknown named parameter»), поэтому один объект
    // на оба запроса подать нельзя.
    const rows = db.prepare(`
      SELECT t.id, t.display_id, t.title, t.priority, ${EFFECTIVE_STATUS_SQL} AS status, t.room, t.extension,
             t.created_at, t.updated_at,
             c.name AS category,
             ${AUTHOR_NAME_SQL} AS created_by, creator.ad_login AS created_by_login,
             assignee.full_name AS assigned_to
      FROM tickets t
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN users creator ON creator.id = t.created_by
      LEFT JOIN users assignee ON assignee.id = t.assigned_to
      ${where}
      -- t.id — для однозначного порядка: у updated_at точность в секунду, и
      -- заявки с одинаковым временем могли бы переезжать между страницами —
      -- одна показалась бы дважды, другая ни разу.
      -- По времени создания: смена исполнителя или статуса не должна
      -- перетаскивать заявку в начало списка.
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: PAGE_SIZE, offset: (pageNum - 1) * PAGE_SIZE });
    for (const row of rows) row.status = viewStatus(row.status, canManageTicket(user, row));

    res.json({ tickets: rows, total, limit: PAGE_SIZE, page: pageNum, pages });
  });

  // POST /api/tickets
  router.post("/", (req, res) => {
    const { title, description, category, priority, room, extension, requester_name } = req.body || {};
    // Тип проверяем явно: без этого объект/массив в поле title доходил до
    // .trim() и валил запрос пятисоткой вместо понятного 400.
    if (typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "Укажите тему заявки" });
    }
    if (title.trim().length > TITLE_MAX) {
      return res.status(400).json({ error: `Тема не может быть длиннее ${TITLE_MAX} символов` });
    }
    if (description !== undefined && description !== null && typeof description !== "string") {
      return res.status(400).json({ error: "Описание должно быть текстом" });
    }
    if (description && description.length > DESCRIPTION_MAX) {
      return res.status(400).json({ error: `Описание не может быть длиннее ${DESCRIPTION_MAX} символов` });
    }
    if (priority !== undefined && priority !== null && priority !== "" && !PRIORITIES.has(priority)) {
      return res.status(400).json({ error: "Недопустимый приоритет заявки" });
    }
    const roomValue = optionalShortText(room);
    const extensionValue = optionalShortText(extension);
    if (roomValue === false || extensionValue === false) {
      return res.status(400).json({ error: `Кабинет и добавочный не могут быть длиннее ${SHORT_FIELD_MAX} символов` });
    }
    const user = req.session.user;
    // Под общей аварийной учёткой заявку подаёт кто угодно — ФИО заявителя обязательно.
    let requester = null;
    if (isSharedAccount(user)) {
      requester = typeof requester_name === "string" ? requester_name.trim().replace(/\s+/g, " ") : "";
      if (!requester) return res.status(400).json({ error: "Укажите ФИО — заявка подаётся под общей учёткой" });
      if (requester.length > REQUESTER_MAX) return res.status(400).json({ error: `ФИО не может быть длиннее ${REQUESTER_MAX} символов` });
    }
    // Скрытая из «Новой заявки» группа принимает заявки только по своим путям
    // (например, Заявка на доступ). Свои исполнители и администратор — могут.
    const target = typeof category === "string" ? departments.byName(category) : null;
    if (target && isHidden(db, target.role) && !user.is_admin && !userDepts(user).includes(target.name)) {
      return res.status(400).json({ error: `Группа «${target.name}» не принимает заявки напрямую — выберите другую` });
    }
    const ticketId = createTicket(db, user, {
      title: title.trim(), description: description || null, category, priority,
      room: roomValue, extension: extensionValue, requesterName: requester,
    });
    res.status(201).json(getTicketDetail(db, ticketId, user));
  });

  // GET /api/tickets/:id
  router.get("/:id", (req, res) => {
    const id = parseTicketId(req.params.id);
    if (id === null) return res.status(400).json({ error: "Некорректный идентификатор заявки" });

    const ticket = getTicketDetail(db, id, req.session.user);
    if (!ticket) return res.status(404).json({ error: "Заявка не найдена" });
    if (!canAccessTicket(req.session.user, ticket)) {
      return res.status(403).json({ error: "Недостаточно прав для просмотра этой заявки" });
    }
    res.json({ ticket });
  });

  // GET /api/tickets/:id/assignees — кандидаты в исполнители: только те, кто
  // состоит в отделе заявки. Отделов у человека может быть несколько, поэтому
  // отбор идёт по списку roles, а не по одной role.
  //
  // Администратор сюда не попадает по одному лишь признаку is_admin: он
  // управляет платформой, а не разбирает заявки. Раньше здесь стояло
  // "OR is_admin = 1" — из-за этого исполнитель ХОЗ видел в списке людей из
  // чужих отделов. Нужен админ в очереди отдела — его добавляют в доменную
  // группу этого отдела, и он появится наравне со всеми.
  router.get("/:id/assignees", (req, res) => {
    const ticket = ticketFromParams(req, res);
    if (!ticket) return;
    const deptRole = roleOfDept(ticket.category) || defaultDeptRole();
    const rows = db.prepare(
      "SELECT id, full_name, role FROM users WHERE roles LIKE ? ORDER BY full_name"
    ).all(roleLike(deptRole));

    // Тот, кто уже назначен, остаётся в списке, даже если его вывели из
    // отдела: иначе выпадающий список показал бы "не назначено" на заявке,
    // у которой исполнитель есть.
    if (ticket.assigned_to && !rows.some((u) => u.id === ticket.assigned_to)) {
      const current = db.prepare("SELECT id, full_name, role FROM users WHERE id = ?").get(ticket.assigned_to);
      if (current) rows.unshift(current);
    }
    res.json({ users: rows });
  });

  // PATCH /api/tickets/:id  { status?, assigned_to?, priority? }
  router.patch("/:id", (req, res) => {
    const user = req.session.user;
    const ticket = ticketFromParams(req, res, {
      can: canManageTicket, denied: "Недостаточно прав на изменение этой заявки",
    });
    if (!ticket) return;

    const { status, assigned_to, priority } = req.body || {};

    if (status !== undefined && !STATUSES.has(status)) {
      return res.status(400).json({ error: "Недопустимый статус заявки" });
    }
    if (status === "deferred" && effectiveStatus(ticket) !== "deferred" && !canDefer(ticket.category)) {
      return res.status(400).json({ error: "Откладывать можно только заявки отдела ИТ" });
    }
    if (priority !== undefined && !PRIORITIES.has(priority)) {
      return res.status(400).json({ error: "Недопустимый приоритет заявки" });
    }
    // Исполнитель — либо снятие назначения, либо существующий сотрудник с
    // подходящей ролью (те же кандидаты, что отдаёт /assignees). Раньше сюда
    // проходил любой id, в том числе чужого пользователя без отношения к отделу.
    let assignee;
    if (assigned_to !== undefined && assigned_to !== null && assigned_to !== "") {
      const assigneeId = parseTicketId(assigned_to);
      const deptRole = roleOfDept(ticket.category) || defaultDeptRole();
      assignee = assigneeId === null ? null : db.prepare(
        "SELECT id FROM users WHERE id = ? AND roles LIKE ?"
      ).get(assigneeId, roleLike(deptRole));
      if (!assignee) return res.status(400).json({ error: "Такого исполнителя нельзя назначить на эту заявку" });
    }

    const current = effectiveStatus(ticket);
    if (status && status !== current) {
      // Идентификатор записи в истории служит ключом от повторов: статус может
      // ходить туда-обратно (новая → в работе → новая), и каждый переход
      // заслуживает своего письма, а вот один переход — ровно одного.
      const hist = db.prepare("INSERT INTO status_history (ticket_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)")
        .run(ticket.id, current, status, user.id);
      if (status === "deferred") {
        // Отложили — заявка остаётся открытой со своим статусом («новая» / «в работе»); отложили
        // закрытую — она снова открыта, «в работе».
        db.prepare("UPDATE tickets SET deferred = 1, status = CASE WHEN status = 'closed' THEN 'progress' ELSE status END, updated_at = datetime('now') WHERE id = ?")
          .run(ticket.id);
      } else {
        db.prepare("UPDATE tickets SET status = ?, deferred = 0, updated_at = datetime('now'), closed_at = CASE WHEN ? = 'closed' THEN datetime('now') ELSE closed_at END WHERE id = ?")
          .run(status, status, ticket.id);
      }

      // Взял заявку в работу (или отложил) — стал исполнителем, если ещё никто не назначен.
      if ((status === "progress" || status === "deferred") && !ticket.assigned_to) {
        db.prepare("UPDATE tickets SET assigned_to = ? WHERE id = ?").run(user.id, ticket.id);
      }
      // Закрыл, а исполнителя нет — исполнителем становится закрывший. Если
      // исполнитель уже назначен, заявка закрывается под его именем, кто бы ни
      // нажал кнопку. Автор, закрывший свою заявку сам, исполнителем не
      // становится; явное назначение в том же запросе тоже главнее.
      const isExecutorHere = Boolean(user.is_admin) || userDepts(user).includes(ticket.category);
      if (DONE_STATUSES.has(status) && isExecutorHere && assigned_to === undefined && !ticket.assigned_to) {
        db.prepare("UPDATE tickets SET assigned_to = ? WHERE id = ?").run(user.id, ticket.id);
      }
      // Закрытая заявка больше ничего ни от кого не ждёт: её отметки в
      // колокольчике (новая заявка, комментарии, смена статуса) пропадают у
      // всех — и у тех, кто их ещё не открыл. Само событие «заявка закрыта»
      // автору приходит ниже, уже после чистки. Лента и письма не трогаются.
      if (DONE_STATUSES.has(status)) {
        db.prepare(`
          DELETE FROM notification_deliveries
          WHERE channel = 'inapp' AND event_id IN (SELECT id FROM notification_events WHERE ticket_id = ?)
        `).run(ticket.id);
      }

      // Письмо и отметка — автору, а он отложенную заявку видит «в работе» (viewStatus). Отложили
      // заявку или вернули из отложенных — автору ничего не уходит, даже если для него «новая» стала
      // «в работе» (просьба ИТ 02.12.2026). Закрытие отложенной — как обычно, письмо «заявка закрыта».
      const touchesDeferred = !DONE_STATUSES.has(status) && (status === "deferred" || current === "deferred");
      const statusPayload = ticketPayload(db, ticket.id, { forAuthor: true });
      const byAuthor = ticket.created_by === user.id;
      if (!touchesDeferred && viewStatus(current, false) !== viewStatus(status, false)) emit(db, {
        kind: DONE_STATUSES.has(status) ? "ticket_resolved" : "ticket_status",
        subject: ticketSubject(statusPayload),
        ticketId: ticket.id,
        dedupKey: `ticket_status:${ticket.id}:${hist.lastInsertRowid}`,
        payload: statusPayload,
        department: roleOfDept(ticket.category) || "it",
        // Автор закрыл собственную заявку — писать ему об этом незачем. Событие
        // в ленте при этом остаётся: история не должна зависеть от того, кто
        // нажал кнопку.
        authorUserId: byAuthor ? null : ticket.created_by,
        inappUserIds: byAuthor ? [] : [ticket.created_by],
      });
    }

    if (assigned_to !== undefined) {
      db.prepare("UPDATE tickets SET assigned_to = ?, updated_at = datetime('now') WHERE id = ?")
        .run(assignee ? assignee.id : null, ticket.id);
    }

    if (priority) {
      db.prepare("UPDATE tickets SET priority = ?, updated_at = datetime('now') WHERE id = ?")
        .run(priority, ticket.id);
    }

    res.json(getTicketDetail(db, ticket.id, user));
  });

  // POST /api/tickets/:id/comments  { text, is_internal }
  // with_files: true — к комментарию следом прикрепят файлы (POST …/attachments?comment_id=), тогда
  // текст может быть пустым: например, комментарий — один вставленный скриншот.
  router.post("/:id/comments", (req, res) => {
    const user = req.session.user;
    const { text = "", is_internal, with_files } = req.body || {};
    if (parseTicketId(req.params.id) === null) {
      return res.status(400).json({ error: "Некорректный идентификатор заявки" });
    }
    if (typeof text !== "string" || (!text.trim() && with_files !== true)) {
      return res.status(400).json({ error: "Текст комментария не может быть пустым" });
    }
    if (text.length > COMMENT_MAX) {
      return res.status(400).json({ error: `Комментарий не может быть длиннее ${COMMENT_MAX} символов` });
    }

    const ticket = ticketFromParams(req, res, { denied: "Недостаточно прав на комментирование этой заявки" });
    if (!ticket) return;

    // Право пометить заметку внутренней — ровно у того, кто её потом увидит
    // (см. getTicketDetail). Раньше здесь стояло role !== "user", и сотрудник
    // хозотдела, заведя заявку в ИТ, мог создать в ней пометку, невидимую ему
    // самому: писать её он был вправе, а читать — уже нет.
    const internal = is_internal && canManageTicket(user, ticket) ? 1 : 0;

    const info = db.prepare("INSERT INTO comments (ticket_id, user_id, text, is_internal) VALUES (?, ?, ?, ?)")
      .run(ticket.id, user.id, text.trim(), internal);

    db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(ticket.id);

    if (!internal) {
      // Раньше здесь адресатом был ticket.assigned_to, когда комментировал
      // автор. У неразобранной заявки исполнитель ещё не назначен — там NULL,
      // и `if (notifyTarget)` тихо проглатывал уведомление. Заявитель дописывал
      // уточнение к новой заявке, и об этом не узнавал никто.
      //
      // Теперь правило без исключений: написал автор — уходит тем, кто получил
      // саму заявку; написал кто угодно другой — уходит автору.
      const fromAuthor = user.id === ticket.created_by;
      const deptRole = roleOfDept(ticket.category) || "it";
      const payload = ticketPayload(db, ticket.id, { forAuthor: user.id !== ticket.created_by });
      payload["текст"] = text.trim() || "(файл во вложении)";
      payload["автор_комментария"] = user.full_name || user.ad_login;

      emit(db, {
        kind: fromAuthor ? "ticket_comment_in" : "ticket_comment_out",
        subject: ticketSubject(payload),
        ticketId: ticket.id,
        dedupKey: `ticket_comment:${info.lastInsertRowid}`,
        payload,
        department: deptRole,
        authorUserId: fromAuthor ? null : ticket.created_by,
        inappUserIds: fromAuthor
          ? (ticket.assigned_to ? [ticket.assigned_to] : deptUserIds(db, deptRole, user.id))
          : [ticket.created_by],
      });
    }

    res.status(201).json({ id: info.lastInsertRowid });
  });

  // POST /api/tickets/:id/attachments  (multipart/form-data, field name: file)
  router.post("/:id/attachments", authorizeAttachment, upload.single("file"), (req, res) => {
    if (!req.file) return res.status(400).json({ error: "Файл не получен" });

    const info = db.prepare(`
      INSERT INTO attachments (ticket_id, comment_id, filename, filepath, filesize, mime_type, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.ticket.id,
      req.commentId || null,
      path.basename(req.file.originalname),
      req.file.path,
      req.file.size,
      req.file.mimetype,
      req.session.user.id
    );

    res.status(201).json({ id: Number(info.lastInsertRowid), filename: path.basename(req.file.originalname), comment_id: req.commentId || null });
  });

  // GET /api/tickets/:id/attachments/:attachmentId — скачивание вложения.
  // Раньше файлы можно было только загрузить: маршрута отдачи не было
  // вообще, каталог uploads/ статикой не раздаётся, и приложенный к заявке
  // файл нельзя было получить обратно ничем, кроме доступа к диску сервера.
  router.get("/:id/attachments/:attachmentId", (req, res) => {
    const attachmentId = parseTicketId(req.params.attachmentId);
    if (parseTicketId(req.params.id) === null || attachmentId === null) {
      return res.status(400).json({ error: "Некорректный идентификатор" });
    }

    const ticket = ticketFromParams(req, res, { denied: "Недостаточно прав для просмотра этой заявки" });
    if (!ticket) return;

    // Вложение обязательно должно принадлежать именно этой заявке — иначе по
    // ссылке с доступной заявки можно было бы вытащить файл из чужой.
    const att = db.prepare("SELECT * FROM attachments WHERE id = ? AND ticket_id = ?").get(attachmentId, ticket.id);
    if (!att) return res.status(404).json({ error: "Вложение не найдено" });
    // Файл внутренней заметки — только тем, кто видит саму заметку (как в getTicketDetail).
    if (att.comment_id) {
      const comment = db.prepare("SELECT is_internal FROM comments WHERE id = ?").get(att.comment_id);
      if (comment && comment.is_internal && !canManageTicket(req.session.user, ticket)) {
        return res.status(404).json({ error: "Вложение не найдено" });
      }
    }

    // filepath пишем сами, но перед отдачей всё равно убеждаемся, что путь
    // не ушёл за пределы каталога загрузок (страховка на случай записей,
    // созданных прежней версией с уязвимым сохранением файлов).
    const uploadsRoot = path.resolve(config.uploadsDir);
    const filePath = path.resolve(att.filepath);
    if (filePath !== uploadsRoot && !filePath.startsWith(uploadsRoot + path.sep)) {
      console.error(`Вложение ${att.id} лежит вне каталога загрузок: ${att.filepath}`);
      return res.status(410).json({ error: "Файл недоступен" });
    }
    if (!fs.existsSync(filePath)) return res.status(410).json({ error: "Файл больше не хранится на сервере" });

    // Всегда как вложение и без угадывания типа браузером: даже если в базе
    // остался неожиданный mime, файл будет скачан, а не исполнен в origin
    // платформы.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "application/octet-stream");
    res.download(filePath, path.basename(att.filename));
  });

  return router;
};

/**
 * Завести заявку и разослать оповещение отделу. Поля уже проверены
 * вызывающим. Вынесено из маршрута, потому что заявки заводит не только форма
 * «Новая заявка», но и Ассистент (заявка на доступ сотрудника), — нумерация и
 * оповещение отдела у них должны быть ровно те же.
 */
function createTicket(db, user, { title, description = null, category, priority, room = null, extension = null, requesterName = null }) {
  // Отдел обязателен для маршрутизации и нумерации — если не пришёл
  // или не найден в справочнике, безопасный дефолт — первый отдел в конфиге.
  let cat = typeof category === "string" && category
    ? db.prepare("SELECT id, name FROM categories WHERE name = ?").get(category)
    : null;
  if (!cat) cat = db.prepare("SELECT id, name FROM categories WHERE name = ?").get(defaultDepartment());

  const displayId = nextDisplayId(db, cat.name);
  const info = db.prepare(`
    INSERT INTO tickets (display_id, title, description, category_id, priority, room, extension, created_by, requester_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(displayId, title, description, cat.id, priority || "medium", room, extension, user.id, requesterName);
  const ticketId = Number(info.lastInsertRowid);

  const deptRole = roleOfDept(cat.name) || "it";
  const newPayload = ticketPayload(db, ticketId);
  emit(db, {
    kind: ticketNewKind(deptRole),
    subject: ticketSubject(newPayload),
    ticketId,
    dedupKey: `ticket_new:${ticketId}`,
    payload: newPayload,
    department: deptRole,
    inappUserIds: deptUserIds(db, deptRole, user.id),
  });
  return ticketId;
}

// Внутренние заметки — переписка исполнителей между собой. Видит их тот, кто
// заявкой УПРАВЛЯЕТ (ИТ и исполнители того отдела), а не всякий, кто вправе её
// открыть: у заявителя есть право читать свою заявку, но не служебные пометки о
// ней. Фильтра здесь не было вовсе — карточка отдавала все комментарии подряд,
// и фронтенд честно рисовал заявителю чужую заметку с плашкой
// «ВНУТРЕННЯЯ ЗАМЕТКА». Отсюда и параметр viewer: без него функция не может
// решить, что показывать, а звать её без зрителя больше негде.
function getTicketDetail(db, id, viewer) {
  const ticket = db.prepare(`
    SELECT t.*, c.name AS category, ${AUTHOR_NAME_SQL} AS created_by_name, assignee.full_name AS assigned_to_name
    FROM tickets t
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN users creator ON creator.id = t.created_by
    LEFT JOIN users assignee ON assignee.id = t.assigned_to
    WHERE t.id = ?
  `).get(id);
  if (!ticket) return null;

  // Отсев делает БД, а не вызывающий: забыть фильтр на одном из трёх вызовов
  // куда легче, чем не передать зрителя — а без него заметки не покажутся вовсе.
  const seesInternal = viewer && canManageTicket(viewer, ticket) ? 1 : 0;
  ticket.status = viewStatus(effectiveStatus(ticket), seesInternal === 1);
  ticket.comments = db.prepare(`
    SELECT co.id, co.text, co.is_internal, co.created_at, u.full_name AS author
    FROM comments co JOIN users u ON u.id = co.user_id
    WHERE co.ticket_id = ? AND (? = 1 OR co.is_internal = 0)
    ORDER BY co.created_at ASC
  `).all(id, seesInternal);

  // comment_id — файл к комментарию (показывается под ним); у внутренней заметки — тем же, кто её видит.
  ticket.attachments = db.prepare(`
    SELECT a.id, a.filename, a.filesize, a.mime_type, a.uploaded_at, a.comment_id
    FROM attachments a LEFT JOIN comments co ON co.id = a.comment_id
    WHERE a.ticket_id = ? AND (a.comment_id IS NULL OR ? = 1 OR co.is_internal = 0)
  `).all(id, seesInternal);

  // Анкета, из которой заявка создана (заявка на доступ из Ассистента).
  const form = db.prepare("SELECT kind, data FROM ticket_forms WHERE ticket_id = ?").get(id);
  ticket.form = form ? { kind: form.kind, data: JSON.parse(form.data) } : null;

  ticket.history = db.prepare(`
    SELECT sh.old_status, sh.new_status, sh.changed_at, u.full_name AS changed_by
    FROM status_history sh JOIN users u ON u.id = sh.changed_by
    WHERE sh.ticket_id = ? ORDER BY sh.changed_at ASC, sh.id ASC
  `).all(id);
  // Автору «отложена» не показываем и здесь: переход в работе → отложена для него не переход вовсе.
  if (!seesInternal) {
    ticket.history = ticket.history
      .map((h) => ({ ...h, old_status: h.old_status && viewStatus(h.old_status, false), new_status: viewStatus(h.new_status, false) }))
      .filter((h) => h.old_status !== h.new_status);
  }

  return ticket;
}

// Номер зависит от отдела: ИТ-0001, ХОЗ-0001, ЕГРПО-0001 — свой счётчик
// на каждый отдел, а не общий сквозной.
//
// Считаем от НАИБОЛЬШЕГО уже выданного номера, а не от количества заявок.
// Через COUNT(*) счётчик откатывается назад при первом же удалении строки из
// tickets: следующая заявка получает номер, который уже занят, и вставка
// падает на UNIQUE display_id. Заявки перестали бы создаваться совсем — до тех
// пор, пока счётчик не догонит удалённое. Маршрута удаления сейчас нет, но
// чистка тестовых заявок прямо в базе — обычное дело, и цена ошибки тут
// несоразмерна цене правки.
//
// substr в SQLite считает СИМВОЛЫ, а не байты, поэтому кириллический префикс
// длиной в буквах даёт верное смещение: «ИТ-0007» -> позиция 4.
function nextDisplayId(db, deptName) {
  const prefix = prefixOfDept(deptName) || "ЗАЯВ";
  const row = db.prepare(`
    SELECT MAX(CAST(substr(display_id, ?) AS INTEGER)) AS n
    FROM tickets WHERE display_id LIKE ?
  `).get(prefix.length + 2, `${prefix}-%`);
  return `${prefix}-${String((row.n || 0) + 1).padStart(4, "0")}`;
}

// Для Ассистента: заявка на доступ заводится как обычная заявка отдела ИТ, и
// права на её анкету — те же, что на саму заявку.
module.exports.createTicket = createTicket;
module.exports.canAccessTicket = canAccessTicket;
module.exports.sharedJustCreated = sharedJustCreated;
module.exports.REQUESTER_MAX = REQUESTER_MAX;
module.exports.TITLE_MAX = TITLE_MAX;
module.exports.DESCRIPTION_MAX = DESCRIPTION_MAX;
