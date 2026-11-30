'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, login, makeUser, connect, ADMIN } = require('./helpers/server');

// ============================================================================
//  ПК на Astra Linux помечены в присутствии (linuxHosts)
//
//  Администратор подключается к ПК сотрудника из меню контакта. У Windows — UltraVNC со входом
//  учёткой Windows и плагином шифрования, у Astra — x11vnc с общим паролем VNC (linux/iskra-vnc.sh
//  клиента). Какой ПК какой, знает только сервер: клиент сообщает сборку (track) при подключении.
// ============================================================================

let srv, admin, линукс, виндовс;
before(async () => {
  srv = await startServer({ env: { PRESENCE_GRACE_MS: '0' } });
  admin = await login(srv.url, ADMIN.username, ADMIN.password);
  линукс = await makeUser(srv.url, admin.token, 'сотрудник-на-астре');
  виндовс = await makeUser(srv.url, admin.token, 'сотрудник-на-windows');
});
after(() => srv && srv.stop());

test('ПК клиента сборки linux приходит в linuxHosts, Windows — нет', async () => {
  const а = await connect(srv.url, admin.token, { host: 'admin-pc', track: 'win10' });
  const л = await connect(srv.url, линукс.token, { host: 'astra-pc-1', track: 'linux' });
  const в = await connect(srv.url, виндовс.token, { host: 'win-pc-1', track: 'win10' });
  try {
    const p = await а.next((m) => m.type === 'presence'
      && m.users[линукс.id] && m.users[линукс.id].hosts.includes('astra-pc-1')
      && m.users[виндовс.id] && m.users[виндовс.id].hosts.includes('win-pc-1'));
    assert.deepEqual(p.users[линукс.id].linuxHosts, ['astra-pc-1']);
    assert.equal(p.users[виндовс.id].linuxHosts, undefined, 'у Windows поля нет — без лишних рассылок');
  } finally { а.close(); л.close(); в.close(); }
});
