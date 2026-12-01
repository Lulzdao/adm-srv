// Удалённый доступ к Astra: привратник (linux/vnc-gate.js) и туннель администратора (linux-tunnel.js).
// Запуск:  node --test  (из папки desktop-client)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const gateMod = require('./linux/vnc-gate');
const tunnel = require('./linux-tunnel');

const PASSWORD = 'Секрет-1';

// Заглушка x11vnc: шлёт приветствие VNC и повторяет присланное.
async function fakeX11vnc() {
  const srv = net.createServer((s) => { s.write('RFB 003.008\n'); s.on('data', (d) => s.write(d)); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv;
}
async function startGate({ consent = async () => true, allow = '', password = PASSWORD } = {}) {
  const up = await fakeX11vnc();
  const asked = [];
  const logs = [];
  const gate = gateMod.createGate({
    getPassword: () => password,
    getAllow: () => gateMod.parseAllow(allow),
    consent: async (ip) => { asked.push(ip); return consent(ip); },
    upstreamPort: up.address().port,
    log: (t) => logs.push(t),
  });
  await new Promise((r) => gate.listen(0, '127.0.0.1', r));
  return { port: gate.address().port, asked, logs, close: () => { gate.close(); up.close(); } };
}
// Подключиться к туннелю как просмотрщик и прочитать первое, что придёт.
function viewerRead(port, send) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => { if (send) s.write(send); });
    let got = '';
    s.on('data', (d) => { got += d; if (got.includes(send || '\n') && got.length > 12) { s.destroy(); resolve(got); } });
    s.on('close', () => resolve(got));
    s.on('error', () => resolve(got));
  });
}

test('ключ из пароля у привратника и у администратора — один и тот же', () => {
  assert.deepStrictEqual(gateMod.pskKey('abc'), tunnel.pskKey('abc'));
  assert.strictEqual(gateMod.CIPHERS, tunnel.CIPHERS);
  assert.strictEqual(gateMod.PSK_IDENTITY, tunnel.PSK_IDENTITY);
});

test('проверка пароля: верный — ok и сотрудника не спрашивают; неверный — auth', async () => {
  const g = await startGate();
  try {
    assert.strictEqual(await tunnel.checkPassword({ host: '127.0.0.1', port: g.port, password: PASSWORD }), 'ok');
    assert.strictEqual(await tunnel.checkPassword({ host: '127.0.0.1', port: g.port, password: 'не тот' }), 'auth');
    assert.deepStrictEqual(g.asked, [], 'окно согласия на проверку пароля не показывается');
    assert.ok(g.logs.some((l) => /неверный пароль/.test(l)));
  } finally { g.close(); }
});

test('подключение: сотрудник разрешил — дальше обычный VNC до x11vnc (в обе стороны)', async () => {
  const g = await startGate();
  const events = [];
  const t = await tunnel.openTunnel({ host: '127.0.0.1', port: g.port, password: PASSWORD, onEvent: (e) => events.push(e) });
  try {
    const got = await viewerRead(t.port, 'ping-от-просмотрщика');
    assert.ok(got.startsWith('RFB 003.008\n'), got);
    assert.ok(got.includes('ping-от-просмотрщика'), 'присланное просмотрщиком дошло до x11vnc и вернулось');
    assert.deepStrictEqual(g.asked, ['127.0.0.1']);
    // Переподключение в течение 2 минут — без повторного вопроса.
    await viewerRead(t.port, 'ещё раз');
    assert.strictEqual(g.asked.length, 1);
    assert.deepStrictEqual(events, []);
  } finally { t.close(); g.close(); }
});

test('сотрудник отказал — событие denied, до x11vnc не доходит', async () => {
  const g = await startGate({ consent: async () => false });
  const events = [];
  const t = await tunnel.openTunnel({ host: '127.0.0.1', port: g.port, password: PASSWORD, onEvent: (e) => events.push(e) });
  try {
    const got = await viewerRead(t.port, 'x');
    assert.strictEqual(got, '');
    assert.deepStrictEqual(events, ['denied']);
  } finally { t.close(); g.close(); }
});

test('неверный пароль при подключении — окна согласия нет, событие auth', async () => {
  const g = await startGate();
  const events = [];
  const t = await tunnel.openTunnel({ host: '127.0.0.1', port: g.port, password: 'не тот', onEvent: (e) => events.push(e) });
  try {
    await viewerRead(t.port, 'x');
    assert.deepStrictEqual(events, ['auth']);
    assert.deepStrictEqual(g.asked, []);
  } finally { t.close(); g.close(); }
});

test('адрес вне vncAllowFrom — обрыв до рукопожатия; пять неверных паролей — адрес молчит', async () => {
  const g = await startGate({ allow: '10.0.0.0/8' });
  try {
    assert.notStrictEqual(await tunnel.checkPassword({ host: '127.0.0.1', port: g.port, password: PASSWORD }), 'ok');
    assert.ok(g.logs.some((l) => /вне vncAllowFrom/.test(l)));
  } finally { g.close(); }
  const g2 = await startGate();
  try {
    for (let i = 0; i < 5; i++) await tunnel.checkPassword({ host: '127.0.0.1', port: g2.port, password: 'перебор' + i });
    assert.notStrictEqual(await tunnel.checkPassword({ host: '127.0.0.1', port: g2.port, password: PASSWORD }), 'ok',
      'после пяти неудач и верный пароль не пускает — до конца окна');
  } finally { g2.close(); }
});

test('список адресов: подсети и отдельные адреса', () => {
  const r = gateMod.parseAllow('10.148.12.0/22, 192.168.56.1, мусор, 300.1.1.1');
  assert.strictEqual(r.length, 2);
  assert.ok(gateMod.ipAllowed('10.148.15.7', r));
  assert.ok(!gateMod.ipAllowed('10.148.16.1', r));
  assert.ok(gateMod.ipAllowed('::ffff:192.168.56.1', r));
  assert.ok(gateMod.ipAllowed('1.2.3.4', []), 'пустой список — любые адреса');
});
