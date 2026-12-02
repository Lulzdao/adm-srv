const mailer = require("./mailer");
const iskra = require("./iskra");
const { byKind, RECIPIENTS, TASK_CHANNELS, TICKET_LINK_LINE } = require("../config/notifications");

// ============================================================================
//  Оповещения: одно событие — сколько угодно доставок
//
//  Раньше здесь была функция notify(), которая писала строку в таблицу
//  notifications и пыталась отправить письмо. У неё было три беды, и все три
//  чинятся именно разделением факта и доставки:
//
//    1. Строка была одна на получателя, поэтому одно и то же событие
//       появлялось в списке столько раз, скольким людям оно уехало.
//    2. Таблица требовала ticket_id NOT NULL — оповещению про сертификат
//       было нечего туда положить.
//    3. Отправка письма нигде не отмечалась: не ушло — и никто не узнал.
//
//  Теперь emit() создаёт ОДНО событие и к нему строки доставки: по одной на
//  каждый адрес и на каждую персональную отметку в интерфейсе. Результат
//  каждой отправки, включая текст ошибки SMTP, остаётся в базе.
// ============================================================================

const insertEventStmt = (db) =>
  db.prepare(`
    INSERT INTO notification_events (kind, source, subject, ticket_id, subject_ref, dedup_key, severity, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedup_key) DO NOTHING
  `);

const insertDeliveryStmt = (db) =>
  db.prepare(`
    INSERT INTO notification_deliveries (event_id, channel, user_id, address, status)
    VALUES (?, ?, ?, ?, ?)
  `);

/**
 * Настройки категории: строка из базы, дополненная значениями по умолчанию из
 * справочника. Строки в базе может не быть вовсе — категорию ещё не открывали
 * в панели, и это нормальное состояние, а не ошибка.
 */
function settingsFor(db, kind) {
  const def = byKind(kind);
  if (!def) return null;
  const row = db.prepare("SELECT * FROM notification_settings WHERE kind = ?").get(kind) || {};
  return {
    def,
    enabled: row.enabled === undefined ? true : Boolean(row.enabled),
    emails: row.emails || "",
    thresholds: row.thresholds || def.thresholds || "",
    subjectTpl: row.subject_tpl || def.defaultSubject,
    bodyTpl: row.body_tpl || def.defaultBody,
    // Каналы — только у категорий, где их выбирают (задачи). null у остальных:
    // там каналы зашиты в код и этим полем не управляются.
    channels: def.channels ? parseChannels(row.channels === null || row.channels === undefined ? def.channels : row.channels) : null,
    // Письма по категории — выключатель в панели. У задач почта — один из каналов
    // (channels), отдельный выключатель им не нужен.
    emailEnabled: row.email_enabled === undefined || row.email_enabled === null ? true : Boolean(row.email_enabled),
  };
}

/**
 * Можно ли сейчас отправить по категории в этот канал. Проверяется и при
 * создании события, и перед каждой отправкой из очереди: категорию могли
 * выключить, пока письма ждали недоступный почтовый сервер.
 */
function channelAllowed(s, channel) {
  if (!s || !s.enabled) return false;
  if (s.channels && !s.channels.has(channel)) return false;
  if (channel === "email" && !s.emailEnabled) return false;
  return true;
}

/** «email, iskra» -> Set(["email","iskra"]); неизвестные каналы отбрасываются. */
function parseChannels(value) {
  return new Set(String(value || "").split(/[\s,]+/).filter((c) => TASK_CHANNELS.includes(c)));
}

/**
 * Кому уходит письмо по этой категории.
 *
 * Три источника адресов, и ни один не ходит в LDAP на лету: список ведём
 * руками, а почта автора уже лежит в users.email — она перезаписывается из
 * домена при каждом входе, поэтому свежая по определению.
 */
