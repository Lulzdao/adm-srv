'use strict';

require("./helpers/isolateEnv");
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { tempDir, resetModuleCache } = require("./helpers/tempDb");

// ============================================================================
//  Обновление структуры базы — всё или ничего
//
//  Схема и миграции выполняются одной транзакцией. Проверяем на базе «прежней
//  версии»: у users ещё нет is_admin и roles, а последний шаг обновления
//  срывается. После сбоя в базе не должно остаться ни одного изменения — ни
//  добавленных колонок, ни перенесённых данных, ни отметок, — а следующий
//  запуск без помехи должен пройти целиком.
// ============================================================================

function oldDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ad_login TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      department TEXT, email TEXT, phone TEXT,
      role TEXT NOT NULL DEFAULT 'user'
    );
    INSERT INTO users (ad_login, full_name, role) VALUES ('ispolnitel', 'Исполнитель Старый', 'it');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  return db;
}

function initWith(file) {
  process.env.DB_PATH = file;
  resetModuleCache();
  return require("../db/init").initDb();
}

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

test("сбой на последнем шаге обновления откатывает все шаги", (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "old.db");

  // Помеха: последний шаг (перенос уведомлений) ставит отметку в settings — её и срываем.
  const prep = oldDatabase(file);
  prep.exec(`CREATE TRIGGER сорвать BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'помеха из теста'); END;`);
  prep.close();

  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    assert.throws(() => initWith(file), /помеха из теста/);
  } finally {
    console.error = origError;
  }

  const after = new DatabaseSync(file);
  try {
    assert.deepStrictEqual(columns(after, "users").filter((c) => c === "is_admin" || c === "roles"), [],
      "колонки, добавленные первыми шагами, должны откатиться");
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(!tables.includes("tickets"), "таблицы из схемы тоже не должны остаться");
    assert.strictEqual(after.prepare("SELECT COUNT(*) AS n FROM settings").get().n, 0);

    assert.ok(errors.some((e) => /отменено целиком/.test(e)), "в журнале — что обновление отменено целиком");

    // Помеху убрали — следующий запуск проходит целиком и переносит данные.
    after.exec("DROP TRIGGER сорвать");
  } finally {
    after.close();
  }
  const db = initWith(file);
  try {
    assert.ok(columns(db, "users").includes("is_admin") && columns(db, "users").includes("roles"));
    assert.strictEqual(db.prepare("SELECT roles FROM users WHERE ad_login = 'ispolnitel'").get().roles, ",it,");
    assert.ok(db.prepare("SELECT value FROM settings WHERE key = 'notifications_migrated_v2'").get());
  } finally {
    db.close();
  }
});

test("свежая база по-прежнему создаётся, повторный запуск ничего не ломает", (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "new.db");
  initWith(file).close();
  const db = initWith(file);
  try {
    assert.ok(columns(db, "tickets").length > 0);
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM categories").get().n > 0);
  } finally {
    db.close();
  }
});

