'use strict';

const test = require("node:test");
const assert = require("node:assert");

const { freshDb, makeTicket } = require("./helpers/tempDb");
const { startApp, makeLocalUser, client } = require("./helpers/httpApp");

// ============================================================================
//  Заявки по HTTP: права доступа и видимость
//
//  Всё здесь идёт через настоящий сервер — вход, кука, маршрут. Данные
//  выдуманы: настоящих ФИО и заявок в тестах быть не должно.
// ============================================================================

/** Общая обстановка: заявитель, исполнитель хозотдела, админ и заявка в ИТ. */
async function stand(t) {
  const { db, cleanup } = freshDb();
  const app = await startApp(db);
  t.after(async () => { await app.close(); cleanup(); });

  const ids = {
    заявитель: await makeLocalUser(db, { login: "!сотрудник", name: "Сотрудник Тестовый", role: "user" }),
    админ: await makeLocalUser(db, { login: "!ит", name: "Админ Тестовый", role: "it", isAdmin: true }),
    хозяйственник: await makeLocalUser(db, { login: "!хоз", name: "Хозяйственник Тестовый", role: "hoz" }),
    посторонний: await makeLocalUser(db, { login: "!чужой", name: "Посторонний Тестовый", role: "user" }),
  };

  const заявитель = client(app.url);
  await заявитель.login("!сотрудник");
  const создано = await заявитель.post("/api/tickets", {
    title: "Не печатает принтер", description: "Мигает лампочка", room: "212", priority: "medium",
  });
  assert.strictEqual(создано.status, 201, `заявка не создалась: ${создано.text}`);

  return { db, app, ids, заявитель, ticketId: создано.json.id };
}

test("внутренняя заметка не видна заявителю", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  const админ = client(app.url);
  await админ.login("!ит");
  const r = await админ.post(`/api/tickets/${ticketId}/comments`, {
    text: "Списываем принтер, пользователю не сообщаем", is_internal: true,
  });
  assert.strictEqual(r.status, 201, r.text);

  const глазамиЗаявителя = await заявитель.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(глазамиЗаявителя.status, 200);
  const тексты = глазамиЗаявителя.json.ticket.comments.map((c) => c.text);
  assert.deepStrictEqual(тексты, [], "заявитель не должен видеть ни одной внутренней заметки");
});

test("внутренняя заметка видна тому, кто ведёт заявку", async (t) => {
  const { app, ticketId } = await stand(t);

  const админ = client(app.url);
  await админ.login("!ит");
  await админ.post(`/api/tickets/${ticketId}/comments`, { text: "Служебная пометка", is_internal: true });

  const глазамиАдмина = await админ.get(`/api/tickets/${ticketId}`);
  const заметки = глазамиАдмина.json.ticket.comments.filter((c) => c.is_internal);
  assert.strictEqual(заметки.length, 1, "исполнитель обязан видеть свои заметки");
  assert.strictEqual(заметки[0].text, "Служебная пометка");
});

test("обычный комментарий виден обеим сторонам", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  const админ = client(app.url);
  await админ.login("!ит");
  await админ.post(`/api/tickets/${ticketId}/comments`, { text: "Выезжаем сегодня", is_internal: false });

  for (const [кто, кл] of [["заявитель", заявитель], ["админ", админ]]) {
    const r = await кл.get(`/api/tickets/${ticketId}`);
    assert.ok(r.json.ticket.comments.some((c) => c.text === "Выезжаем сегодня"),
      `${кто} должен видеть открытый комментарий`);
  }
});

test("исполнитель чужого отдела не может пометить заметку внутренней", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  // Хозяйственник видит заявку в ИТ, только если сам её создал или назначен.
  // Возьмём его собственную заявку в ИТ — там он заявитель, а не исполнитель.
  const хоз = client(app.url);
  await хоз.login("!хоз");
  const своя = await хоз.post("/api/tickets", {
    title: "Нужен новый монитор", description: "Мерцает", room: "301", priority: "low",
  });
  assert.strictEqual(своя.status, 201, своя.text);

  const r = await хоз.post(`/api/tickets/${своя.json.id}/comments`, {
    text: "Пометка, которую я сам бы не увидел", is_internal: true,
  });
  assert.strictEqual(r.status, 201);

  // Заметка должна была стать открытой: иначе автор создал бы запись,
  // невидимую ему самому.
  const свояКарточка = await хоз.get(`/api/tickets/${своя.json.id}`);
  const c = свояКарточка.json.ticket.comments.find((x) => x.text.startsWith("Пометка"));
  assert.ok(c, "комментарий обязан остаться виден автору");
  assert.strictEqual(c.is_internal, 0, "внутренней её делать нельзя — автор её не увидит");
  assert.strictEqual(заявитель.cookie === "", false); // сессии не перепутались
});