function resolveEmails(db, kind, ctx) {
  const s = settingsFor(db, kind);
  if (!s) return [];

  if (s.def.recipients === RECIPIENTS.AUTHOR) {
    if (!ctx.authorUserId) return [];
    const user = db.prepare("SELECT email FROM users WHERE id = ?").get(ctx.authorUserId);
    return user && user.email ? [user.email] : [];
  }

  if (s.def.recipients === RECIPIENTS.USERS) {
    const ids = [...new Set(ctx.userIds || [])];
    if (!ids.length) return [];
    const rows = db.prepare(
      `SELECT email FROM users WHERE id IN (${ids.map(() => "?").join(",")}) AND email IS NOT NULL AND email != ''`
    ).all(...ids);
    return rows.map((r) => r.email);
  }

  if (s.def.recipients === RECIPIENTS.BORROW) {
    // @department — заявка ушла в отдел, комментарий по ней уходит тем же людям.
    const target = s.def.borrowFrom.replace("@department", ctx.department || "");
    // Своей строки настроек у заимствующей категории нет, поэтому берём
    // список напрямую у той, на которую она ссылается.
    const donor = settingsFor(db, target);
    return donor ? [...mailer.parseEmails(donor.emails), ...loginMembers(db, target)] : [];
  }

  return [...mailer.parseEmails(s.emails), ...loginMembers(db, kind)];
}

// Кто вписан в группу исполнителей логином (Настройки → Люди и группы →
// Группы исполнителей), получает письмо о новой заявке сам, без списка адресов: ради
// этого такие группы и заводят. Состоящих через группу домена это не касается —
// им, как и прежде, пишут по списку категории.
function loginMembers(db, kind) {
  const m = /^ticket_new:(.+)$/.exec(kind || "");
  return m ? require("./executorGroups").memberEmails(db, m[1]) : [];
}

/**
 * Текст письма. У писем по заявкам в конце — ссылка на заявку: если в шаблоне
 * её нет (его правили до появления ссылок), строка дописывается сама.
 */
function renderBody(tpl, payload) {
  const text = render(tpl, payload);
  if (!payload || !payload["ссылка"] || /\{\{\s*ссылка\s*\}\}/.test(String(tpl || ""))) return text;
  return `${text.replace(/\s+$/, "")}\n\n${render(TICKET_LINK_LINE, payload)}`;
}

/** Подстановка {{ключ}} значениями из payload. Ненайденное — пустая строка. */
function render(tpl, payload) {
  return String(tpl || "").replace(/\{\{\s*([\wа-яёА-ЯЁ_]+)\s*\}\}/g, (_, key) => {
    const v = payload ? payload[key] : undefined;
    return v === undefined || v === null ? "" : String(v);
  });
}

/**
 * Записать факт и разослать его.
 *
 * Возвращает id события или null, если такое событие уже было (сработал
 * dedup_key). Письма уходят вне запроса: недоступный почтовый сервер не должен
 * подвешивать создание заявки, ради которого всё и затевалось.
 */
function emit(db, {
  kind,
  subject = "",
  ticketId = null,
  subjectRef = null,
  dedupKey,
  payload = {},
  department = null,
  authorUserId = null,
  inappUserIds = [],
  userIds = [],
}) {
  const s = settingsFor(db, kind);
  if (!s) {
    console.error(`[оповещения] неизвестная категория «${kind}» — событие не создано`);
    return null;
  }
  if (!s.enabled) return null;

  const key = dedupKey || `${kind}:${ticketId || subjectRef || ""}:${Date.now()}`;

  const info = insertEventStmt(db).run(
    kind,
    s.def.source,
    subject,
    ticketId,
    subjectRef,
    key,
    s.def.severity || "info",
    JSON.stringify(payload)
  );
  // changes === 0 — такое событие уже создавали. Это штатный путь для
  // планировщика, а не ошибка: он обходит сроки чаще, чем меняются пороги.
  if (!info.changes) return null;

  const eventId = Number(info.lastInsertRowid);
  const addDelivery = insertDeliveryStmt(db);

  // Персональные отметки в интерфейсе — то, что считает бейдж у «Входящих
  // заявок». Есть только у заявок: лента ИТ — журнал, отметок «прочитано» в
  // ней нет, и заводить их для сертификатов незачем.
  for (const userId of inappUserIds) {
    addDelivery.run(eventId, "inapp", userId, null, "sent");
  }

  // Категории с выбором каналов (задачи): получатели — конкретные люди из
  // userIds, а куда им доставлять, решает настройка категории.
  const ch = s.channels;
  const people = [...new Set(userIds)];
  if (ch && ch.has("inapp")) {
    for (const userId of people) addDelivery.run(eventId, "inapp", userId, null, "sent");
  }
  let iskraCount = 0;
  if (ch && ch.has("iskra") && iskra.configured()) {
    // Адресом пишем ФИО: по нему «Искра» ищет человека, и в журнале сразу
    // видно, кого не нашли.
    const byId = db.prepare("SELECT full_name FROM users WHERE id = ?");
    for (const userId of people) {
      const u = byId.get(userId);
      addDelivery.run(eventId, "iskra", userId, u ? u.full_name : null, "pending");
      iskraCount++;
    }
  }

  const wantEmail = channelAllowed(s, "email");
  const addresses = wantEmail ? [...new Set(resolveEmails(db, kind, { department, authorUserId, userIds: people }))] : [];
  for (const address of addresses) {
    addDelivery.run(eventId, "email", null, address, "pending");
  }

  if (addresses.length || iskraCount) {
    const text = renderBody(s.bodyTpl, payload);
    const subj = render(s.subjectTpl, payload);
    // Намеренно без await: вызов идёт из обработчика запроса.
    deliverPending(db, eventId, subj, text).catch((err) =>
      console.error("[оповещения] сбой рассылки:", err.message)
    );
  }

  return eventId;
}

