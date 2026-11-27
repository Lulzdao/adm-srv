'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, login, makeUser, connect, ADMIN } = require('./helpers/server');

// ============================================================================
//  Написал — значит «в сети», и получатель видит это раньше самого сообщения
//
//  Клиент сообщает «отошёл / в сети» по таймеру раз в 15 секунд (startIdleWatch в main.js
//  клиента). Человек вернулся к ПК и сразу написал — сообщение приходило раньше отметки «в сети»,
//  и получатель несколько секунд видел у автора «отошёл» (жалоба 2026-11-27). Теперь сервер
//  отмечает «в сети» сам, как только с соединения печатают или отправляют.
// ============================================================================

let srv, admin, автор, получатель;
before(async () => {
  srv = await startServer({ env: { PRESENCE_GRACE_MS: '0' } });
  admin = await login(srv.url, ADMIN.username, ADMIN.password);
  автор = await makeUser(srv.url, admin.token, 'автор-вернулся');
  получатель = await makeUser(srv.url, admin.token, 'получатель-статуса');
});
after(() => srv && srv.stop());

const статусАвтора = (m, state) => (m.type === 'presence' || m.type === 'presence-delta')
  && m.users[автор.id] && m.users[автор.id].state === state;

for (const [что, действие] of [
  ['сообщение', (ws) => ws.send({ type: 'send', to: получатель.id, text: 'я вернулся', cid: 'presence-send-1' })],
  ['«печатает»', (ws) => ws.send({ type: 'typing', to: получатель.id })],
]) {
  test(`«отошёл» прислал ${что} — получатель сначала видит «в сети»`, async () => {
    const у = await connect(srv.url, получатель.token, { presence: 'delta' });
    const а = await connect(srv.url, автор.token, { presence: 'delta' });
    try {
      // Отметка «в сети» от самого подключения автора — вычитать, иначе её примут за новую.
      await у.next((m) => статусАвтора(m, 'active'));
      а.send({ type: 'status', state: 'idle' });
      await у.next((m) => статусАвтора(m, 'idle'));

      действие(а);
      const первое = await у.next((m) => статусАвтора(m, 'active') || m.type === 'message' || m.type === 'typing');
      assert.ok(статусАвтора(первое, 'active'), `первым пришло ${первое.type}, а должно — «в сети»`);
      if (что === 'сообщение') await у.next((m) => m.type === 'message' && m.text === 'я вернулся');
    } finally { а.close(); у.close(); }
    await new Promise((r) => setTimeout(r, 100));
  });
}

test('уже «в сети» — лишней рассылки статусов на каждое сообщение нет', async () => {
  const у = await connect(srv.url, получатель.token, { presence: 'delta' });
  const а = await connect(srv.url, автор.token, { presence: 'delta' });
  try {
    await у.next((m) => статусАвтора(m, 'active'));
    а.send({ type: 'send', to: получатель.id, text: 'обычное', cid: 'presence-send-2' });
    await у.next((m) => m.type === 'message' && m.text === 'обычное');
    await assert.rejects(у.next((m) => m.type === 'presence-delta' && m.users[автор.id], 300));
  } finally { а.close(); у.close(); }
});