test("общий ящик рассылок из прежних настроек переезжает в список ящиков вместе с паролем и группой", () => {
  const { freshDb, resetModuleCache } = require("./helpers/tempDb");
  const { db, cleanup } = freshDb();
  try {
    const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    set.run("mail_from", "rassylka@example.invalid");
    set.run("mail_password", "пароль-приложения");
    set.run("mail_shared_group", "Рассылка-Цены");
    set.run("mail_user", "rassylka");
    const uid = db.prepare("INSERT INTO users (ad_login, full_name) VALUES ('u', 'Тестов Т.Т.')").run().lastInsertRowid;
    db.prepare("INSERT INTO mail_campaigns (created_by, subject, body, sender_mode, sender_address, status) VALUES (?, 'Т', 'Б', 'shared', 'rassylka@example.invalid', 'paused')").run(uid);
    db.close();

    resetModuleCache();
    const db2 = require("../db/init").initDb();
    const box = db2.prepare("SELECT * FROM mail_boxes").get();
    assert.deepStrictEqual([box.address, box.ad_group], ["rassylka@example.invalid", "Рассылка-Цены"]);
    // Пароль в том же запуске ещё и шифруется (encryptStoredPasswords, services/secretBox.js).
    assert.match(box.password, /^enc:v1:/);
    assert.strictEqual(require("../services/secretBox").open(box.password), "пароль-приложения");
    assert.strictEqual(db2.prepare("SELECT mailbox_id FROM mail_campaigns").get().mailbox_id, box.id, "идущая рассылка знает свой ящик");
    assert.strictEqual(db2.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'mail_from' OR key LIKE 'mail_password' OR key LIKE 'mail_user' OR key LIKE 'mail_shared_group'").get().n, 0);
    db2.close();
    // Повторный запуск ничего не дублирует.
    resetModuleCache();
    const db3 = require("../db/init").initDb();
    assert.strictEqual(db3.prepare("SELECT COUNT(*) AS n FROM mail_boxes").get().n, 1);
    db3.close();
  } finally {
    cleanup();
  }
});

test("таблицы убранных разделов Ассистента удаляются при запуске, подписанты «заместитель», «начальник ОИРиТ» и комиссия — тоже", () => {
  const { freshDb, resetModuleCache } = require("./helpers/tempDb");
  const { db, cleanup } = freshDb();
  try {
    for (const t of ["asst_journal", "asst_transfers", "asst_links", "asst_equipment", "asst_parts"]) db.exec(`CREATE TABLE ${t} (id INTEGER)`);
    db.prepare("INSERT INTO settings (key, value) VALUES ('asst_equipment_imported_at', 'x'), ('asst_act_start_2026', '40'), ('asst_org_name', 'Липецкстат')").run();
    db.prepare("INSERT INTO asst_people (role, name) VALUES ('it_chief', 'Тестов Т.Т.'), ('deputy', 'Замов З.З.'), ('boss', 'Главный Г.Г.'), ('chair', 'Председательский П.П.'), ('member', 'Членов Ч.Ч.')").run();
    for (const c of ["name_gen", "chief_post", "chief_post_gen", "chief_post_dat", "chief_name_gen"]) db.exec(`ALTER TABLE asst_depts ADD COLUMN ${c} TEXT`);
    db.prepare("INSERT INTO asst_depts (name, chief_name, chief_name_gen, chief_name_dat) VALUES ('Отдел выдуманный', 'Первов П.П.', 'Первова П.П.', 'Первову П.П.')").run();
    db.close();
    resetModuleCache();
    const db2 = require("../db/init").initDb();
    const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const t of ["asst_journal", "asst_transfers", "asst_links", "asst_equipment", "asst_parts"]) assert.ok(!tables.includes(t), t);
    assert.deepStrictEqual(db2.prepare("SELECT key FROM settings WHERE key LIKE 'asst_%'").all().map((r) => r.key), ["asst_org_name"]);
    assert.deepStrictEqual(db2.prepare("SELECT role FROM asst_people").all().map((r) => r.role), ["boss"]);
    assert.deepStrictEqual({ ...db2.prepare("SELECT name, chief_name, chief_name_dat FROM asst_depts").get() },
      { name: "Отдел выдуманный", chief_name: "Первов П.П.", chief_name_dat: "Первову П.П." }, "лишние столбцы отделов убраны, данные целы");
    assert.deepStrictEqual(db2.prepare("PRAGMA table_info(asst_depts)").all().map((c) => c.name), ["id", "name", "chief_name", "chief_name_dat", "sort"]);
    db2.close();
  } finally {
    cleanup();
  }
});

