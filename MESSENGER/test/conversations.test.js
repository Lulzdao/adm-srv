'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, request, login, makeUser, connect, ADMIN } = require('./helpers/server');

// ============================================================================
//  Список «Чаты» (GET /api/conversations)
//
//  В клиенте переключатель «Чаты / Сотрудники»: «Чаты» — только те, с кем человек переписывался, и
//  его группы, у каждой последнее сообщение. Чужие переписки и группы, где его нет, — не видны;
//  удалённое сообщение последним не считается. Имена и тексты выдуманы.
// ============================================================================

let srv, admin, анна, борис, вера, глеб;
before(async () => {
  srv = await startServer();
  admin = await login(srv.url, ADMIN.username, ADMIN.password);
  анна = await makeUser(srv.url, admin.token, 'анна-чаты');
  борис = await makeUser(srv.url, admin.token, 'борис-чаты');
  вера = await makeUser(srv.url, admin.token, 'вера-чаты');
  глеб = await makeUser(srv.url, admin.token, 'глеб-чаты');
});
after(() => srv && srv.stop());

const чаты = async (кто) => {
  const r = await request(srv.url, 'GET', '/api/conversations', { token: кто.token });
  assert.equal(r.status, 200, r.text);
  return r.json;
};
async function отправить(ws, msg, кому) {
  ws.send(msg);
  return кому.next((m) => m.type === 'message' && m.text === msg.text);
}

test('личные переписки: последнее сообщение с каждым, чужих нет, удалённое не в счёт', async () => {
  const wsА = await connect(srv.url, анна.token);
  const wsБ = await connect(srv.url, борис.token);
  const wsВ = await connect(srv.url, вера.token);
  try {
    await отправить(wsА, { type: 'send', to: борис.id, text: 'Привет, Борис' }, wsБ);
    await отправить(wsБ, { type: 'send', to: анна.id, text: 'Привет!\nКак дела?' }, wsА);
    await отправить(wsА, { type: 'send', to: вера.id, text: 'Вера, отчёт готов' }, wsВ);
    const лишнее = await отправить(wsА, { type: 'send', to: вера.id, text: 'передумала' }, wsВ);
    wsА.send({ type: 'delete', id: лишнее.id });
    await wsВ.next((m) => m.type === 'message_deleted' && m.id === лишнее.id);
    await отправить(wsБ, { type: 'send', to: вера.id, text: 'это между Борисом и Верой' }, wsВ);

    const { dms } = await чаты(анна);
    const по = Object.fromEntries(dms.map((d) => [d.user_id, d.last]));
    assert.deepEqual(Object.keys(по).map(Number).sort((a, b) => a - b), [борис.id, вера.id].sort((a, b) => a - b));
    assert.equal(по[борис.id].text, 'Привет! Как дела?', 'переносы строк — пробелом');
    assert.equal(по[борис.id].from_id, борис.id);
    assert.equal(по[вера.id].text, 'Вера, отчёт готов', 'удалённое последним не считается');
    assert.equal(по[вера.id].from_id, анна.id);
    assert.ok(по[вера.id].created_at > 0);

    assert.deepEqual((await чаты(глеб)).dms, [], 'у того, кто ни с кем не переписывался, — пусто');
  } finally { wsА.close(); wsБ.close(); wsВ.close(); }
});

test('группы: свои — с последним сообщением (или без него), чужих нет; длинный текст обрезан', async () => {
  const r = await request(srv.url, 'POST', '/api/groups', { token: анна.token, body: { name: 'Отчёт за квартал', memberIds: [борис.id] } });
  assert.equal(r.status, 200, r.text);
  const группа = r.json;
  const пустая = (await request(srv.url, 'POST', '/api/groups', { token: анна.token, body: { name: 'Пока молчим', memberIds: [] } })).json;
  const wsА = await connect(srv.url, анна.token);
  const wsБ = await connect(srv.url, борис.token);
  try {
    const длинный = 'я'.repeat(500);
    await отправить(wsБ, { type: 'send', room: `group:${группа.id}`, text: длинный }, wsА);

    const { groups } = await чаты(анна);
    const г = groups.find((g) => g.id === группа.id);
    assert.equal(г.name, 'Отчёт за квартал');
    assert.equal(г.last.from_id, борис.id);
    assert.equal(г.last_from_user, 'борис-чаты');
    assert.equal(г.last.text.length, 200);
    const п = groups.find((g) => g.id === пустая.id);
    assert.equal(п.last, null, 'группа без сообщений — тоже в списке');

    assert.equal((await чаты(вера)).groups.find((g) => g.id === группа.id), undefined, 'чужая группа не видна');
  } finally { wsА.close(); wsБ.close(); }
});

