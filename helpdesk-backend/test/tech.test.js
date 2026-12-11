'use strict';

const test = require("node:test");
const assert = require("node:assert");
const { freshDb } = require("./helpers/tempDb");
const { startApp, makeLocalUser, client } = require("./helpers/httpApp");
const { readZip } = require("../services/zip");
const { readFirstSheet } = require("../services/xlsx");

// ============================================================================
//  Ассистент → Учёт техники: права, одновременная правка, свои столбцы,
//  удаление и возврат, история, выгрузка в Excel.
//
//  Все имена хостов, инвентарные номера и ФИО ВЫДУМАНЫ.
// ============================================================================

async function стенд(t) {
  const { db, cleanup } = freshDb();
  await makeLocalUser(db, { login: "adm1", name: "Стендов Стенд Стендович", isAdmin: true });
  await makeLocalUser(db, { login: "it1", name: "Пробников Пробник Пробникович", role: "it" });
  await makeLocalUser(db, { login: "it2", name: "Опытов Опыт Опытович", role: "it" });
  await makeLocalUser(db, { login: "hoz1", name: "Хозяйкин Хоз Хозович", role: "hoz" });
  await makeLocalUser(db, { login: "u1", name: "Макетов Макет Макетович" });
  const app = await startApp(db);
  const C = {};
  for (const [k, login] of Object.entries({ Adm: "adm1", It: "it1", It2: "it2", Hoz: "hoz1", U: "u1" })) {
    C[k] = client(app.url);
    await C[k].login(login);
  }
  t.after(async () => { await app.close(); cleanup(); });
  return { db, app, ...C };
}

const API = "/api/assistant/tech";

test("учёт техники — только администраторам и исполнителям ИТ", async (t) => {
  const { It, Adm, Hoz, U } = await стенд(t);
  assert.strictEqual((await It.get(API)).status, 200);
  assert.strictEqual((await Adm.get(API)).status, 200);
  for (const C of [Hoz, U]) {
    assert.strictEqual((await C.get(API)).status, 403);
    assert.strictEqual((await C.post(API, {})).status, 403);
    assert.strictEqual((await C.get(API + "/export")).status, 403);
  }
});

test("строка: добавить, править по ячейкам, rev растёт, неизменная таблица не приходит заново", async (t) => {
  const { It, It2 } = await стенд(t);
  const first = (await It.get(API)).json;
  assert.deepStrictEqual(first.rows, []);
  assert.deepStrictEqual(first.fields.map((f) => f.key), ["host", "os", "inv", "room_from", "room_to", "note"]);
  assert.deepStrictEqual(first.fields.filter((f) => f.group).map((f) => f.group), ["Кабинет", "Кабинет"]);

  const made = await It.post(API, { values: { host: "PC-999-TEST", inv: "ИНВ-0001" } });
  assert.strictEqual(made.status, 201);
  const id = made.json.row.id;
  assert.ok(made.json.row.created_at, "дата добавления");
  assert.strictEqual(made.json.row.created_by_name, "Пробников Пробник Пробникович");
  assert.ok(made.json.rev > first.rev);

  const r = await It2.patch(`${API}/${id}`, { field: "room_from", value: " 101 ", prev: null });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.row.room_from, "101", "пробелы по краям срезаются");
  assert.strictEqual(r.json.row.updated_by_name, "Опытов Опыт Опытович");
  await It2.patch(`${API}/${id}`, { field: "room_to", value: "202", prev: "" });

  const now = (await It.get(API)).json;
  assert.strictEqual(now.rows[0].room_to, "202");
  assert.deepStrictEqual((await It.get(`${API}?rev=${now.rev}`)).json, { rev: now.rev, unchanged: true });

  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "created_by", value: "1", prev: null })).status, 400, "служебное поле не правится");
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "host", value: "x" })).status, 400, "без prev — нельзя");
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "host", value: "x".repeat(101), prev: "PC-999-TEST" })).status, 400);
});

test("одновременная правка: чужое значение не затирается молча — 409 с тем, что в ячейке сейчас", async (t) => {
  const { It, It2 } = await стенд(t);
  const id = (await It.post(API, { values: { note: "было" } })).json.row.id;
  // Оба открыли ячейку со значением «было». Первый сохранил:
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "note", value: "первый", prev: "было" })).status, 200);
  // Второй сохраняет поверх того, что видел:
  const late = await It2.patch(`${API}/${id}`, { field: "note", value: "второй", prev: "было" });
  assert.strictEqual(late.status, 409);
  assert.strictEqual(late.json.current, "первый");
  assert.strictEqual(late.json.by, "Пробников Пробник Пробникович");
  // Решил заменить — шлёт уже с тем, что увидел:
  assert.strictEqual((await It2.patch(`${API}/${id}`, { field: "note", value: "второй", prev: "первый" })).status, 200);
  // Разные ячейки одной строки друг другу не мешают.
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "host", value: "PC-1", prev: null })).status, 200);
  assert.strictEqual((await It2.patch(`${API}/${id}`, { field: "os", value: "Windows 10", prev: null })).status, 200);
  const row = (await It.get(API)).json.rows[0];
  assert.deepStrictEqual([row.note, row.host, row.os], ["второй", "PC-1", "Windows 10"]);
});