// Вся отправка почты идёт ОДНОЙ очередью.
//
// emit() намеренно не ждёт рассылку: недоступный почтовый сервер не должен
// подвешивать запрос, ради которого всё затевалось. Но из-за этого ежечасный
// повтор планировщика успевает выбрать те же самые ожидающие строки, пока
// первая рассылка ещё идёт, — и адресат получает два одинаковых письма, а
// исход записывается дважды. Заодно очередь убирает вторую беду: пачка
// событий больше не открывает десяток одновременных подключений к SMTP.
//
// Надёжнее было бы держать состояние «отправляется» в самой таблице — оно
// пережило бы и перезапуск. Но status ограничен CHECK-ом, а его в SQLite не
// изменить без пересборки таблицы: цена несоразмерна выигрышу. Процесс у
// платформы один, и очереди в памяти для этого достаточно.
let mailQueue = Promise.resolve();

function enqueueMail(job) {
  const started = mailQueue.then(job, job);
  // Хвост очереди не должен зависеть от исхода предыдущей задачи: иначе одна
  // ошибка отменила бы всю дальнейшую рассылку.
  mailQueue = started.then(() => {}, () => {});
  return started;
}

/**
 * Отправить всё ожидающее по событию — письма и сообщения в «Искру» — и
 * записать исход каждой отправки.
 */
async function deliverPending(db, eventId, subject, text) {
  return enqueueMail(async () => {
    // Выборку делаем ВНУТРИ очереди, а не до неё: иначе список ожидающих строк
    // был бы снят до того, как предыдущая рассылка их разберёт.
    const rows = db.prepare(
      "SELECT id, channel, address FROM notification_deliveries WHERE event_id = ? AND channel IN ('email','iskra') AND status = 'pending'"
    ).all(eventId);

    for (const row of rows) {
      if (!stillPending(db, row.id)) continue;
      const result = await sendOne(db, row.channel, row.address, subject, text);
      writeOutcome(db, row.id, result);
      if (!result.ok) {
        console.error(`[оповещения] ${row.channel === "iskra" ? "сообщение в «Искру» для" : "письмо на"} ${row.address} не ушло: ${result.error}`);
      }
    }
  });
}

// Строку могли убрать из очереди («Очистить очередь» в панели), пока шла
// отправка предыдущих: выборка сделана заранее, а писем бывает сотня подряд.
function stillPending(db, deliveryId, alsoFailed = false) {
  const row = db.prepare("SELECT status FROM notification_deliveries WHERE id = ?").get(deliveryId);
  return Boolean(row && (row.status === "pending" || (alsoFailed && row.status === "failed")));
}

const DISABLED_ERROR = "Не отправлено: эти оповещения выключены в настройках";

/**
 * Одна отправка по каналу. В «Искру» уходит тема и текст одним сообщением:
 * отдельной «темы» у сообщения там нет, а без неё непонятно, о чём речь.
 */
function sendOne(db, channel, address, subject, text) {
  if (channel === "iskra") return iskra.send({ to: address, text: subject ? `${subject}\n\n${text}` : text });
  return mailer.send(db, { to: address, subject, text });
}

// Исход одной отправки. Причина записывается ВСЕГДА, в том числе когда письмо
// осталось в очереди: «не ушло» без объяснения — ровно та тишина, из-за
// которой раньше нельзя было понять, работает почта или нет.
function writeOutcome(db, deliveryId, result) {
  const status = result.ok ? "sent" : result.retriable ? "pending" : "failed";
  db.prepare(
    `UPDATE notification_deliveries
     SET status = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now','localtime') ELSE sent_at END
     WHERE id = ?`
  ).run(status, result.ok ? null : result.error, status, deliveryId);
}

