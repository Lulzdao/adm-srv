'use strict';

const test = require("node:test");
const assert = require("node:assert");
const { freshDb } = require("./helpers/tempDb");
const { startApp, makeLocalUser, client } = require("./helpers/httpApp");
const { readZip, writeZip } = require("../services/zip");
const { readFirstSheet } = require("../services/xlsx");

// ============================================================================
//  Ассистент через HTTP: права, справочники, заявка на доступ, акты
//
//  Все ФИО, отделы, инвентарные номера ВЫДУМАНЫ.
// ============================================================================

async function стенд(t) {
  const { db, cleanup } = freshDb();
  const ids = {
    admin: await makeLocalUser(db, { login: "adm1", name: "Стендов Стенд Стендович", isAdmin: true }),
    it: await makeLocalUser(db, { login: "it1", name: "Пробников Пробник Пробникович", role: "it" }),
    user: await makeLocalUser(db, { login: "u1", name: "Макетов Макет Макетович" }),
    other: await makeLocalUser(db, { login: "u2", name: "Образцов Образец Образцович" }),
    it2: await makeLocalUser(db, { login: "it2", name: "Опытов Опыт Опытович", role: "it" }),
    hoz: await makeLocalUser(db, { login: "hoz1", name: "Хозяйкин Хоз Хозович", role: "hoz" }),
  };
  db.prepare("UPDATE users SET department = 'Отдел выдуманной статистики' WHERE id = ?").run(ids.user);
  const app = await startApp(db);
  const Adm = client(app.url); await Adm.login("adm1");
  const It = client(app.url); await It.login("it1");
  const U = client(app.url); await U.login("u1");
  const U2 = client(app.url); await U2.login("u2");
  const It2 = client(app.url); await It2.login("it2");
  const Hoz = client(app.url); await Hoz.login("hoz1");
  t.after(async () => { await app.close(); cleanup(); });
  return { db, app, ids, Adm, It, It2, Hoz, U, U2 };
}

async function download(app, C, path) {
  const res = await fetch(app.url + path, { headers: { Cookie: C.cookie } });
  return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), buf: Buffer.from(await res.arrayBuffer()) };
}