test("свои столбцы: добавить, править значения, переименовать, удалить; дубли и лимиты", async (t) => {
  const { It, It2 } = await стенд(t);
  const col = await It.post(`${API}/columns`, { title: "Серийный номер" });
  assert.strictEqual(col.status, 201, col.text);
  const cid = col.json.column.id;
  assert.strictEqual((await It2.post(`${API}/columns`, { title: "серийный номер" })).status, 400, "такой уже есть");
  assert.strictEqual((await It2.post(`${API}/columns`, { title: "Примечание" })).status, 400, "совпадает со встроенным");
  assert.strictEqual((await It2.post(`${API}/columns`, { title: "  " })).status, 400);

  const id = (await It.post(API, { values: { [`c${cid}`]: "SN-123" } })).json.row.id;
  let row = (await It2.get(API)).json.rows[0];
  assert.strictEqual(row.extra[cid], "SN-123");
  assert.strictEqual((await It2.patch(`${API}/${id}`, { field: `c${cid}`, value: "SN-456", prev: "SN-123" })).status, 200);
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: `c${cid}`, value: "SN-789", prev: "SN-123" })).status, 409);

  assert.strictEqual((await It2.patch(`${API}/columns/${cid}`, { title: "Серийник" })).status, 200);
  assert.deepStrictEqual((await It.get(API)).json.columns, [{ id: cid, title: "Серийник" }]);

  assert.strictEqual((await It.delete(`${API}/columns/${cid}`)).status, 200);
  assert.deepStrictEqual((await It.get(API)).json.columns, []);
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: `c${cid}`, value: "x", prev: "SN-456" })).status, 400, "в удалённый столбец не пишут");

  for (let i = 0; i < 20; i++) assert.strictEqual((await It.post(`${API}/columns`, { title: `Столбец ${i}` })).status, 201);
  assert.strictEqual((await It.post(`${API}/columns`, { title: "Лишний" })).status, 400);
});

test("удаление — пометка: строку видно как удалённую и можно вернуть; история правок", async (t) => {
  const { It, It2 } = await стенд(t);
  const id = (await It.post(API, { values: { host: "PC-DEL" } })).json.row.id;
  await It.patch(`${API}/${id}`, { field: "room_to", value: "305", prev: null });
  const del = await It2.delete(`${API}/${id}`);
  assert.strictEqual(del.status, 200);
  assert.ok(del.json.row.deleted_at);
  assert.strictEqual(del.json.row.deleted_by_name, "Опытов Опыт Опытович");
  assert.strictEqual((await It.patch(`${API}/${id}`, { field: "host", value: "x", prev: "PC-DEL" })).status, 409, "удалённую не правят");

  const back = await It.post(`${API}/${id}/restore`);
  assert.strictEqual(back.status, 200);
  assert.strictEqual(back.json.row.deleted_at, null);
  assert.strictEqual(back.json.row.room_to, "305", "данные на месте");

  const h = (await It.get(`${API}/${id}/history`)).json.history;
  assert.deepStrictEqual(h.map((x) => x.action), ["create", "edit", "delete", "restore"]);
  assert.strictEqual(h[1].field_title, "Кабинет: куда");
  assert.deepStrictEqual([h[1].old_value, h[1].new_value, h[1].user_name], [null, "305", "Пробников Пробник Пробникович"]);
  assert.strictEqual(h[2].user_name, "Опытов Опыт Опытович");
  assert.strictEqual((await It.get(`${API}/99999/history`)).status, 404);
});

test("выгрузка в Excel: шапка «Кабинет» над «откуда / куда», свои столбцы, без удалённых строк", async (t) => {
  const { app, It } = await стенд(t);
  const cid = (await It.post(`${API}/columns`, { title: "Серийный номер" })).json.column.id;
  await It.post(API, { values: { host: "PC-1", os: "Windows 10", inv: "ИНВ-1", room_from: "101", room_to: "202", note: "передан", [`c${cid}`]: "SN-1" } });
  const gone = (await It.post(API, { values: { host: "PC-GONE" } })).json.row.id;
  await It.delete(`${API}/${gone}`);

  const res = await fetch(app.url + API + "/export", { headers: { Cookie: It.cookie } });
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get("content-type"), /spreadsheetml/);
  assert.match(decodeURIComponent(res.headers.get("content-disposition")), /Учёт техники \d{4}-\d\d-\d\d\.xlsx/);
  const buf = Buffer.from(await res.arrayBuffer());
  const rows = readFirstSheet(buf).filter((r) => r.some((v) => v !== ""));
  const head1 = rows.findIndex((r) => r[0] === "№");
  assert.ok(head1 > 0, JSON.stringify(rows));
  assert.deepStrictEqual(rows[head1].slice(0, 9), ["№", "Добавлено", "Имя хоста", "Версия системы", "Инвентарный номер", "Кабинет", "", "Примечание", "Серийный номер"]);
  assert.deepStrictEqual(rows[head1 + 1].slice(5, 7), ["откуда", "куда"]);
  const data = rows.slice(head1 + 2);
  assert.strictEqual(data.length, 1, "удалённой строки в выгрузке нет");
  assert.deepStrictEqual(data[0].slice(2, 10), ["PC-1", "Windows 10", "ИНВ-1", "101", "202", "передан", "SN-1", "Пробников Пробник Пробникович"]);
  assert.match(data[0][1], /^\d\d\.\d\d\.\d{4}$/);

  const sheet = readZip(buf).get("xl/worksheets/sheet1.xml").toString("utf8");
  assert.match(sheet, /<mergeCell ref="F\d+:G\d+"\/>/, "«Кабинет» объединён над двумя столбцами");
  assert.match(sheet, /<mergeCell ref="A\d+:A\d+"\/>/, "одиночный заголовок — на два этажа");
});