test("посторонний не открывает чужую заявку", async (t) => {
  const { app, ticketId } = await stand(t);
  const чужой = client(app.url);
  await чужой.login("!чужой");
  const r = await чужой.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(r.status, 403, "чужая заявка должна закрываться 403, а не отдаваться");
});

test("без входа карточка не отдаётся", async (t) => {
  const { app, ticketId } = await stand(t);
  const аноним = client(app.url);
  const r = await аноним.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(r.status, 401);
});

test("заявитель не может менять статус своей заявки", async (t) => {
  const { заявитель, ticketId } = await stand(t);
  const r = await заявитель.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  assert.strictEqual(r.status, 403, "право видеть заявку не даёт права ею управлять");
});

test("некорректный идентификатор — 400, а не 500", async (t) => {
  const { заявитель } = await stand(t);
  for (const плохой of ["0", "abc", "-1", "1.5", "..%2f..%2fetc"]) {
    const r = await заявитель.get(`/api/tickets/${плохой}`);
    assert.ok(r.status === 400 || r.status === 404,
      `для "${плохой}" ожидался 400/404, получен ${r.status}`);
  }
});

test("номер заявки не переиспользуется после удаления строки из базы", async (t) => {
  const { db, app, заявитель, ticketId } = await stand(t);

  const первый = db.prepare("SELECT display_id FROM tickets WHERE id = ?").get(ticketId);
  assert.strictEqual(первый.display_id, "ИТ-0001");

  const второй = await заявитель.post("/api/tickets", {
    title: "Вторая заявка", description: "проверка нумерации", room: "212", priority: "low",
  });
  assert.strictEqual(второй.status, 201, второй.text);
  assert.strictEqual(
    db.prepare("SELECT display_id FROM tickets WHERE id = ?").get(второй.json.id).display_id,
    "ИТ-0002"
  );

  // Чистка тестовых заявок прямо в базе — обычное дело у администратора.
  db.prepare("DELETE FROM tickets WHERE id = ?").run(ticketId);

  const третий = await заявитель.post("/api/tickets", {
    title: "Третья заявка", description: "после удаления первой", room: "212", priority: "low",
  });
  assert.strictEqual(третий.status, 201,
    `создание упало после удаления заявки — счётчик откатился: ${третий.text}`);
  assert.strictEqual(
    db.prepare("SELECT display_id FROM tickets WHERE id = ?").get(третий.json.id).display_id,
    "ИТ-0003",
    "номер должен продолжаться от наибольшего, а не от количества"
  );
  assert.ok(app);
});

test("отвергнутое вложение не отменяет уже созданную заявку", async (t) => {
  const { db, app, заявитель, ticketId } = await stand(t);

  // Тип не из белого списка — multer отвергнет его на входе.
  const форма = new FormData();
  форма.append("file", new Blob(["MZ выдуманное содержимое"], { type: "application/x-msdownload" }), "вирус.exe");
  const r = await fetch(`${app.url}/api/tickets/${ticketId}/attachments`, {
    method: "POST", headers: { Cookie: заявитель.cookie }, body: форма,
  });

  assert.strictEqual(r.status, 400, "недопустимый тип должен отвергаться с 400, а не 500");
  const карточка = await заявитель.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(карточка.status, 200, "заявка обязана остаться на месте");
  assert.strictEqual(карточка.json.ticket.attachments.length, 0);
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM tickets").get().c, 1,
    "второй заявки появиться не должно");
});

test("допустимое вложение прикрепляется и видно в карточке", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  const форма = new FormData();
  форма.append("file", new Blob(["выдуманный текст"], { type: "text/plain" }), "записка.txt");
  const r = await fetch(`${app.url}/api/tickets/${ticketId}/attachments`, {
    method: "POST", headers: { Cookie: заявитель.cookie }, body: форма,
  });
  assert.strictEqual(r.status, 201, await r.text());

  const карточка = await заявитель.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(карточка.json.ticket.attachments.length, 1);
  assert.strictEqual(карточка.json.ticket.attachments[0].filename, "записка.txt");
});

