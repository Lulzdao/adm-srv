const express = require("express");
const { requireAuth } = require("../middleware/auth");
const { buildXlsx, XLSX_TYPE } = require("../services/xlsx");
const A = require("../services/assistant");

// ============================================================================
//  Ассистент → Учёт техники
//
//  Общая таблица отдела ИТ: имя хоста, версия системы, инвентарный номер,
//  кабинет «откуда → куда», примечание и столбцы, которые добавили сами. Строка —
//  единица техники; по сути это журнал передач.
//
//  Её ведут несколько человек одновременно, поэтому:
//  - правится одна ячейка за раз, и с правкой приходит значение, которое человек
//    видел (prev). Если кто-то успел поменять ячейку раньше — 409 с тем, что там
//    теперь, а не молчаливая перезапись чужой правки;
//  - экран раз в несколько секунд спрашивает «есть ли что новее моего rev»;
//  - удаление — пометка, строку можно вернуть; кто что поменял — в tech_history.
//
//  Видят и правят администраторы и исполнители отдела ИТ (как акты).
// ============================================================================

const FIELDS = [
  { key: "host", title: "Имя хоста", max: 100, width: 20 },
  { key: "os", title: "Версия системы", max: 100, width: 22 },
  { key: "inv", title: "Инвентарный номер", max: 100, width: 18 },
  { key: "room_from", title: "откуда", group: "Кабинет", max: 50, width: 11 },
  { key: "room_to", title: "куда", group: "Кабинет", max: 50, width: 11 },
  { key: "note", title: "Примечание", max: 2000, width: 40 },
];
const FIELD = Object.fromEntries(FIELDS.map((f) => [f.key, f]));
const CUSTOM_MAX = 500;
const COLUMNS_MAX = 20;
const COLUMN_TITLE_MAX = 60;

/** Учёт техники — администраторам и исполнителям отдела ИТ. */
function canTech(user) {
  const roles = user.roles && user.roles.length ? user.roles : (user.role ? [user.role] : []);
  return Boolean(user.is_admin) || roles.includes("it");
}

class Invalid extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
const fail = (msg, status, extra) => { throw new Invalid(msg, status, extra); };
const handle = (fn) => (req, res, next) => {
  try { fn(req, res); } catch (err) {
    if (err instanceof Invalid) return res.status(err.status).json({ error: err.message, ...err.extra });
    next(err);
  }
};
const parseId = (raw) => (/^[1-9]\d{0,17}$/.test(String(raw)) ? Number(raw) : null);