test("двойники из-за регистра логина сливаются в одну запись: заявки, комментарии, задачи — на ней, входы двойника сброшены", () => {
  const { freshDb, resetModuleCache } = require("./helpers/tempDb");
  const { db, cleanup } = freshDb();
  try {
    // База «до исправления»: индекса без учёта регистра ещё нет. Люди и логины выдуманы.
    db.exec("DROP INDEX IF EXISTS idx_users_login_nocase");
    const ins = db.prepare("INSERT INTO users (ad_login, full_name, role, roles, auth_type, last_login_at) VALUES (?, ?, 'it', ',it,', 'ad', ?)");
    const a = Number(ins.run("48.ProbnikovPP", "Пробников П.П.", "2026-09-01 10:00:00").lastInsertRowid);
    const b = Number(ins.run("48.probnikovpp", "Пробников Пробник Пробникович", "2026-09-20 10:00:00").lastInsertRowid);
    const other = Number(ins.run("48.obrazcov", "Образцов О.О.", null).lastInsertRowid);
    const cat = db.prepare("SELECT id FROM categories LIMIT 1").get().id;
    const t1 = Number(db.prepare("INSERT INTO tickets (display_id, title, category_id, created_by, assigned_to) VALUES ('ИТ-0001', 'x', ?, ?, ?)").run(cat, a, b).lastInsertRowid);
    db.prepare("INSERT INTO comments (ticket_id, user_id, text) VALUES (?, ?, 'y')").run(t1, b);
    const task = Number(db.prepare("INSERT INTO tasks (title, created_by) VALUES ('z', ?)").run(b).lastInsertRowid);
    for (const u of [a, b, other]) db.prepare("INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)").run(task, u);
    db.prepare("INSERT INTO sessions (sid, sess, expires) VALUES ('s-dup', ?, 9e15), ('s-keep', ?, 9e15)").run(
      JSON.stringify({ user: { id: b } }), JSON.stringify({ user: { id: other } }));
    db.close();
    resetModuleCache();
    const db2 = require("../db/init").initDb();
    const users = db2.prepare("SELECT id, ad_login, full_name FROM users ORDER BY id").all().map((r) => ({ ...r }));
    assert.deepStrictEqual(users, [
      { id: a, ad_login: "48.probnikovpp", full_name: "Пробников Пробник Пробникович" },
      { id: other, ad_login: "48.obrazcov", full_name: "Образцов О.О." },
    ], "осталась ранняя запись с профилем последнего входа");
    assert.deepStrictEqual({ ...db2.prepare("SELECT created_by, assigned_to FROM tickets").get() }, { created_by: a, assigned_to: a });
    assert.strictEqual(db2.prepare("SELECT user_id FROM comments").get().user_id, a);
    assert.strictEqual(db2.prepare("SELECT created_by FROM tasks").get().created_by, a);
    assert.deepStrictEqual(db2.prepare("SELECT user_id FROM task_assignees ORDER BY user_id").all().map((r) => r.user_id), [a, other]);
    assert.deepStrictEqual(db2.prepare("SELECT sid FROM sessions").all().map((r) => r.sid), ["s-keep"]);
    assert.throws(() => db2.prepare("INSERT INTO users (ad_login, full_name, auth_type) VALUES ('48.OBRAZCOV', 'x', 'ad')").run(), /UNIQUE/,
      "больше двойников не завести");
    db2.close();
  } finally {
    cleanup();
  }
});

test("общий лист заметок становится первой карточкой, лист удаляется", () => {
  const { freshDb, resetModuleCache } = require("./helpers/tempDb");
  const { db, cleanup } = freshDb();
  try {
    db.exec("CREATE TABLE notes_board (id INTEGER PRIMARY KEY, html TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 0, updated_by INTEGER, updated_at TEXT)");
    db.prepare("INSERT INTO notes_board (id, html, version) VALUES (1, '<p>Выдуманный план</p>', 3)").run();
    db.close();
    resetModuleCache();
    const db2 = require("../db/init").initDb();
    assert.ok(!db2.prepare("SELECT 1 FROM sqlite_master WHERE name = 'notes_board'").get());
    assert.deepStrictEqual(db2.prepare("SELECT title, html FROM notes").all().map((r) => ({ ...r })), [{ title: "Заметки", html: "<p>Выдуманный план</p>" }]);
    db2.close();
  } finally {
    cleanup();
  }
});