test("имя вложения сохраняется как есть — экранирование лежит на фронтенде", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  // Имя с кавычкой: раньше оно разрывало атрибут download в разметке.
  const враждебное = 'отчёт" onmouseover="1" x=".txt';
  const форма = new FormData();
  форма.append("file", new Blob(["выдуманный текст"], { type: "text/plain" }), враждебное);
  const r = await fetch(`${app.url}/api/tickets/${ticketId}/attachments`, {
    method: "POST", headers: { Cookie: заявитель.cookie }, body: форма,
  });
  assert.strictEqual(r.status, 201, await r.text());

  const карточка = await заявитель.get(`/api/tickets/${ticketId}`);
  const имя = карточка.json.ticket.attachments[0].filename;
  // Кавычку и переводы строк отправитель экранирует сам, ещё в заголовке
  // Content-Disposition (%22) — так делают и браузеры, и fetch. Поэтому через
  // обычную форму кавычка до базы не доходит. Но сервер имя НЕ чистит, и
  // клиент, который отправит запрос не через форму, положит в базу что угодно:
  // экранирование при выводе остаётся обязанностью фронтенда (test/frontend.test.js).
  assert.ok(имя.includes("%22"), `ожидалось экранированное имя, получено: ${имя}`);
  assert.ok(имя.startsWith("отчёт"), `кириллица должна доехать целой, получено: ${имя}`);
});

test("список заявок ограничен и сообщает полное число", async (t) => {
  const { db, app, заявитель, ticketId } = await stand(t);

  // Заявок больше предела делать незачем — проверяем сам договор ответа.
  const r = await заявитель.get("/api/tickets");
  assert.strictEqual(r.status, 200, r.text);
  assert.ok(Array.isArray(r.json.tickets));
  assert.strictEqual(typeof r.json.total, "number", "клиент подписывает счётчик по total");
  assert.strictEqual(typeof r.json.limit, "number", "и должен знать, сколько строк ему отдали");
  assert.strictEqual(r.json.total, 1);
  assert.ok(r.json.tickets.length <= r.json.limit);
  assert.ok(db && ticketId);
});

test("счётчик списка считается по тем же условиям, что и выдача", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  // Вторая заявка в другом статусе: фильтр обязан влиять и на выдачу, и на total,
  // иначе на экране «5 заявок» при одной строке.
  const вторая = await заявитель.post("/api/tickets", {
    title: "Вторая заявка", description: "для фильтра", room: "212", priority: "low",
  });
  assert.strictEqual(вторая.status, 201, вторая.text);

  const админ = client(app.url);
  await админ.login("!ит");
  await админ.patch(`/api/tickets/${вторая.json.id}`, { status: "closed" });

  const открытые = await заявитель.get("/api/tickets");
  assert.strictEqual(открытые.json.total, 1, "закрытая заявка не должна попадать в счётчик открытых");
  assert.strictEqual(открытые.json.tickets.length, 1);

  const все = await заявитель.get("/api/tickets?status=all");
  assert.strictEqual(все.json.total, 2);
  assert.ok(ticketId);
});

test("сводка для дашборда считается на сервере, а не в браузере", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");

  const r = await админ.get("/api/admin/stats");
  assert.strictEqual(r.status, 200, r.text);
  for (const поле of ["total", "open", "critical", "closedTotal", "byCategory"]) {
    assert.ok(поле in r.json, `в сводке нет поля ${поле}`);
  }
  assert.strictEqual(r.json.total, 1);
  assert.strictEqual(r.json.open, 1);
  assert.strictEqual(r.json.critical, 0);
  assert.strictEqual(r.json.closedTotal, 0);
  assert.strictEqual(typeof r.json.byCategory, "object");

  await админ.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  const после = await админ.get("/api/admin/stats");
  assert.strictEqual(после.json.open, 0);
  assert.strictEqual(после.json.closedTotal, 1);

  // Сводка — только для ИТ: заявитель её не получает.
  const чужой = await заявитель.get("/api/admin/stats");
  assert.strictEqual(чужой.status, 403);
});

// ---------------------------------------------------------------------------
//  Сокращённый набор статусов
//
//  Статусов осталось три: новая, в работе, закрыта. Прежние «ожидание»,
//  «выполнена» и «отменена» убраны, и важно, чтобы их не осталось ни во входе
//  (сервер обязан их отвергать), ни в базе (существующие заявки переводятся при
//  запуске — иначе они выпали бы и из текущих, и из архива).
// ---------------------------------------------------------------------------