/** Значение ячейки: текст без краевых пробелов; пустое — null. */
function cellValue(value, { title, max }) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") fail(`«${title}» — должно быть текстом`);
  const v = String(value).replace(/\r\n?/g, "\n").trim();
  if (v.length > max) fail(`«${title}» — не длиннее ${max} символов`);
  return v || null;
}
const same = (a, b) => (a ?? "") === (b ?? "");
const parseExtra = (s) => { try { const o = JSON.parse(s || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } };

/** UTC из SQLite -> «ДД.ММ.ГГГГ» по часам сервера: для выгрузки. */
function localDate(utc) {
  const d = new Date(String(utc || "").replace(" ", "T") + "Z");
  if (isNaN(d)) return "";
  return A.ruDate(A.today(d));
}

module.exports = function techRoutes(db) {
  const router = express.Router();
  router.use(requireAuth);
  router.use("/tech", (req, res, next) => (canTech(req.session.user) ? next() : res.status(403).json({ error: "Недостаточно прав" })));

  const currentRev = () => db.prepare(`
    SELECT MAX(r) AS r FROM (SELECT COALESCE(MAX(rev), 0) AS r FROM tech_items UNION ALL SELECT COALESCE(MAX(rev), 0) FROM tech_columns)
  `).get().r;
  const nextRev = () => currentRev() + 1;

  function tx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try { const out = fn(); db.exec("COMMIT"); return out; } catch (err) { db.exec("ROLLBACK"); throw err; }
  }

  const columns = () => db.prepare("SELECT id, title FROM tech_columns WHERE deleted_at IS NULL ORDER BY position, id").all();
  function column(key) {
    const m = /^c([1-9]\d{0,17})$/.exec(String(key || ""));
    if (!m) return null;
    return db.prepare("SELECT id, title FROM tech_columns WHERE id = ? AND deleted_at IS NULL").get(Number(m[1])) || null;
  }

  const ROW_SQL = `
    SELECT t.*, cu.full_name AS created_by_name, uu.full_name AS updated_by_name, du.full_name AS deleted_by_name
    FROM tech_items t
    LEFT JOIN users cu ON cu.id = t.created_by
    LEFT JOIN users uu ON uu.id = t.updated_by
    LEFT JOIN users du ON du.id = t.deleted_by`;
  const shape = (r) => r && ({
    id: r.id, host: r.host, os: r.os, inv: r.inv, room_from: r.room_from, room_to: r.room_to, note: r.note,
    extra: parseExtra(r.extra),
    created_at: r.created_at, created_by_name: r.created_by_name,
    updated_at: r.updated_at, updated_by_name: r.updated_by_name,
    deleted_at: r.deleted_at, deleted_by_name: r.deleted_by_name,
  });
  const rowById = (id) => shape(db.prepare(`${ROW_SQL} WHERE t.id = ?`).get(id));
  function itemFromParams(req) {
    const id = parseId(req.params.id);
    const row = id && db.prepare("SELECT * FROM tech_items WHERE id = ?").get(id);
    if (!row) fail("Строка не найдена", 404);
    return row;
  }
  const history = (itemId, userId, action, field = null, oldValue = null, newValue = null) =>
    db.prepare("INSERT INTO tech_history (item_id, user_id, action, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)")
      .run(itemId, userId, action, field, oldValue, newValue);

  // ---- Таблица ---------------------------------------------------------------

  // ?rev=N — что видит экран. Ничего не менялось — короткий ответ без таблицы.
  router.get("/tech", (req, res) => {
    const rev = currentRev();
    if (req.query.rev !== undefined && Number(req.query.rev) === rev) return res.json({ rev, unchanged: true });
    const rows = db.prepare(`${ROW_SQL} ORDER BY t.id`).all().map(shape);
    res.json({ rev, fields: FIELDS.map(({ key, title, group }) => ({ key, title, group: group || null })), columns: columns(), rows });
  });

  // Новая строка — сразу в базе (пустая или с тем, что пришло), чтобы её видели
  // остальные и правили по ячейкам, как любую другую.
  router.post("/tech", handle((req, res) => {
    const user = req.session.user;
    const given = (req.body && req.body.values) || {};
    const values = Object.fromEntries(FIELDS.map((f) => [f.key, cellValue(given[f.key], f)]));
    const extra = {};
    for (const c of columns()) {
      const v = cellValue(given[`c${c.id}`], { title: c.title, max: CUSTOM_MAX });
      if (v !== null) extra[c.id] = v;
    }
    const id = tx(() => {
      const info = db.prepare(`
        INSERT INTO tech_items (host, os, inv, room_from, room_to, note, extra, created_by, rev)
        VALUES (@host, @os, @inv, @room_from, @room_to, @note, @extra, @user, @rev)
      `).run({ ...values, extra: JSON.stringify(extra), user: user.id, rev: nextRev() });
      const newId = Number(info.lastInsertRowid);
      history(newId, user.id, "create");
      return newId;
    });
    res.status(201).json({ rev: currentRev(), row: rowById(id) });
  }));

  // Правка одной ячейки. prev — значение, которое человек видел, когда начинал
  // править: разошлось с тем, что в базе, — 409, и решает человек, а не сервер.
  router.patch("/tech/:id", handle((req, res) => {
    const user = req.session.user;
    const item = itemFromParams(req);
    const b = req.body || {};
    const key = String(b.field || "");
    const field = FIELD[key];
    const col = field ? null : column(key);
    if (!field && !col) fail("Нет такого столбца — возможно, его только что удалили");
    const value = field ? cellValue(b.value, field) : cellValue(b.value, { title: col.title, max: CUSTOM_MAX });
    if (item.deleted_at) fail("Эту строку только что удалили", 409, { row: rowById(item.id) });
    const extra = parseExtra(item.extra);
    const current = field ? item[key] : (extra[col.id] ?? null);
    if (b.prev === undefined) fail("Не передано прежнее значение ячейки");
    if (!same(current, cellValue(b.prev, { title: "прежнее значение", max: 1e6 }))) {
      const who = db.prepare("SELECT full_name FROM users WHERE id = ?").get(item.updated_by);
      fail("Ячейку уже изменили", 409, { current, by: who ? who.full_name : null, row: rowById(item.id) });
    }
    if (same(current, value)) return res.json({ rev: currentRev(), row: rowById(item.id) });
    tx(() => {
      const rev = nextRev();
      if (field) {
        db.prepare(`UPDATE tech_items SET ${key} = ?, updated_by = ?, updated_at = datetime('now'), rev = ? WHERE id = ?`)
          .run(value, user.id, rev, item.id);
      } else {
        if (value === null) delete extra[col.id]; else extra[col.id] = value;
        db.prepare("UPDATE tech_items SET extra = ?, updated_by = ?, updated_at = datetime('now'), rev = ? WHERE id = ?")
          .run(JSON.stringify(extra), user.id, rev, item.id);
      }
      history(item.id, user.id, "edit", key, current, value);
    });
    res.json({ rev: currentRev(), row: rowById(item.id) });
  }));

  router.delete("/tech/:id", handle((req, res) => {
    const item = itemFromParams(req);
    if (!item.deleted_at) {
      tx(() => {
        db.prepare("UPDATE tech_items SET deleted_at = datetime('now'), deleted_by = ?, rev = ? WHERE id = ?").run(req.session.user.id, nextRev(), item.id);
        history(item.id, req.session.user.id, "delete");
      });
    }
    res.json({ rev: currentRev(), row: rowById(item.id) });
  }));

  router.post("/tech/:id/restore", handle((req, res) => {
    const item = itemFromParams(req);
    if (item.deleted_at) {
      tx(() => {
        db.prepare("UPDATE tech_items SET deleted_at = NULL, deleted_by = NULL, rev = ? WHERE id = ?").run(nextRev(), item.id);
        history(item.id, req.session.user.id, "restore");
      });
    }
    res.json({ rev: currentRev(), row: rowById(item.id) });
  }));

  router.get("/tech/:id/history", handle((req, res) => {
    const item = itemFromParams(req);
    const titles = Object.fromEntries([
      ...FIELDS.map((f) => [f.key, f.group ? `${f.group}: ${f.title}` : f.title]),
      // И удалённые столбцы: история правок в них остаётся.
      ...db.prepare("SELECT id, title FROM tech_columns").all().map((c) => [`c${c.id}`, c.title]),
    ]);
    const list = db.prepare(`
      SELECT h.at, h.action, h.field, h.old_value, h.new_value, u.full_name AS user_name
      FROM tech_history h LEFT JOIN users u ON u.id = h.user_id
      WHERE h.item_id = ? ORDER BY h.id
    `).all(item.id).map((h) => ({ ...h, field_title: h.field ? titles[h.field] || h.field : null }));
    res.json({ history: list });
  }));

  // ---- Свои столбцы ----------------------------------------------------------

  function columnTitle(raw, exceptId = null) {
    const title = cellValue(raw, { title: "Название столбца", max: COLUMN_TITLE_MAX });
    if (!title) fail("Введите название столбца");
    const taken = [...FIELDS.map((f) => f.title), "Кабинет", "Добавлено", ...columns().filter((c) => c.id !== exceptId).map((c) => c.title)];
    if (taken.some((t) => t.toLowerCase() === title.toLowerCase())) fail(`Столбец «${title}» уже есть`);
    return title;
  }

  router.post("/tech/columns", handle((req, res) => {
    if (columns().length >= COLUMNS_MAX) fail(`Своих столбцов — не больше ${COLUMNS_MAX}`);
    const title = columnTitle(req.body && req.body.title);
    const id = tx(() => {
      const pos = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM tech_columns").get().p;
      return Number(db.prepare("INSERT INTO tech_columns (title, position, created_by, rev) VALUES (?, ?, ?, ?)")
        .run(title, pos, req.session.user.id, nextRev()).lastInsertRowid);
    });
    res.status(201).json({ rev: currentRev(), column: { id, title } });
  }));

  function columnFromParams(req) {
    const id = parseId(req.params.id);
    const col = id && db.prepare("SELECT id, title FROM tech_columns WHERE id = ? AND deleted_at IS NULL").get(id);
    if (!col) fail("Столбец не найден — возможно, его уже удалили", 404);
    return col;
  }

  router.patch("/tech/columns/:id", handle((req, res) => {
    const col = columnFromParams(req);
    const title = columnTitle(req.body && req.body.title, col.id);
    db.prepare("UPDATE tech_columns SET title = ?, rev = ? WHERE id = ?").run(title, nextRev(), col.id);
    res.json({ rev: currentRev(), column: { id: col.id, title } });
  }));

  // Удалённый столбец пропадает с экрана и из выгрузки; значения в строках не
  // стираются (и история правок в нём остаётся).
  router.delete("/tech/columns/:id", handle((req, res) => {
    const col = columnFromParams(req);
    db.prepare("UPDATE tech_columns SET deleted_at = datetime('now'), rev = ? WHERE id = ?").run(nextRev(), col.id);
    res.json({ rev: currentRev() });
  }));

  // ---- Выгрузка в Excel --------------------------------------------------------

  router.get("/tech/export", (req, res) => {
    const cols = columns();
    const rows = db.prepare(`${ROW_SQL} WHERE t.deleted_at IS NULL ORDER BY t.id`).all().map(shape);
    const now = new Date();
    const buf = buildXlsx([{
      name: "Учёт техники",
      title: "Учёт техники",
      subtitle: `Выгружено ${A.ruDate(A.today(now))}, строк: ${rows.length}`,
      columns: [
        { title: "№", width: 6 },
        { title: "Добавлено", width: 12 },
        ...FIELDS.map((f) => ({ title: f.title, group: f.group, width: f.width })),
        ...cols.map((c) => ({ title: c.title, width: 18 })),
        { title: "Кто добавил", width: 24 },
      ],
      rows: rows.map((r, i) => [
        i + 1,
        localDate(r.created_at),
        ...FIELDS.map((f) => r[f.key] || ""),
        ...cols.map((c) => r.extra[c.id] || ""),
        r.created_by_name || "",
      ]),
    }], now);
    A.sendFile(res, buf, `Учёт техники ${A.today(now)}.xlsx`, XLSX_TYPE);
  });

  return router;
};

module.exports.FIELDS = FIELDS;
module.exports.canTech = canTech;