async function upload(app, C, path, name, content) {
  const form = new FormData();
  form.append("file", new Blob([content]), name);
  const res = await fetch(app.url + path, { method: "POST", headers: { Cookie: C.cookie }, body: form });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const docText = (buf, part = "word/document.xml") =>
  [...readZip(buf).get(part).toString("utf8").matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");

async function справочники(Adm) {
  for (const d of [
    { name: "Отдел выдуманной статистики", chief_name: "Первов П.П.", chief_name_dat: "Первову П.П." },
    { name: "Отдел информационных ресурсов и технологий", chief_name: "Айтишный А.А.", chief_name_dat: "Айтишному А.А." },
  ]) assert.strictEqual((await Adm.post("/api/assistant/settings/dict/depts", d)).status, 201);
  assert.strictEqual((await Adm.put("/api/assistant/settings/general", { itDept: "Отдел информационных ресурсов и технологий" })).status, 200);
  for (const p of [
    { role: "boss", name: "Главный Г.Г.", name_dat: "Главному Г.Г.", post: "Руководитель", post_dat: "Руководителю" },
    { role: "responsible", name: "Составитель С.С.", post: "Ведущий специалист-эксперт" },
  ]) assert.strictEqual((await Adm.post("/api/assistant/settings/dict/people", p)).status, 201);
}

// ---------------------------------------------------------------------------

test("настройки — только администраторам, на каждом маршруте; акты — администраторам и отделу ИТ; рассылки — всем вошедшим", async (t) => {
  const { app, Adm, It, Hoz, U } = await стенд(t);
  const гость = client(app.url);
  for (const [m, p, b] of [
    ["get", "/api/assistant/settings/general"], ["put", "/api/assistant/settings/general", {}],
    ["get", "/api/assistant/settings/dict/depts"], ["post", "/api/assistant/settings/dict/depts", {}],
    ["put", "/api/assistant/settings/dict/depts/1", {}], ["delete", "/api/assistant/settings/dict/depts/1"],
    ["get", "/api/assistant/settings/templates"], ["delete", "/api/assistant/settings/templates/access"],
    ["put", "/api/mailings/settings", {}], ["post", "/api/mailings/settings/mailboxes", {}],
    ["put", "/api/mailings/settings/mailboxes/1", {}], ["delete", "/api/mailings/settings/mailboxes/1"], ["post", "/api/mailings/settings/mailboxes/1/verify"],
  ]) {
    assert.strictEqual((await U[m](p, b)).status, 403, `${m} ${p} сотрудник`);
    assert.strictEqual((await It[m](p, b)).status, 403, `${m} ${p} исполнитель ИТ`);
    assert.strictEqual((await гость[m](p, b)).status, 401, `${m} ${p} без входа`);
  }
  assert.strictEqual((await Adm.get("/api/assistant/settings/general")).status, 200);
  for (const p of ["/api/assistant/refs", "/api/assistant/acts", "/api/mailings"]) {
    assert.strictEqual((await It.get(p)).status, 200, p);
    assert.strictEqual((await гость.get(p)).status, 401, p);
  }
  for (const p of ["/api/assistant/refs", "/api/mailings"]) {
    assert.strictEqual((await U.get(p)).status, 200, p);
    assert.strictEqual((await Hoz.get(p)).status, 200, p);
  }
  assert.strictEqual((await Adm.get("/api/assistant/acts")).status, 200);
  for (const [m, p, b] of [["get", "/api/assistant/acts"], ["post", "/api/assistant/acts/repair", {}], ["post", "/api/assistant/acts/writeoff", {}],
    ["get", "/api/assistant/acts/1"], ["get", "/api/assistant/acts/zip?ids=1"], ["delete", "/api/assistant/acts/1"]]) {
    assert.strictEqual((await U[m](p, b)).status, 403, `${m} ${p}: акты обычному сотруднику закрыты`);
    assert.strictEqual((await Hoz[m](p, b)).status, 403, `${m} ${p}: акты исполнителю ХОЗ закрыты`);
  }
});

test("убранных разделов больше нет: системы, передача, журнал, базы из 1С", async (t) => {
  const { app, db, Adm, U } = await стенд(t);
  for (const p of ["/api/assistant/links", "/api/assistant/transfers", "/api/assistant/journal", "/api/assistant/stock", "/api/assistant/equipment?q=a", "/api/assistant/parts?q=a"]) {
    assert.strictEqual((await U.get(p)).status, 404, p);
  }
  assert.strictEqual((await Adm.get("/api/assistant/settings/dict/links")).status, 404);
  const imp = await fetch(app.url + "/api/assistant/settings/imports/equipment", { method: "POST", headers: { Cookie: Adm.cookie } });
  assert.strictEqual(imp.status, 404);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'asst_%'").all().map((r) => r.name);
  for (const gone of ["asst_links", "asst_transfers", "asst_journal", "asst_equipment", "asst_parts"]) assert.ok(!tables.includes(gone), gone);
  const kinds = (await Adm.get("/api/assistant/settings/templates")).json.templates.map((x) => x.kind);
  assert.ok(!kinds.includes("transfer"));
});

test("справочник отделов: правка, повтор имени — 400, переименование отдела ИТ тянет за собой настройку", async (t) => {
  const { Adm } = await стенд(t);
  await справочники(Adm);
  const list = (await Adm.get("/api/assistant/settings/dict/depts")).json.items;
  const it = list.find((d) => d.name.startsWith("Отдел информационных"));
  assert.strictEqual((await Adm.post("/api/assistant/settings/dict/depts", { name: it.name })).status, 400);
  assert.strictEqual((await Adm.put(`/api/assistant/settings/dict/depts/${it.id}`, { name: "Отдел ИТ выдуманный" })).status, 200);
  assert.strictEqual((await Adm.get("/api/assistant/settings/general")).json.itDept, "Отдел ИТ выдуманный");
  assert.strictEqual((await Adm.get("/api/assistant/settings/general")).json.itChiefDatMissing, false);
  assert.strictEqual((await Adm.put(`/api/assistant/settings/dict/depts/${it.id}`, { chief_name_dat: "" })).status, 200);
  assert.strictEqual((await Adm.get("/api/assistant/settings/general")).json.itChiefDatMissing, true, "админ увидит предупреждение");
  assert.strictEqual((await Adm.put("/api/assistant/settings/general", { itDept: "Нет такого" })).status, 400);
  for (const role of ["it_chief", "chair", "member"]) {
    assert.strictEqual((await Adm.post("/api/assistant/settings/dict/people", { role, name: "X" })).status, 400, `роли ${role} больше нет`);
  }
  assert.strictEqual((await Adm.get("/api/assistant/settings/dict/nope")).status, 404);
});

test("заявка на доступ: заявка в ИТ с анкетой; записка — на имя начальника отдела ИТ, подпись начальника отдела сотрудника", async (t) => {
  const { app, db, ids, Adm, It, U, U2 } = await стенд(t);
  await справочники(Adm);
  const r = await U.post("/api/assistant/access", {
    type: "register", last_name: "Новиков", first_name: "Новик", middle_name: "Новикович",
    post: "Ведущий экономист", department: "Отдел выдуманной статистики", room: "305", phone_int: "12-34",
    programs: ["АРМ ГС", "ВЕБСБОР"], csod_forms: "1-Т, П-1",
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  assert.match(r.json.ticket.display_id, /^ИТ-\d{4}$/);
  const tid = r.json.ticket.id;

  const t1 = (await U.get(`/api/tickets/${tid}`)).json.ticket;
  assert.strictEqual(t1.title, "Регистрация: Новиков Н.Н.");
  assert.strictEqual(t1.category, "ИТ");
  assert.strictEqual(t1.form.kind, "access");
  assert.ok((await It.get("/api/tickets")).json.tickets.some((x) => x.id === tid));
  assert.ok(db.prepare("SELECT 1 FROM notification_deliveries WHERE user_id = ? AND channel = 'inapp'").get(ids.it));

  const doc = await download(app, U, `/api/assistant/access/${tid}/doc`);
  assert.strictEqual(doc.status, 200);
  const text = docText(doc.buf);
  for (const s of [
    "Начальнику отдела информационных ресурсов и технологий", "Айтишному А.А.",
    "Заявка на регистрацию нового сотрудника", "Новиков Новик Новикович", "Ведущий экономист",
    "АРМ ГС, ВЕБСБОР, формы ЦСОД: 1-Т, П-1", "внутренний — 12-34",
    "Начальник отдела выдуманной статистики", "Первов П.П.",
  ]) assert.ok(text.includes(s), `в записке есть «${s}»`);
  assert.ok(!text.includes("Главному Г.Г."), "записка не руководителю, а начальнику ИТ");
  assert.strictEqual((await U2.get(`/api/assistant/access/${tid}/doc`)).status, 403);
});

test("заявка на доступ: проверки полей, программ и отдела", async (t) => {
  const { Adm, U } = await стенд(t);
  await справочники(Adm);
  assert.strictEqual((await U.get("/api/assistant/refs")).json.myDepartment, "Отдел выдуманной статистики", "свой отдел из домена выбран в списке");
  const base = { type: "register", last_name: "Тестов", first_name: "Тест", department: "Отдел выдуманной статистики", post: "Экономист", programs: ["АРМ ГС"] };
  assert.strictEqual((await U.post("/api/assistant/access", { ...base, type: "hack" })).status, 400);
  assert.strictEqual((await U.post("/api/assistant/access", { ...base, last_name: "" })).status, 400);
  assert.strictEqual((await U.post("/api/assistant/access", { ...base, programs: [] })).status, 400);
  assert.strictEqual((await U.post("/api/assistant/access", { ...base, programs: ["Чужая программа"] })).status, 400);
  const bad = await U.post("/api/assistant/access", { ...base, department: "Отдел, которого нет в справочнике" });
  assert.strictEqual(bad.status, 400);
  assert.match(bad.json.error, /из списка/);
  const r = await U.post("/api/assistant/access", { type: "block", last_name: "Тестов", first_name: "Тест", department: "Отдел выдуманной статистики" });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await U.get(`/api/tickets/${r.json.ticket.id}`)).json.ticket.priority, "high");
});

test("шаблоны: загрузка своего, проверка при загрузке, откат к встроенному", async (t) => {
  const { app, Adm, U } = await стенд(t);
  await справочники(Adm);
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const mine = writeZip([["word/document.xml", `<w:document ${W}><w:body><w:p><w:r><w:t>СВОЙ БЛАНК {FIO}</w:t></w:r></w:p></w:body></w:document>`]]);
  const bad = writeZip([["word/document.xml", `<w:document ${W}><w:body><w:p><w:r><w:t>{#tec}</w:t></w:r></w:p></w:body></w:document>`]]);
  assert.strictEqual((await upload(app, Adm, "/api/assistant/settings/templates/access", "bad.docx", bad)).status, 400);
  const ok = await upload(app, Adm, "/api/assistant/settings/templates/access", "мой.docx", mine);
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(ok.json.tags, ["FIO"]);
  const tid = (await U.post("/api/assistant/access", { type: "block", last_name: "Тестов", first_name: "Тест", department: "Отдел выдуманной статистики" })).json.ticket.id;
  assert.strictEqual(docText((await download(app, U, `/api/assistant/access/${tid}/doc`)).buf), "СВОЙ БЛАНК Тестов Тест");
  assert.strictEqual((await Adm.delete("/api/assistant/settings/templates/access")).status, 200);
  assert.match(docText((await download(app, U, `/api/assistant/access/${tid}/doc`)).buf), /Служебная записка/);
});

test("акты на ремонт вручную: техника, неисправности, работы, запчасти; служебная записка по желанию; номер — от руки", async (t) => {
  const { app, db, Adm, It, It2 } = await стенд(t);
  await справочники(Adm);
  const body = {
    date: "2026-09-12", with_memo: true,
    equipment: [{ name: "Принтер пробный", inv: "И-0001", location: "каб. 305" }],
    defects: "Износ узла закрепления\nПолосы на отпечатках",
    works: "Замена термоузла\nЗамена ролика",
    parts: [{ name: "Термоузел пробный", nomenclature: "00-02", count: 1 }, { work: "Замена ролика", name: "Ролик пробный", nomenclature: "00-03", count: 2 }],
    remains: "термоузел, непригодный",
  };
  assert.strictEqual((await It.post("/api/assistant/acts/repair", { ...body, equipment: [] })).status, 400);
  assert.strictEqual((await It.post("/api/assistant/acts/repair", { ...body, works: "" })).status, 400);
  assert.strictEqual((await It.post("/api/assistant/acts/repair", { ...body, parts: [{ count: 1 }] })).status, 400);

  const act = await It.post("/api/assistant/acts/repair", body);
  assert.strictEqual(act.status, 201, JSON.stringify(act.json));
  const zip = await download(app, It2, `/api/assistant/acts/${act.json.id}/download`);
  assert.match(decodeURIComponent(zip.disposition), /Акты на ремонт от 12\.09\.2026 — Принтер пробный, инв\. № И-0001\.zip/);
  const files = readZip(zip.buf);
  assert.strictEqual(files.size, 3, "неисправности, ремонт, записка на запчасти");
  const repair = docText([...files.entries()].find(([n]) => n.includes("Акт о ремонте"))[1]);
  for (const s of ["работ № ________", "12.09.2026", "Принтер пробный", "И-0001", "Замена термоузла", "Термоузел пробный", "Замена ролика", "Ролик пробный", "00-03",
    "термоузел, непригодный", "Составитель С.С.", "Начальник отдела информационных ресурсов и технологий", "Айтишный А.А.", "УТВЕРЖДАЮ", "Главный Г.Г."]) {
    assert.ok(repair.includes(s), `в акте есть «${s}»`);
  }
  const defect = docText((await download(app, It, `/api/assistant/acts/${act.json.id}/download?doc=defect`)).buf);
  assert.ok(defect.includes("Износ узла закрепления") && defect.includes("Полосы на отпечатках"));

  // Без запчастей записки нет, а в акте о ремонте — строки работ.
  const plain = await It.post("/api/assistant/acts/repair", { ...body, parts: [] });
  const docs = (await It.get(`/api/assistant/acts/${plain.json.id}`)).json.act.docs.map((d) => d.kind);
  assert.deepStrictEqual(docs, ["defect", "repair"]);
  assert.match(docText((await download(app, It, `/api/assistant/acts/${plain.json.id}/download?doc=repair`)).buf), /Замена ролика/);
  // Акт, составленный, когда Центр ещё ставил номера, скачивается со своим номером.
  db.prepare("UPDATE asst_acts SET num = 5, data = json_set(data, '$.actNumber', '5') WHERE id = ?").run(plain.json.id);
  const numberedOld = await download(app, It, `/api/assistant/acts/${plain.json.id}/download?doc=repair`);
  assert.match(docText(numberedOld.buf), /работ № 5от/);
  assert.match(decodeURIComponent(numberedOld.disposition), /5\. Акт о ремонте от 12\.09\.2026\.docx/);

  assert.strictEqual((await It2.delete(`/api/assistant/acts/${act.json.id}`)).status, 403);
  assert.strictEqual((await It.delete(`/api/assistant/acts/${act.json.id}`)).status, 200);
});

test("ведомость по картриджам вручную: Word и Excel, итог по количеству", async (t) => {
  const { app, Adm, It } = await стенд(t);
  await справочники(Adm);
  const r = await It.post("/api/assistant/acts/cartridges", { month: "2026-09", rows: [
    { name: "Картридж выдуманный", nomenclature: "00-01", count: 2, location: "каб. 1" },
    { name: "Картридж пробный", count: 1 },
  ] });
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  assert.strictEqual((await It.post("/api/assistant/acts/cartridges", { month: "2026-13", rows: [{ name: "x" }] })).status, 400);
  assert.strictEqual((await It.post("/api/assistant/acts/cartridges", { month: "2026-09", rows: [] })).status, 400);
  const files = readZip((await download(app, It, `/api/assistant/acts/${r.json.id}/download`)).buf);
  const [docx] = [...files.entries()].filter(([n]) => n.endsWith(".docx")).map(([, b]) => b);
  const text = docText(docx);
  assert.ok(text.includes("сентябрь") && text.includes("Итого: 3 шт.") && text.includes("Картридж пробный"), text);
  assert.deepStrictEqual([...files.keys()].sort(), ["Ведомость картриджей за сентябрь 2026.xlsx", "Ведомость на списание картриджей за сентябрь 2026.docx"]);
  const [xlsx] = [...files.entries()].filter(([n]) => n.endsWith(".xlsx")).map(([, b]) => b);
  assert.ok(readFirstSheet(xlsx).some((row) => row.includes("Картридж выдуманный") && row.includes("00-01")));
});

test("акт на списание: по бланку отдела ИТ — без номера и даты, недостатки с номерами, две подписи в порядке списка", async (t) => {
  const { app, db, Adm, It } = await стенд(t);
  await справочники(Adm);
  // Второй админ ИТ — выше «Составителя» по порядку: в акте его подпись первой.
  const zam = (await Adm.post("/api/assistant/settings/dict/people", { role: "responsible", name: "Заместов З.З.", post: "Зам. начальника отдела", sort: 1 })).json.id;
  const sost = db.prepare("SELECT id FROM asst_people WHERE name = 'Составитель С.С.'").get().id;
  assert.strictEqual((await Adm.put(`/api/assistant/settings/dict/people/${sost}`, { sort: 2 })).status, 200);
  const refs = (await It.get("/api/assistant/refs")).json;
  assert.deepStrictEqual(refs.responsibles.map((p) => p.name), ["Заместов З.З.", "Составитель С.С."]);

  const body = { name: "МФУ пробное", inv: "И-0002", commissioned: "02.02.2011", reason: "1. Износ механизма подачи бумаги\nНе включается", responsible_id: sost, second_id: zam };
  const w = await It.post("/api/assistant/acts/writeoff", body);
  assert.strictEqual(w.status, 201, JSON.stringify(w.json));
  assert.strictEqual((await It.post("/api/assistant/acts/writeoff", { name: "Без инвентарного" })).status, 400);
  assert.strictEqual((await It.post("/api/assistant/acts/writeoff", { ...body, second_id: "u999" })).status, 400, "чужой подписант");

  const dl = await download(app, It, `/api/assistant/acts/${w.json.id}/download`);
  assert.match(decodeURIComponent(dl.disposition), /Акт на списание — МФУ пробное, инв\. № И-0002\.docx/);
  const text = docText(dl.buf);
  for (const s of ["_______ № __________", "Липецкстат", "АКТ", "технического состояния",
    "В результате осмотра и тестирования МФУ пробное инвентарный № И-0002, в эксплуатацию введён в 02.02.2011 г., выявлены недостатки:",
    "1. Износ механизма подачи бумаги", "2. Не включается", "Рекомендуется списание"]) assert.ok(text.includes(s), s);
  assert.ok(text.indexOf("Зам. начальника отдела") < text.indexOf("Заместов З.З.") && text.indexOf("Заместов З.З.") < text.indexOf("Ведущий специалист-эксперт")
    && text.indexOf("Ведущий специалист-эксперт") < text.indexOf("Составитель С.С."), "подписи — в порядке списка, а не выбора");
  for (const s of ["УТВЕРЖДАЮ", "1. 1.", String(new Date().getFullYear())]) assert.ok(!text.includes(s), `нет «${s}»`);

  // Без даты ввода в эксплуатацию — без этой части фразы; без второй подписи — одна.
  const w2 = await It.post("/api/assistant/acts/writeoff", { name: "МФУ пробное", inv: "И-0002", reason: "Сломано", responsible_id: zam });
  const text2 = docText((await download(app, It, `/api/assistant/acts/${w2.json.id}/download`)).buf);
  assert.ok(text2.includes("инвентарный № И-0002, выявлены недостатки:") && !text2.includes("введён"), text2);
  assert.ok(text2.includes("Заместов З.З.") && !text2.includes("Составитель С.С."));

  // Реестр — от новых к старым; два акта на одну технику в архиве не затирают друг друга.
  const list = (await It.get("/api/assistant/acts")).json.acts;
  assert.deepStrictEqual(list.map((a) => a.id), [w2.json.id, w.json.id]);
  const both = readZip((await download(app, It, `/api/assistant/acts/zip?ids=${w.json.id},${w2.json.id}`)).buf);
  assert.strictEqual(both.size, 2);

  // Акт, составленный до нового бланка: недостатки одним текстом, подписывал составитель.
  const old = db.prepare("INSERT INTO asst_acts (year, num, type, date, title, data, created_by) VALUES (2026, 7, 'writeoff', '2026-09-15', 'Старый', ?, ?)")
    .run(JSON.stringify({ orgName: "Липецкстат", tecName: "Сканер старый", tecInventory: "И-0003", tecDate: "", tecDefect: "Сломан", responsiblePost: "Ведущий", responsibleName: "Прежний П.П." }),
      db.prepare("SELECT id FROM users WHERE ad_login = 'it1'").get().id);
  const oldText = docText((await download(app, It, `/api/assistant/acts/${old.lastInsertRowid}/download`)).buf);
  assert.ok(oldText.includes("1. Сломан") && oldText.includes("Прежний П.П."), oldText);
});

test("админы ИТ: пока справочник пуст — из пользователей Центра, «Составил» — я; перенос в справочник", async (t) => {
  const { db, ids, Adm, It } = await стенд(t);
  // Админы ИТ — администраторы и исполнители ИТ из домена; локальные учётки не люди.
  db.prepare(`UPDATE users SET auth_type = 'ad' WHERE id IN (${[ids.admin, ids.it, ids.it2, ids.hoz, ids.user].join(",")})`).run();
  const refs = (await It.get("/api/assistant/refs")).json;
  assert.deepStrictEqual(refs.responsibles.map((p) => p.name), ["Опытов О.О.", "Пробников П.П.", "Стендов С.С."]);
  assert.strictEqual(refs.myResponsibleId, `u${ids.it}`);

  const w = await It.post("/api/assistant/acts/writeoff", { name: "Монитор пробный", inv: "И-0005", reason: "Не включается", responsible_id: `u${ids.it}`, second_id: `u${ids.admin}` });
  assert.strictEqual(w.status, 201, JSON.stringify(w.json));
  const general = (await Adm.get("/api/assistant/settings/general")).json;
  assert.deepStrictEqual(general.itAdmins, ["Опытов О.О.", "Пробников П.П.", "Стендов С.С."]);

  await Adm.post("/api/assistant/settings/dict/people", { role: "responsible", name: "Пробников П.П.", post: "Ведущий специалист-эксперт" });
  const imp = await Adm.post("/api/assistant/settings/people/it-admins");
  assert.strictEqual(imp.status, 200);
  assert.deepStrictEqual(imp.json.added, ["Опытов О.О.", "Стендов С.С."], "кто уже есть — не повторяется");
  assert.deepStrictEqual((await Adm.post("/api/assistant/settings/people/it-admins")).json.added, []);
  assert.strictEqual((await It.post("/api/assistant/settings/people/it-admins")).status, 403);

  const after = (await It.get("/api/assistant/refs")).json;
  assert.ok(after.responsibles.every((p) => typeof p.id === "number"), "теперь — из справочника");
  assert.strictEqual(after.myResponsibleId, after.responsibles.find((p) => p.name === "Пробников П.П.").id);
});