/**
 * Разослать по событиям, у которых на момент создания не было ни одного адреса.
 *
 * Ловушка первой настройки. Планировщик делает первый обход сразу при старте
 * платформы — то есть заведомо раньше, чем администратор успел вписать
 * получателей. События создаются, писем ноль, и создать их заново уже нельзя:
 * dedup_key для того и нужен. Снаружи это выглядит как «всё настроил, и ничего
 * не пришло».
 *
 * Поэтому при сохранении списка адресов добираем то, что осталось без
 * доставок. Окно в 30 дней взято по самому раннему порогу: события старше него
 * всё равно уже неактуальны.
 */
async function backfillDeliveries(db, kind, { days = 30 } = {}) {
  const s = settingsFor(db, kind);
  if (!s) return 0;

  const events = db.prepare(`
    SELECT e.id, e.payload FROM notification_events e
    WHERE e.kind = ?
      AND e.created_at >= datetime('now','localtime',?)
      AND NOT EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.event_id = e.id AND d.channel = 'email')
    ORDER BY e.id
  `).all(kind, `-${days} days`);
  if (!events.length) return 0;

  // Категории со списком и заимствующие его не зависят от конкретного события,
  // поэтому адреса достаточно вычислить один раз.
  const addresses = [...new Set(resolveEmails(db, kind, {}))];
  if (!addresses.length) return 0;

  const addDelivery = db.prepare(
    "INSERT INTO notification_deliveries (event_id, channel, address, status) VALUES (?, 'email', ?, 'pending')"
  );
  for (const ev of events) {
    for (const address of addresses) addDelivery.run(ev.id, address);
  }
  await retryPending(db, { limit: events.length * addresses.length });
  return events.length;
}

/**
 * Повторить отправку того, что осталось в pending. Пригодится планировщику:
 * почтовый сервер бывает недоступен ровно в ту минуту, когда создали заявку,
 * и терять из-за этого письмо не нужно.
 */
async function retryPending(db, { includeFailed = false, limit = 100 } = {}) {
  // Тоже через общую очередь: повтор и текущая рассылка иначе разбирают одни и
  // те же строки, и адресат получает письмо дважды.
  return enqueueMail(async () => {
    const rows = db.prepare(`
      SELECT d.id, d.channel, d.address, e.kind, e.payload
      FROM notification_deliveries d
      JOIN notification_events e ON e.id = d.event_id
      WHERE d.channel IN ('email', 'iskra') AND (d.status = 'pending' ${includeFailed ? "OR d.status = 'failed'" : ""})
      ORDER BY d.id LIMIT ?
    `).all(limit);

    for (const row of rows) {
      const s = settingsFor(db, row.kind);
      if (!s) continue;
      if (!stillPending(db, row.id, includeFailed)) continue;
      // Категорию выключили, пока письмо ждало: не шлём и помечаем, почему.
      if (!channelAllowed(s, row.channel)) {
        writeOutcome(db, row.id, { ok: false, retriable: false, error: DISABLED_ERROR });
        continue;
      }
      let payload = {};
      try { payload = JSON.parse(row.payload || "{}"); } catch { /* повреждённый payload не повод падать */ }
      const result = await sendOne(db, row.channel, row.address, render(s.subjectTpl, payload), renderBody(s.bodyTpl, payload));
      writeOutcome(db, row.id, result);
    }
    return rows.length;
  });
}

/**
 * Очистить очередь: удалить всё, что ждёт отправки письмом или в «Искру».
 * Нужна после долгого простоя почты — иначе повтор разошлёт сотни устаревших
 * писем. Удаляем, а не помечаем «не отправлено»: кнопка «Повторить
 * неотправленные» перебирает и неудачные, и очередь вернулась бы одним нажатием.
 * Сами события и отметки в платформе остаются.
 */
function clearQueue(db) {
  return Number(db.prepare(
    "DELETE FROM notification_deliveries WHERE channel IN ('email', 'iskra') AND status = 'pending'"
  ).run().changes);
}

module.exports = { emit, settingsFor, channelAllowed, resolveEmails, render, renderBody, retryPending, backfillDeliveries, clearQueue };
