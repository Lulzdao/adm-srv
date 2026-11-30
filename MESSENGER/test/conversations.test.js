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