test("сервер принимает только известные статусы", async (t) => {
  const { app, ids, ticketId } = await stand(t);
  void ids;
  const админ = client(app.url);
  await админ.login("!ит");

  for (const статус of ["new", "progress", "deferred", "closed"]) {
    const r = await админ.patch(`/api/tickets/${ticketId}`, { status: статус });
    assert.strictEqual(r.status, 200, `«${статус}» обязан приниматься: ${r.text}`);
  }
  for (const статус of ["waiting", "resolved", "cancelled", "готово"]) {
    const r = await админ.patch(`/api/tickets/${ticketId}`, { status: статус });
    assert.strictEqual(r.status, 400, `«${статус}» больше не существует и должен отвергаться`);
  }
});

test("закрытая заявка уходит из текущих в архив", async (t) => {
  const { app, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");

  assert.strictEqual((await админ.get("/api/tickets?status=")).json.total, 1, "пока не закрыта — в текущих");
  assert.strictEqual((await админ.get("/api/tickets?status=archive")).json.total, 0);

  await админ.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  assert.strictEqual((await админ.get("/api/tickets?status=")).json.total, 0, "закрытая в текущих остаться не должна");
  assert.strictEqual((await админ.get("/api/tickets?status=archive")).json.total, 1, "и обязана быть в архиве");
});

test("заявки со снятыми статусами переводятся, а история не трогается", async (t) => {
  // База из прошлой версии: та же таблица, но со старым CHECK — в нынешней
  // схеме значения вроде "cancelled" уже не записать, а именно с ними
  // миграция и должна разбираться.
  const { DatabaseSync } = require("node:sqlite");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adm-srv-old-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const старая = new DatabaseSync(path.join(dir, "old.db"));
  старая.exec(`
    CREATE TABLE tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'new'
        CHECK (status IN ('new', 'progress', 'waiting', 'resolved', 'closed', 'cancelled')));
    CREATE TABLE status_history (id INTEGER PRIMARY KEY AUTOINCREMENT, new_status TEXT NOT NULL);
  `);
  for (const st of ["new", "progress", "waiting", "resolved", "closed", "cancelled"]) {
    старая.prepare("INSERT INTO tickets (status) VALUES (?)").run(st);
    старая.prepare("INSERT INTO status_history (new_status) VALUES (?)").run(st);
  }

  const { migrateStatuses } = require("../db/init");
  migrateStatuses(старая);

  // node:sqlite отдаёт строки объектами без прототипа — deepStrictEqual их не примет.
  const стало = старая.prepare("SELECT status, COUNT(*) n FROM tickets GROUP BY status ORDER BY status").all().map((r) => ({ ...r }));
  const история = старая.prepare("SELECT COUNT(*) n FROM status_history WHERE new_status IN ('waiting','resolved','cancelled')").get();
  старая.close();

  assert.deepStrictEqual(стало, [
    { status: "closed", n: 3 },   // closed + resolved + cancelled
    { status: "new", n: 1 },
    { status: "progress", n: 2 }, // progress + waiting
  ], "иначе заявка со снятым статусом не попадёт ни в текущие, ни в архив");
  assert.strictEqual(история.n, 3, "история переходов — летопись, переписывать её нельзя");
});

// Все маршруты, работающие с одной заявкой, отказывают одинаково: кривой номер —
// 400, нет такой заявки — 404, нет прав — 403, и всегда JSON с текстом ошибки.
// Держит в согласии пять обработчиков, у которых загрузка заявки и проверка прав
// общие.
test("все маршруты одной заявки отказывают одинаково: 400, 404, 403", async (t) => {
  const { app, ticketId } = await stand(t);
  const чужой = client(app.url);
  await чужой.login("!чужой");

  const маршруты = [
    ["get", (id) => `/api/tickets/${id}/assignees`],
    ["patch", (id) => `/api/tickets/${id}`, { priority: "high" }],
    ["post", (id) => `/api/tickets/${id}/comments`, { text: "уточнение" }],
    ["post", (id) => `/api/tickets/${id}/attachments`, {}],
    ["get", (id) => `/api/tickets/${id}/attachments/1`],
  ];

  for (const [метод, адрес, тело] of маршруты) {
    for (const [id, ждём] of [["abc", 400], ["999999", 404], [ticketId, 403]]) {
      const r = await чужой[метод](адрес(id), тело);
      assert.strictEqual(r.status, ждём, `${метод.toUpperCase()} ${адрес(id)}: ${r.text}`);
      assert.ok(r.json && typeof r.json.error === "string", `${адрес(id)}: ответ не JSON с ошибкой`);
    }
  }
});

// Список заявок — по страницам. Раньше отдавались первые 200 строк, и до более старых
// можно было добраться только поиском.
test("список по страницам: каждая заявка ровно на одной странице, край — последняя страница", async (t) => {
  const { db, ids, заявитель } = await stand(t);
  // 120 заявок с ОДИНАКОВЫМ временем создания — ровно тот случай, когда без
  // второго ключа сортировки строки переезжали бы между страницами.
  for (let i = 1; i <= 120; i++) {
    makeTicket(db, { displayId: `ИТ-${String(i + 1000)}`, title: `Заявка ${i}`, createdBy: ids.заявитель });
  }
  db.prepare("UPDATE tickets SET created_at = '2026-01-01 10:00:00', updated_at = '2026-01-01 10:00:00'").run();

  const стр = async (n) => {
    const r = await заявитель.get(`/api/tickets${n === undefined ? "" : `?page=${n}`}`);
    assert.strictEqual(r.status, 200, r.text);
    return r.json;
  };
  const p1 = await стр(1);
  assert.strictEqual(p1.total, 121);
  assert.strictEqual(p1.pages, 3);
  assert.strictEqual(p1.page, 1);
  assert.strictEqual(p1.tickets.length, p1.limit);

  const всего = [];
  for (let n = 1; n <= p1.pages; n++) всего.push(...(await стр(n)).tickets.map((x) => x.id));
  assert.strictEqual(всего.length, 121, "сумма страниц — все заявки");
  assert.strictEqual(new Set(всего).size, 121, "ни одна заявка не повторилась и не потерялась");

  const заКраем = await стр(99);
  assert.strictEqual(заКраем.page, 3, "страница за концом списка — это последняя, а не пустая");
  assert.ok(заКраем.tickets.length > 0);
  assert.strictEqual((await стр(undefined)).page, 1, "без номера — первая");

  // Порядок — по созданию: правка заявки её не поднимает, новая — сверху.
  const первая = всего[0];
  const последняя = всего[всего.length - 1];
  db.prepare("UPDATE tickets SET updated_at = '2026-06-01 10:00:00' WHERE id = ?").run(последняя);
  assert.strictEqual((await стр(1)).tickets[0].id, первая, "изменённая не всплыла");
  db.prepare("UPDATE tickets SET created_at = '2026-06-01 10:00:00' WHERE id = ?").run(последняя);
  assert.strictEqual((await стр(1)).tickets[0].id, последняя, "созданная позже — первой");

  for (const плохой of ["0", "-1", "abc", "1.5"]) {
    assert.strictEqual((await заявитель.get(`/api/tickets?page=${плохой}`)).status, 400, `page=${плохой}`);
  }
});

test("закрыл без исполнителя — стал исполнителем; назначенный исполнитель при закрытии остаётся; отметки гаснут", async (t) => {
  const { db, app, ids, ticketId } = await stand(t);
  const it2 = await makeLocalUser(db, { login: "!ит2", name: "Исполнитель Второй", role: "it" });
  // Отметка «новая заявка» у второго исполнителя, которую он ещё не открывал.
  const ev = db.prepare("INSERT INTO notification_events (kind, source, ticket_id, dedup_key) VALUES ('ticket_new:it', 'helpdesk', ?, 'k-test')").run(ticketId).lastInsertRowid;
  db.prepare("INSERT INTO notification_deliveries (event_id, channel, user_id, status) VALUES (?, 'inapp', ?, 'sent')").run(ev, it2);

  const админ = client(app.url); await админ.login("!ит");
  // Назначен другой — закрывает админ: заявка закрыта под именем назначенного.
  assert.strictEqual((await админ.patch(`/api/tickets/${ticketId}`, { assigned_to: it2 })).status, 200);
  const r = await админ.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(db.prepare("SELECT assigned_to FROM tickets WHERE id = ?").get(ticketId).assigned_to, it2);
  // Без исполнителя — исполнителем становится закрывший.
  const заявитель = client(app.url); await заявитель.login("!сотрудник");
  const вторая = (await заявитель.post("/api/tickets", { title: "Вторая", description: "x", priority: "medium" })).json.id;
  assert.strictEqual((await админ.patch(`/api/tickets/${вторая}`, { status: "closed" })).status, 200);
  assert.strictEqual(db.prepare("SELECT assigned_to FROM tickets WHERE id = ?").get(вторая).assigned_to, ids.админ);

  const колокольчик = (uid) => db.prepare(`
    SELECT e.kind FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id
    WHERE d.channel = 'inapp' AND d.user_id = ? AND e.ticket_id = ?`).all(uid, ticketId).map((x) => x.kind);
  assert.deepStrictEqual(колокольчик(it2), [], "непрочитанная «новая заявка» у второго исполнителя пропала");
  assert.deepStrictEqual(колокольчик(ids.заявитель), ["ticket_resolved"], "автору — только «заявка закрыта»");
  assert.ok(db.prepare("SELECT 1 FROM notification_events WHERE id = ?").get(ev), "событие в ленте осталось");
});

test("закрыли и в том же запросе явно назначили исполнителя — исполнитель тот, кого назначили", async (t) => {
  const { db, app, ticketId } = await stand(t);
  const it2 = await makeLocalUser(db, { login: "!ит2", name: "Исполнитель Второй", role: "it" });
  const админ = client(app.url); await админ.login("!ит");
  assert.strictEqual((await админ.patch(`/api/tickets/${ticketId}`, { status: "closed", assigned_to: it2 })).status, 200);
  assert.strictEqual(db.prepare("SELECT assigned_to FROM tickets WHERE id = ?").get(ticketId).assigned_to, it2);
});

test("список — по времени создания: смена исполнителя не поднимает заявку наверх", async (t) => {
  const { db, app, ids, заявитель, ticketId } = await stand(t);
  db.prepare("UPDATE tickets SET created_at = datetime('now', '-1 hour') WHERE id = ?").run(ticketId);
  const вторая = (await заявитель.post("/api/tickets", { title: "Вторая", description: "x", priority: "medium" })).json.id;
  const админ = client(app.url); await админ.login("!ит");
  await админ.patch(`/api/tickets/${ticketId}`, { assigned_to: ids.админ });
  const ids_ = (await админ.get("/api/tickets?status=")).json.tickets.map((x) => x.id);
  assert.deepStrictEqual(ids_, [вторая, ticketId], "новая — сверху, старая не всплыла");
});

// ---------- Файлы к комментариям (скриншот из буфера, документ) ----------
async function приложить(app, кто, ticketId, commentId, имя, тип, содержимое = "выдуманное содержимое") {
  const форма = new FormData();
  форма.append("file", new Blob([содержимое], { type: тип }), имя);
  const r = await fetch(`${app.url}/api/tickets/${ticketId}/attachments?comment_id=${commentId}`, {
    method: "POST", headers: { Cookie: кто.cookie }, body: форма,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

test("комментарий со скриншотом: текст может быть пустым, файл виден под комментарием", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);

  const пустой = await заявитель.post(`/api/tickets/${ticketId}/comments`, { text: "  " });
  assert.strictEqual(пустой.status, 400, "без файлов пустой комментарий по-прежнему нельзя");

  const к = await заявитель.post(`/api/tickets/${ticketId}/comments`, { text: "", with_files: true });
  assert.strictEqual(к.status, 201, к.text);
  const r = await приложить(app, заявитель, ticketId, к.json.id, "Снимок 01.12.2026 10-15-00.png", "image/png");
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  assert.strictEqual(r.json.comment_id, к.json.id);

  const карточка = await заявитель.get(`/api/tickets/${ticketId}`);
  const файлы = карточка.json.ticket.attachments;
  assert.strictEqual(файлы.length, 1);
  assert.strictEqual(файлы[0].comment_id, к.json.id);
  assert.strictEqual(файлы[0].mime_type, "image/png");
});

test("файл можно приложить только к своему комментарию своей заявки", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");
  const чужой = await админ.post(`/api/tickets/${ticketId}/comments`, { text: "Посмотрю после обеда" });

  assert.strictEqual((await приложить(app, заявитель, ticketId, чужой.json.id, "a.png", "image/png")).status, 403,
    "к чужому комментарию — нельзя");
  assert.strictEqual((await приложить(app, заявитель, ticketId, 999999, "a.png", "image/png")).status, 403);
  assert.strictEqual((await приложить(app, заявитель, ticketId, "abc", "a.png", "image/png")).status, 403);
});

test("файл внутренней заметки не виден заявителю ни в карточке, ни по прямой ссылке", async (t) => {
  const { app, заявитель, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");
  const заметка = await админ.post(`/api/tickets/${ticketId}/comments`, { text: "Скрин ошибки сервера", is_internal: true });
  const файл = await приложить(app, админ, ticketId, заметка.json.id, "ошибка.png", "image/png");
  assert.strictEqual(файл.status, 201, JSON.stringify(файл.json));

  const глазамиЗаявителя = await заявитель.get(`/api/tickets/${ticketId}`);
  assert.deepStrictEqual(глазамиЗаявителя.json.ticket.attachments, [], "в карточке заявителя файла заметки нет");
  const прямо = await fetch(`${app.url}/api/tickets/${ticketId}/attachments/${файл.json.id}`, { headers: { Cookie: заявитель.cookie } });
  assert.strictEqual(прямо.status, 404, "и по ссылке не скачать");

  const глазамиАдмина = await админ.get(`/api/tickets/${ticketId}`);
  assert.strictEqual(глазамиАдмина.json.ticket.attachments.length, 1);
  const скачано = await fetch(`${app.url}/api/tickets/${ticketId}/attachments/${файл.json.id}`, { headers: { Cookie: админ.cookie } });
  assert.strictEqual(скачано.status, 200);
});

test("отложенные: своя вкладка, с открытыми не смешиваются; переходы и история", async (t) => {
  const { db, app, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");
  const вкладка = async (статус) => (await админ.get(`/api/tickets?status=${статус}`)).json.tickets.map((x) => x.id);

  await админ.patch(`/api/tickets/${ticketId}`, { status: "progress" });
  const r = await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.status, "deferred", "карточка показывает «отложена»");
  assert.deepStrictEqual(await вкладка(""), [], "в «Открытых» отложенной нет");
  assert.deepStrictEqual(await вкладка("deferred"), [ticketId]);
  assert.deepStrictEqual(await вкладка("archive"), []);
  assert.strictEqual((await админ.get("/api/tickets?status=deferred")).json.tickets[0].status, "deferred");
  assert.strictEqual((await админ.get("/api/tickets?status=progress")).json.total, 0, "точный фильтр «в работе» отложенную не берёт");
  assert.strictEqual(db.prepare("SELECT status FROM tickets WHERE id = ?").get(ticketId).status, "progress",
    "в базе статус прежний, «отложена» — отдельная отметка");

  // Закрыли отложенную — в архиве, отметка снята.
  await админ.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  assert.deepStrictEqual(await вкладка("archive"), [ticketId]);
  assert.deepStrictEqual(await вкладка("deferred"), []);
  assert.strictEqual(db.prepare("SELECT deferred FROM tickets WHERE id = ?").get(ticketId).deferred, 0);

  // Отложили закрытую — снова открыта, в «Отложенных».
  await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.deepStrictEqual(await вкладка("deferred"), [ticketId]);
  // Вернули в работу — в «Открытых».
  await админ.patch(`/api/tickets/${ticketId}`, { status: "progress" });
  assert.deepStrictEqual(await вкладка(""), [ticketId]);
  assert.deepStrictEqual(await вкладка("deferred"), []);

  const история = (await админ.get(`/api/tickets/${ticketId}`)).json.ticket.history
    .map((h) => `${h.old_status || "-"}>${h.new_status}`);
  assert.deepStrictEqual(история.slice(-5), ["new>progress", "progress>deferred", "deferred>closed", "closed>deferred", "deferred>progress"]);

  // Повторное «отложить» уже отложенной — не новый переход.
  await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  const n = db.prepare("SELECT COUNT(*) n FROM status_history WHERE ticket_id = ?").get(ticketId).n;
  await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM status_history WHERE ticket_id = ?").get(ticketId).n, n);
});

test("отложили новую заявку без исполнителя — отложивший становится исполнителем", async (t) => {
  const { app, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");
  const r = await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.strictEqual(r.json.assigned_to_name, "Админ Тестовый");
});

test("автор не видит, что заявку отложили: для него она «в работе» среди открытых", async (t) => {
  const { db, app, заявитель, ticketId } = await stand(t);
  const админ = client(app.url);
  await админ.login("!ит");
  const событияСтатуса = () => db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind = 'ticket_status' AND ticket_id = ?").get(ticketId).n;

  // Новую отложили — автору ничего не уходит (ни письма, ни отметки), хотя в списке она у него «в работе».
  await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.strictEqual(событияСтатуса(), 0, "отложили — автору ничего");

  for (const адрес of ["/api/tickets?status=", "/api/tickets?status=&mine=1"]) {
    const r = (await заявитель.get(адрес)).json;
    assert.deepStrictEqual(r.tickets.map((x) => x.id), [ticketId], `${адрес}: отложенная — в открытых у автора`);
    assert.strictEqual(r.tickets[0].status, "progress");
  }
  assert.strictEqual((await заявитель.get("/api/tickets?status=deferred")).json.total, 0, "вкладки «Отложенные» у автора нет");
  assert.strictEqual((await заявитель.get("/api/tickets?status=progress")).json.total, 1);

  const карточка = (await заявитель.get(`/api/tickets/${ticketId}`)).json.ticket;
  assert.strictEqual(карточка.status, "progress");
  assert.ok(карточка.history.every((h) => h.new_status !== "deferred" && h.old_status !== "deferred"), JSON.stringify(карточка.history));
  assert.deepStrictEqual(карточка.history.map((h) => `${h.old_status}>${h.new_status}`), ["new>progress"]);

  // Отложена → в работе: для автора ничего не поменялось — ни письма, ни строки в истории.
  await админ.patch(`/api/tickets/${ticketId}`, { status: "progress" });
  assert.strictEqual(событияСтатуса(), 0);
  // А обычная смена статуса (в работе → новая) — письмо, как раньше; в нём «новая».
  await админ.patch(`/api/tickets/${ticketId}`, { status: "new" });
  assert.strictEqual(событияСтатуса(), 1);
  const payload = JSON.parse(db.prepare("SELECT payload FROM notification_events WHERE kind = 'ticket_status' AND ticket_id = ?").get(ticketId).payload);
  assert.strictEqual(payload["статус"], "новая");
  await админ.patch(`/api/tickets/${ticketId}`, { status: "progress" });
  assert.strictEqual(событияСтатуса(), 2);
  assert.strictEqual((await заявитель.get(`/api/tickets/${ticketId}`)).json.ticket.history.length, 3);

  // Исполнитель при этом видит всё как есть. Закрыли отложенную — письмо «заявка закрыта», как обычно.
  await админ.patch(`/api/tickets/${ticketId}`, { status: "deferred" });
  assert.strictEqual(событияСтатуса(), 2);
  assert.strictEqual((await админ.get(`/api/tickets/${ticketId}`)).json.ticket.status, "deferred");
  assert.strictEqual((await админ.get("/api/tickets?status=deferred")).json.total, 1);
  assert.strictEqual((await админ.get("/api/tickets?status=")).json.total, 0);
  await админ.patch(`/api/tickets/${ticketId}`, { status: "closed" });
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind = 'ticket_resolved' AND ticket_id = ?").get(ticketId).n, 1);
});

test("отложенные — только у ИТ: заявку ХОЗ отложить нельзя, у исполнителя ХОЗ вкладки нет", async (t) => {
  const { app, заявитель } = await stand(t);
  const хоз = (await заявитель.post("/api/tickets", { title: "Течёт кран", category: "ХОЗ", room: "105" })).json.id;
  const админ = client(app.url);
  await админ.login("!ит");
  const r = await админ.patch(`/api/tickets/${хоз}`, { status: "deferred" });
  assert.strictEqual(r.status, 400, r.text);
  assert.match(r.json.error, /только заявки отдела ИТ/);
  assert.strictEqual((await админ.patch(`/api/tickets/${хоз}`, { status: "progress" })).status, 200, "остальные статусы — как раньше");

  const хозяйственник = client(app.url);
  await хозяйственник.login("!хоз");
  assert.strictEqual((await хозяйственник.get("/api/tickets?status=deferred")).json.total, 0);
  assert.deepStrictEqual((await хозяйственник.get("/api/tickets?status=")).json.tickets.map((x) => x.id), [хоз]);
  assert.strictEqual((await хозяйственник.patch(`/api/tickets/${хоз}`, { status: "deferred" })).status, 400);
});
