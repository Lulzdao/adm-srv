const express = require("express");
const { requireAuth, requireAdmin } = require("../middleware/auth");
const { isSharedAccount } = require("../services/userStore");
const { KINDS, LEGACY_LABELS, byKind, RECIPIENTS, TASK_CHANNELS } = require("../config/notifications");
const { settingsFor, resolveEmails, render, renderBody, retryPending, backfillDeliveries, clearQueue } = require("../services/notifications");
const { setSetting } = require("../services/settings");
const mailer = require("../services/mailer");
const scheduler = require("../services/scheduler");
const iskra = require("../services/iskra");
const certs = require("../services/sources/certs");

module.exports = function notificationRoutes(db) {
  const router = express.Router();

  // ==========================================================================
  //  Бейдж «Входящих заявок» — он есть у всех ролей
  //
  //  Это персональные отметки: строки доставки канала inapp. Раздел
  //  «Оповещения» — совсем другое, он журнал и открыт только ИТ (ниже).
  // ==========================================================================

  router.get("/", requireAuth, (req, res) => {
    // Общая аварийная учётка: о чужих заявках её «колокольчик» молчит (см. isSharedAccount).
    if (isSharedAccount(req.session.user)) return res.json({ notifications: [] });
    const rows = db.prepare(`
      SELECT d.id, e.ticket_id, e.kind AS type, d.is_read, e.created_at,
             t.display_id, t.title, t.status
      FROM notification_deliveries d
      JOIN notification_events e ON e.id = d.event_id
      JOIN tickets t ON t.id = e.ticket_id
      WHERE d.channel = 'inapp' AND d.user_id = ?
      -- Сортируем по d.id, а не по e.created_at. Идентификатор доставки растёт
      -- вместе с событием, поэтому порядок тот же, но по нему есть индекс
      -- idx_notif_deliv_inapp_id — и SQLite больше не строит временную таблицу
      -- из ВСЕЙ переписки человека ради последних пятидесяти строк
      -- (8,16 -> 0,11 мс при 20 000 отметок). Побочная польза: у created_at
      -- разрешение в секунду, и при совпадении времени порядок был случайным,
      -- а по id он строгий.
      ORDER BY d.id DESC LIMIT 50
    `).all(req.session.user.id);
    res.json({ notifications: rows });
  });

  router.patch("/:id/read", requireAuth, (req, res) => {
    db.prepare("UPDATE notification_deliveries SET is_read = 1 WHERE id = ? AND user_id = ? AND channel = 'inapp'")
      .run(req.params.id, req.session.user.id);
    res.json({ ok: true });
  });

  // Открыли заявку — считаем прочитанным всё по ней разом, а не по одному.
  // Раньше это было единственной причиной, по которой счётчик не спадал.
  router.patch("/ticket/:ticketId/read", requireAuth, (req, res) => {
    db.prepare(`
      UPDATE notification_deliveries SET is_read = 1
      WHERE channel = 'inapp' AND user_id = ?
        AND event_id IN (SELECT id FROM notification_events WHERE ticket_id = ?)
    `).run(req.session.user.id, req.params.ticketId);
    res.json({ ok: true });
  });

  // ==========================================================================
  //  Раздел «Оповещения» — только ИТ
  //
  //  Исполнителям ХОЗ и ЕГРПО он не нужен: им хватает «Входящих заявок» с
  //  бейджем, который работает как работал.
  // ==========================================================================

  const it = requireAdmin;

  // Лента. Это журнал, а не входящие: отметок «прочитано» здесь нет, зато у
  // каждого события видно, куда оно уехало и чем закончилось.
  router.get("/feed", it, (req, res) => {
    const { kind, source, severity, q } = req.query;
    const where = [];
    const params = [];
    if (kind && byKind(kind)) { where.push("e.kind = ?"); params.push(kind); }
    if (source) { where.push("e.source = ?"); params.push(source); }
    if (severity) { where.push("e.severity = ?"); params.push(severity); }
    if (q) { where.push("e.subject LIKE ?"); params.push(`%${q}%`); }

    // Страницу отбираем ДО подсчёта доставок.
    //
    // Раньше запрос соединял все события со всеми доставками, считал суммы по
    // каждому событию и только потом обрезал результат до двухсот строк. То
    // есть стоимость росла со всей историей рассылок, а не с тем, что показано
    // на экране: 35,9 мс при 20 000 событий и 80 000 доставок. Отбор двухсот
    // событий по индексу и подсчёт только по ним даёт 1,18 мс при том же
    // наборе, и выдача совпадает построчно.
    //
    // Все фильтры относятся к событию, поэтому они целиком помещаются внутрь
    // CTE — иначе отбор пришлось бы делать по нефильтрованной ленте, и на
    // экран попадало бы меньше двухсот строк.
    const rows = db.prepare(`
      WITH page AS (
        SELECT e.id, e.kind, e.source, e.subject, e.ticket_id, e.severity, e.created_at
        FROM notification_events e
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 200
      )
      SELECT p.id, p.kind, p.source, p.subject, p.ticket_id, p.severity, p.created_at,
             t.display_id,
             SUM(CASE WHEN d.channel = 'email' THEN 1 ELSE 0 END) AS mails,
             SUM(CASE WHEN d.channel = 'email' AND d.status = 'sent' THEN 1 ELSE 0 END) AS sent,
             SUM(CASE WHEN d.channel = 'email' AND d.status = 'failed' THEN 1 ELSE 0 END) AS failed,
             SUM(CASE WHEN d.channel = 'email' AND d.status = 'pending' THEN 1 ELSE 0 END) AS pending
      FROM page p
      LEFT JOIN notification_deliveries d ON d.event_id = p.id
      LEFT JOIN tickets t ON t.id = p.ticket_id
      GROUP BY p.id
      ORDER BY p.created_at DESC, p.id DESC
    `).all(...params);

    const labels = { ...LEGACY_LABELS, ...Object.fromEntries(KINDS.map((k) => [k.kind, k.label])) };
    res.json({ events: rows.map((r) => ({ ...r, label: labels[r.kind] || r.kind })) });
  });

  // Куда именно уехало одно событие — раскрытие строки в ленте.
  router.get("/feed/:id/deliveries", it, (req, res) => {
    const rows = db.prepare(`
      SELECT d.id, d.channel, d.address, d.status, d.error, d.sent_at, u.full_name
      FROM notification_deliveries d
      LEFT JOIN users u ON u.id = d.user_id
      WHERE d.event_id = ? ORDER BY d.channel, d.id
    `).all(req.params.id);
    res.json({ deliveries: rows });
  });

  // Справочник категорий вместе с их настройками. Фронтенд строит по нему обе
  // вкладки — «Шаблоны» и «Отправка», — не зная заранее, что вообще заведено.
  router.get("/kinds", it, (req, res) => {
    const items = KINDS.map((def) => {
      const s = settingsFor(db, def.kind);
      const borrowed = def.recipients === RECIPIENTS.BORROW
        ? def.borrowFrom.replace("@department", "<отдел заявки>")
        : null;
      return {
        kind: def.kind,
        label: def.label,
        hint: def.hint,
        source: def.source,
        severity: def.severity,
        trigger: def.trigger,
        recipients: def.recipients,
        borrowedFrom: borrowed,
        vars: def.vars,
        enabled: s.enabled,
        // Выключатель писем — у всех, кроме задач: у них почта выбирается каналом.
        emailEnabled: def.channels ? null : s.emailEnabled,
        emails: s.emails,
        thresholds: s.thresholds,
        subjectTpl: s.subjectTpl,
        bodyTpl: s.bodyTpl,
        // Планировщика пока нет: категории со сроками и минутами заведены,
        // список получателей заполнить можно, но рассылка по ним ещё не идёт.
        scheduled: def.trigger !== "event",
        // Выбор каналов — только у категорий задач; у остальных null.
        channels: s.channels ? [...s.channels] : null,
      };
    });
    // Доступен ли канал «Искра» и если нет — почему: панель показывает
    // переключатель недоступным с объяснением, а не молча не шлёт.
    res.json({ kinds: items, iskra: { available: iskra.configured(), why: iskra.whyDisabled() } });
  });

  const EMAILS_MAX = 4000;
  const TPL_MAX = 8000;

  // Ключ настройки берём только из справочника, а не из параметра запроса:
  // иначе через него можно записать любую строку в notification_settings.
  router.put("/kinds/:kind", it, async (req, res) => {
    const kind = req.params.kind;
    if (!byKind(kind)) return res.status(404).json({ error: "Неизвестная категория оповещений" });

    const def = byKind(kind);
    const body = req.body || {};

    // Адреса проверяем ПРИ СОХРАНЕНИИ, а не при отправке. Списки ведём
    // вручную, опечатка неизбежна, и заметить её надо сейчас — когда человек
    // смотрит на поле, — а не через месяц по отсутствию писем.
    let emails;
    if (body.emails !== undefined) {
      if (def.recipients !== RECIPIENTS.LIST) {
        return res.status(400).json({ error: "У этой категории свой список адресов не ведётся" });
      }
      if (typeof body.emails !== "string" || body.emails.length > EMAILS_MAX) {
        return res.status(400).json({ error: "Список адресов должен быть текстом до 4000 символов" });
      }
      const parsed = mailer.parseEmails(body.emails);
      const bad = parsed.filter((a) => !mailer.isEmail(a));
      if (bad.length) {
        return res.status(400).json({ error: `Не похоже на адрес: ${bad.slice(0, 3).join(", ")}` });
      }
      emails = parsed.join("\n");
    }

    for (const [field, value] of [["subjectTpl", body.subjectTpl], ["bodyTpl", body.bodyTpl]]) {
      if (value !== undefined && (typeof value !== "string" || value.length > TPL_MAX)) {
        return res.status(400).json({ error: `Поле ${field} должно быть текстом до 8000 символов` });
      }
    }

    let thresholds;
    if (body.thresholds !== undefined) {
      const nums = String(body.thresholds).split(/[\s,]+/).filter(Boolean).map(Number);
      if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 365)) {
        return res.status(400).json({ error: "Пороги — целые числа дней от 0 до 365, через запятую" });
      }
      // По убыванию: первым срабатывает самый ранний порог.
      thresholds = [...new Set(nums)].sort((a, b) => b - a).join(",");
    }

    // Каналы: массив или строка «email,iskra». Только у категорий, где их
    // выбирают; пустой набор допустим — это то же, что выключить категорию,
    // но с сохранением выбора шаблона.
    let channels;
    if (body.channels !== undefined) {
      if (!def.channels) return res.status(400).json({ error: "У этой категории каналы не выбираются" });
      const list = Array.isArray(body.channels) ? body.channels : String(body.channels).split(",");
      const clean = [...new Set(list.map((c) => String(c).trim()).filter(Boolean))];
      if (clean.some((c) => !TASK_CHANNELS.includes(c))) {
        return res.status(400).json({ error: `Каналы — из списка: ${TASK_CHANNELS.join(", ")}` });
      }
      channels = clean.join(",");
    }

    // Письма по категории вкл/выкл. У задач почта — канал, для них есть channels.
    if (body.emailEnabled !== undefined) {
      if (def.channels) return res.status(400).json({ error: "У задач почта включается каналом «Почта»" });
      if (typeof body.emailEnabled !== "boolean") return res.status(400).json({ error: "emailEnabled — да или нет" });
    }

    const cur = settingsFor(db, kind);
    const curRow = db.prepare("SELECT channels, email_enabled FROM notification_settings WHERE kind = ?").get(kind);
    db.prepare(`
      INSERT INTO notification_settings (kind, enabled, emails, thresholds, subject_tpl, body_tpl, channels, email_enabled, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?)
      ON CONFLICT(kind) DO UPDATE SET
        enabled = excluded.enabled, emails = excluded.emails, thresholds = excluded.thresholds,
        subject_tpl = excluded.subject_tpl, body_tpl = excluded.body_tpl, channels = excluded.channels,
        email_enabled = excluded.email_enabled,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(
      kind,
      body.enabled === undefined ? (cur.enabled ? 1 : 0) : (body.enabled ? 1 : 0),
      emails === undefined ? cur.emails : emails,
      thresholds === undefined ? cur.thresholds : thresholds,
      body.subjectTpl === undefined ? cur.subjectTpl : body.subjectTpl,
      body.bodyTpl === undefined ? cur.bodyTpl : body.bodyTpl,
      channels === undefined ? (curRow ? curRow.channels : null) : channels,
      body.emailEnabled === undefined ? (curRow ? curRow.email_enabled : null) : (body.emailEnabled ? 1 : 0),
      req.session.user.ad_login
    );

    // Список появился там, где его не было, — доберём события, оставшиеся без
    // адресатов, вместе с теми категориями, которые берут этот же список.
    let backfilled = 0;
    if (emails !== undefined && emails && !cur.emails) {
      const borrowers = KINDS.filter((k) => k.borrowFrom === kind).map((k) => k.kind);
      for (const target of [kind, ...borrowers]) {
        backfilled += await backfillDeliveries(db, target);
      }
    }

    // Наружу отдаём только настраиваемое: сам справочник фронтенд уже получил
    // из /kinds, дублировать его в каждом ответе незачем.
    const saved = settingsFor(db, kind);
    res.json({
      ok: true,
      backfilled,
      settings: {
        enabled: saved.enabled, emails: saved.emails, thresholds: saved.thresholds,
        subjectTpl: saved.subjectTpl, bodyTpl: saved.bodyTpl,
        channels: saved.channels ? [...saved.channels] : null,
        emailEnabled: def.channels ? null : saved.emailEnabled,
      },
    });
  });

  // Предпросмотр шаблона на выдуманном примере. Правка шаблона вслепую —
  // прямой путь к письму с «{{номре}}» в теме.
  router.post("/kinds/:kind/preview", it, (req, res) => {
    const def = byKind(req.params.kind);
    if (!def) return res.status(404).json({ error: "Неизвестная категория оповещений" });

    const sample = sampleFor(def);
    const s = settingsFor(db, def.kind);
    const subjectTpl = (req.body && req.body.subjectTpl) || s.subjectTpl;
    const bodyTpl = (req.body && req.body.bodyTpl) || s.bodyTpl;
    // Ссылка на заявку дописывается к письму и без метки в шаблоне — пусть
    // предпросмотр показывает то, что уйдёт на самом деле.
    const body = (def.vars || []).includes("ссылка") ? renderBody(bodyTpl, sample) : render(bodyTpl, sample);
    res.json({ subject: render(subjectTpl, sample), body, sample });
  });

  // ---- Планировщик ---------------------------------------------------------

  router.get("/schedule", it, (req, res) => res.json(scheduler.status(db)));

  // --------------------------------------------------------------------------
  //  Сроки сертификатов и МЧД: за сколько дней письма и когда — задача на
  //  перевыпуск, кому её назначать (services/sources/certs.js).
  // --------------------------------------------------------------------------
  router.get("/expiry-task", it, (req, res) => {
    const t = certs.taskSettings(db);
    res.json({
      days: t.days, chosen: t.chosen,
      thresholds: settingsFor(db, "expiry").thresholds,
      people: db.prepare("SELECT id, full_name FROM users WHERE is_admin = 1 ORDER BY full_name").all(),
    });
  });
  router.put("/expiry-task", it, async (req, res) => {
    const b = req.body || {};
    if (b.days !== undefined) {
      const days = Number(b.days);
      if (!Number.isInteger(days) || days < 0 || days > 60) return res.status(400).json({ error: "Задача — за 0–60 дней (0 — не заводить)" });
      setSetting(db, "expiry_task_days", String(days));
    }
    if (b.assignees !== undefined) {
      if (!Array.isArray(b.assignees)) return res.status(400).json({ error: "Ответственные — список" });
      const admins = new Set(db.prepare("SELECT id FROM users WHERE is_admin = 1").all().map((u) => u.id));
      const ids = [...new Set(b.assignees.map(Number))];
      if (ids.some((id) => !admins.has(id))) return res.status(400).json({ error: "Ответственным можно назначить только администратора" });
      setSetting(db, "expiry_task_assignees", ids.join(","));
    }
    const t = certs.taskSettings(db);
    // Сразу проверить сроки с новыми настройками: ежедневный обход сегодня
    // уже мог пройти, и задача по документу появилась бы только завтра.
    const job = scheduler.JOBS.find((j) => j.id === "expiry");
    const run = await scheduler.runJob(db, job, { force: true });
    res.json({ days: t.days, chosen: t.chosen, run });
  });

  router.put("/schedule", it, (req, res) => {
    const hour = Number((req.body || {}).hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return res.status(400).json({ error: "Час — целое число от 0 до 23" });
    }
    setSetting(db, "notif_daily_hour", String(hour));
    res.json({ ok: true, schedule: scheduler.status(db) });
  });

  // «Проверить сейчас» — тот же обход, но не глядя на час и на отметку о
  // сегодняшнем выполнении. Повторов это не создаёт: от них защищает dedup_key,
  // а не расписание.
  router.post("/schedule/:id/run", it, async (req, res) => {
    const job = scheduler.JOBS.find((j) => j.id === req.params.id);
    if (!job) return res.status(404).json({ error: "Неизвестное задание" });
    const result = await scheduler.runJob(db, job, { force: true });
    res.json({ ...result, schedule: scheduler.status(db) });
  });

  // ---- Настройки почты -----------------------------------------------------

  router.get("/smtp", it, (req, res) => {
    const s = mailer.readSettings(db);
    // Пароль наружу не отдаём никогда — только признак, что он задан.
    res.json({
      smtp: {
        host: s.host, port: s.port, secure: s.secure, user: s.user, from: s.from,
        hasPassword: s.hasPassword, configured: s.configured, source: s.source,
      },
    });
  });

  router.put("/smtp", it, (req, res) => {
    const b = req.body || {};
    if (b.host !== undefined && typeof b.host !== "string") {
      return res.status(400).json({ error: "Адрес сервера должен быть строкой" });
    }
    if (b.from && !mailer.isEmail(String(b.from).replace(/^.*<|>.*$/g, ""))) {
      return res.status(400).json({ error: "Адрес отправителя не похож на почтовый" });
    }
    mailer.writeSettings(db, b);
    const s = mailer.readSettings(db);
    res.json({ ok: true, smtp: { host: s.host, port: s.port, secure: s.secure, user: s.user, from: s.from, hasPassword: s.hasPassword, configured: s.configured, source: s.source } });
  });

  // Проверка соединения и, если попросили, тестовое письмо. Сейчас узнать,
  // работает ли почта, можно только по отсутствию писем — это и чиним.
  router.post("/smtp/test", it, async (req, res) => {
    const check = await mailer.verify(db);
    if (!check.ok) return res.json(check);

    // Адрес читаем из базы, а не из сессии: сессия — снимок на момент входа, и
    // адрес мог появиться уже после него (скажем, локальной учётке его
    // проставили при следующем старте сервера). Иначе пришлось бы выходить и
    // заходить заново, чтобы отправить пробное письмо.
    const me = db.prepare("SELECT email, auth_type FROM users WHERE id = ?").get(req.session.user.id) || {};
    const to = (req.body && req.body.to) || me.email;

    if (!to) {
      // Формулировка зависит от того, откуда адрес вообще должен браться:
      // у доменной учётки — из LDAP, у локальной — из настроек сервера. Совет
      // «проверьте атрибут в домене» локальному администратору бесполезен.
      const where = me.auth_type === "local"
        ? "у локальной учётной записи адрес задаётся в настройках сервера (LOCAL_ADMIN_EMAIL)"
        : "у вашей учётной записи не заполнен адрес в домене";
      return res.json({
        ok: true,
        detail: check.detail,
        warning: `Соединение есть, но некуда отправить пробное письмо: ${where}`,
      });
    }
    if (!mailer.isEmail(to)) return res.status(400).json({ error: "Адрес получателя не похож на почтовый" });

    const sent = await mailer.send(db, {
      to,
      subject: "Проверка почты — Центр",
      text: "Это пробное письмо из раздела «Оповещения» платформы «Центр».\n" +
            "Если оно дошло — отправка настроена верно.",
    });
    res.json(sent.ok ? { ok: true, detail: `${check.detail}; пробное письмо отправлено на ${to}` } : sent);
  });

  // Журнал отправок: последние попытки со статусом и текстом ошибки.
  // История отправок — по страницам: ?page=N, по 10 строк (?limit= — до 100).
  router.get("/deliveries", it, (req, res) => {
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const total = db.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE channel IN ('email', 'iskra')").get().n;
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(pages, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
    const rows = db.prepare(`
      SELECT d.id, d.channel, d.address, d.status, d.error, d.created_at, d.sent_at,
             e.kind, e.subject
      FROM notification_deliveries d
      JOIN notification_events e ON e.id = d.event_id
      WHERE d.channel IN ('email', 'iskra')
      ORDER BY d.id DESC LIMIT ? OFFSET ?
    `).all(limit, (page - 1) * limit);
    const labels = { ...LEGACY_LABELS, ...Object.fromEntries(KINDS.map((k) => [k.kind, k.label])) };
    // Сколько ждёт отправки — для строки «В очереди: N» и кнопки «Очистить очередь».
    const queued = db.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE channel IN ('email', 'iskra') AND status = 'pending'").get().n;
    res.json({ deliveries: rows.map((r) => ({ ...r, label: labels[r.kind] || r.kind })), total, page, pages, limit, queued });
  });

  router.post("/deliveries/retry", it, async (req, res) => {
    // Кнопка в панели перебирает и то, что уже помечено неудачным: обычно её
    // жмут сразу после того, как поправили настройки или адрес.
    const count = await retryPending(db, { includeFailed: true });
    res.json({ ok: true, retried: count });
  });

  // Очистить очередь: после долгого простоя почты в ней копятся сотни устаревших
  // писем, и повтор разослал бы их все (см. clearQueue).
  router.post("/deliveries/clear", it, (req, res) => {
    const cleared = clearQueue(db);
    console.log(`[оповещения] очередь очищена: удалено ${cleared} (${req.session.user.ad_login})`);
    res.json({ ok: true, cleared });
  });

  // Кому уйдёт письмо по этой категории прямо сейчас — чтобы «почему Иванов не
  // получил» проверялось нажатием, а не рассуждением.
  router.get("/kinds/:kind/recipients", it, (req, res) => {
    const def = byKind(req.params.kind);
    if (!def) return res.status(404).json({ error: "Неизвестная категория оповещений" });
    if (def.recipients === RECIPIENTS.AUTHOR) {
      return res.json({ mode: "author", note: "Адрес берётся из домена у автора конкретной заявки" });
    }
    // У заимствующей категории список зависит от отдела заявки — показываем
    // все варианты, иначе ответ был бы неполным.
    if (def.recipients === RECIPIENTS.BORROW && def.borrowFrom.includes("@department")) {
      const departments = require("../config/departments");
      return res.json({
        mode: "borrow",
        byDepartment: departments.map((d) => ({
          name: d.name,
          emails: resolveEmails(db, def.kind, { department: d.role }),
        })),
      });
    }
    res.json({ mode: def.recipients, emails: resolveEmails(db, def.kind, {}) });
  });

  return router;
};

// Выдуманные данные для предпросмотра. Настоящих здесь быть не должно: экран
// настроек открывают и показывают, а в подстановках — ФИО и номера документов.
function sampleFor(def) {
  const base = {
    "номер": "ИТ-0148",
    "ссылка": "http://center.example.invalid/#detail/148",
    "тема": "Не печатает принтер в 212",
    "описание": "После обновления драйвера задания висят в очереди.",
    "автор": "Пробников Пробник Пробникович",
    "кабинет": "212",
    "важность": "обычная",
    "отдел": "ИТ",
    "статус": "в работе",
    "исполнитель": "Тестова Проба Тестовна",
    "текст": "Уточняю: принтер сетевой, модель на наклейке сзади.",
    "автор_комментария": "Тестова Проба Тестовна",
  };
  const certs = {
    "вид": "Сертификат",
    "фио": "Образцов Образец Образцович",
    "срок": "22.09.2026",
    "осталось_дней": "20",
    "номер_документа": "000000000000000001",
  };
  const smdr = { "период": "июль 2026", "минуты": "4210", "звонков": "1867" };
  const tasks = {
    "задача": "Заменить ИБП в серверной",
    "срок": "2 окт, пт, 18:00",
    "важность": "высокая",
    "ответственные": "Тестова Проба Тестовна, Пробников Пробник Пробникович",
    "ссылка": "Открыть: Центр → Задачи",
    "описание": "Старый пищит, модель согласована с ХОЗ.",
    "кто_назначил": "Образцов Образец Образцович",
    "осталось": "завтра",
    "просрочено": "2 дня",
    "автор_комментария": "Тестова Проба Тестовна",
    "текст": "ИБП привезут в среду утром.",
    "кому": "Проба Тестовна",
    "дата": "29 сен",
    "сводка": "Срок прошёл:\n  • Заменить ИБП в серверной — 28 сен, пн\n\nСегодня:\n  • Инвентаризация картриджей — 29 сен, вт",
    "просрочено_шт": "1",
    "сегодня_шт": "1",
  };
  if (def.source === "certs") return certs;
  if (def.source === "smdr") return smdr;
  if (def.source === "tasks") return tasks;
  return base;
}