test('без входа — 401', async () => {
  const r = await request(srv.url, 'GET', '/api/conversations');
  assert.equal(r.status, 401);
});

test('настройки чата: выключить уведомления, закрепить — видно в списке и в других окнах', async () => {
  const put = (кто, body) => request(srv.url, 'PUT', '/api/chat-prefs', { token: кто.token, body });
  const другоеОкно = await connect(srv.url, анна.token);
  try {
    let r = await put(анна, { chat: `u:${борис.id}`, muted: true });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { chat: `u:${борис.id}`, muted: true, pinned_at: null });
    const весть = await другоеОкно.next((m) => m.type === 'chat-prefs');
    assert.equal(весть.chat, `u:${борис.id}`);
    assert.equal(весть.muted, true);

    r = await put(анна, { chat: `u:${борис.id}`, pinned: true });
    const закреплён = r.json.pinned_at;
    assert.ok(закреплён > 0);
    assert.equal(r.json.muted, true, 'уведомления остались выключенными');
    r = await put(анна, { chat: `u:${борис.id}`, pinned: true });
    assert.equal(r.json.pinned_at, закреплён, 'повторное закрепление не меняет порядок');

    assert.deepEqual((await чаты(анна)).prefs, { [`u:${борис.id}`]: { muted: true, pinned_at: закреплён } });
    assert.deepEqual((await чаты(борис)).prefs, {}, 'у собеседника своих настроек нет');

    await put(анна, { chat: `u:${борис.id}`, muted: false, pinned: false });
    assert.deepEqual((await чаты(анна)).prefs, {}, 'всё выключено — строки нет');
  } finally { другоеОкно.close(); }
});

test('настройки чата: чужая группа, несуществующий сотрудник, мусор — отказ', async () => {
  const put = (body) => request(srv.url, 'PUT', '/api/chat-prefs', { token: глеб.token, body });
  const группа = (await request(srv.url, 'POST', '/api/groups', { token: анна.token, body: { name: 'Без Глеба', memberIds: [] } })).json;
  assert.equal((await put({ chat: `g:${группа.id}`, muted: true })).status, 403);
  assert.equal((await put({ chat: 'u:999999', muted: true })).status, 404);
  assert.equal((await put({ chat: 'x:1', muted: true })).status, 400);
  assert.equal((await put({ chat: `u:${анна.id}`, muted: 'да' })).status, 400);
  assert.equal((await request(srv.url, 'PUT', '/api/chat-prefs', { token: анна.token, body: { chat: `g:${группа.id}`, pinned: true } })).status, 200, 'своя группа — можно');
});

test('счётчик непрочитанного в группе: чужие после вступления, прочитанное («read» с room) — сбрасывает', async () => {
  const группа = (await request(srv.url, 'POST', '/api/groups', { token: анна.token, body: { name: 'Считаем непрочитанное', memberIds: [борис.id] } })).json;
  const room = `group:${группа.id}`;
  const wsА = await connect(srv.url, анна.token);
  const wsБ = await connect(srv.url, борис.token);
  const непрочитано = async (кто) => (await чаты(кто)).groups.find((g) => g.id === группа.id).unread;
  try {
    assert.equal(await непрочитано(борис), 0);
    await отправить(wsА, { type: 'send', room, text: 'первое' }, wsБ);
    const второе = await отправить(wsА, { type: 'send', room, text: 'второе' }, wsБ);
    assert.equal(await непрочитано(борис), 2);
    assert.equal(await непрочитано(анна), 0, 'своё не считается');

    wsБ.send({ type: 'read', room, upTo: второе.created_at });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await непрочитано(борис), 0);
    wsБ.send({ type: 'read', room, upTo: 1 }); // старая метка не откатывает прочитанное
    await отправить(wsА, { type: 'send', room, text: 'третье' }, wsБ);
    assert.equal(await непрочитано(борис), 1);

    // Посторонний отметить «прочитано» в чужой группе не может (и ничего не ломает).
    const wsВ = await connect(srv.url, вера.token);
    wsВ.send({ type: 'read', room, upTo: Date.now() });
    await new Promise((r) => setTimeout(r, 200));
    wsВ.close();
    assert.equal(await непрочитано(борис), 1);
  } finally { wsА.close(); wsБ.close(); }
});
