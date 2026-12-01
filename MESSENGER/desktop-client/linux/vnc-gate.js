// «Привратник» удалённого доступа к ПК с Astra Linux — служба iskra-vnc-gate.service (от root, «Искра» в
// режиме Node: ELECTRON_RUN_AS_NODE=1). Слушает порт 5995 вместо x11vnc; сам x11vnc — только внутри ПК
// (127.0.0.1:5996, см. iskra-vnc.sh).
//
// Зачем (просьба пользователя 2026-12-01, пункты 4 и 5):
//   • картинка экрана шла по сети открытой — теперь всё соединение зашифровано (TLS 1.2, ECDHE-PSK);
//   • окно «Разрешить?» появлялось у сотрудника ДО проверки пароля (x11vnc -accept срабатывает раньше) —
//     кто угодно из разрешённой сети мог его вызывать. Теперь ключ шифрования выводится из общего пароля
//     VNC (/etc/iskra/vnc-password): с неверным паролем соединение рвётся ещё на рукопожатии, и спрашивают
//     сотрудника только того, кто пароль знает.
// Ключ — sha256('iskra-vnc:' + пароль) (тот же, что у администратора в linux-tunnel.js). Ключ из пароля
// и обмен ECDHE: перехватив соединение, перебрать пароль по нему нельзя.
//
// После рукопожатия клиент шлёт один байт: 'P' — только проверить пароль (ответ 'K', сотрудника не
// спрашиваем: так «Искра» администратора узнаёт о неверном пароле до запуска просмотрщика); 'C' —
// подключиться: окно согласия (vnc-accept.sh, те же правила, что раньше), ответ 'Y' — дальше идёт обычный
// VNC до x11vnc, 'N' — отказ. Кого пустили, в течение 2 минут не спрашиваем снова (просмотрщик
// переподключается сам, например при смене сеанса).
// Журнал — /var/log/iskra/vnc.log, как у iskra-vnc.sh и vnc-accept.sh.
'use strict';
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = 5995;
const UPSTREAM_PORT = 5996;
const PWFILE = '/etc/iskra/vnc-password';
const POLICY = '/etc/iskra/config.json';
const ACCEPT_SCRIPT = '/opt/Iskra/resources/linux/vnc-accept.sh';
const LOG = '/var/log/iskra/vnc.log';
const CIPHERS = 'ECDHE-PSK-CHACHA20-POLY1305:ECDHE-PSK-AES256-CBC-SHA:ECDHE-PSK-AES128-CBC-SHA';
const PSK_IDENTITY = 'iskra-vnc';
const APPROVED_FOR_MS = 2 * 60 * 1000;
const FAIL_LIMIT = 5;                    // неверных паролей с одного адреса…
const FAIL_WINDOW_MS = 10 * 60 * 1000;   // …за 10 минут — адрес молчит до конца окна

const pskKey = (password) => crypto.createHash('sha256').update('iskra-vnc:' + password).digest();

// vncAllowFrom: «адрес, подсеть/n, …» (IPv4). Пусто — любые адреса. Негодные записи пропускаются.
function parseAllow(text) {
  const out = [];
  for (const raw of String(text || '').split(',')) {
    const it = raw.trim();
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(it);
    if (!m || m.slice(1, 5).some((o) => Number(o) > 255)) continue;
    const bits = m[5] === undefined ? 32 : Number(m[5]);
    if (bits > 32) continue;
    const ip = m.slice(1, 5).reduce((a, o) => (a * 256) + Number(o), 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    out.push({ net: (ip & mask) >>> 0, mask });
  }
  return out;
}
function ipAllowed(address, rules) {
  if (!rules.length) return true;
  const m = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(address || ''));
  if (!m) return false;
  const ip = m.slice(1, 5).reduce((a, o) => (a * 256) + Number(o), 0) >>> 0;
  return rules.some((r) => ((ip & r.mask) >>> 0) === r.net);
}
const plainIp = (a) => String(a || '').replace(/^::ffff:/, '');

// Сам привратник; всё, что связано с диском и окнами, — снаружи (для теста — заглушки).
//   getPassword() → строка | null;  getAllow() → правила parseAllow;  consent(ip) → Promise<boolean>
function createGate({ getPassword, getAllow, consent, onApproved = () => {}, upstreamPort = UPSTREAM_PORT, upstreamHost = '127.0.0.1', log = () => {} }) {
  const fails = new Map();     // ip → [время неудачи…]
  const approved = new Map();  // ip → до какого момента не спрашивать
  const blocked = (ip) => (fails.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS).length >= FAIL_LIMIT;

  const server = tls.createServer({
    ciphers: CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', handshakeTimeout: 10000,
    pskCallback: (socket, identity) => {
      if (identity !== PSK_IDENTITY) return null;
      const pw = getPassword();
      return pw ? pskKey(pw) : null;
    },
  });
  // Рукопожатие не сошлось (неверный пароль, не «Искра») — считаем по закрытию самого соединения: у
  // сокета с неудачным рукопожатием в Node 16 (Electron 22) адреса уже не узнать.
  const secured = new Set(); // 'адрес:порт' соединений, прошедших рукопожатие
  // Адрес вне списка и адрес, перебирающий пароли, — обрываем ещё до рукопожатия.
  server.on('connection', (raw) => {
    const ip = plainIp(raw.remoteAddress);
    if (!ipAllowed(ip, getAllow())) { log(`подключение с ${ip}: адрес вне vncAllowFrom — отказ`); raw.destroy(); return; }
    if (blocked(ip)) { raw.destroy(); return; }
    const key = `${ip}:${raw.remotePort}`;
    raw.once('close', () => {
      if (secured.delete(key)) return;
      const list = (fails.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
      list.push(Date.now());
      fails.set(ip, list);
      log(`подключение с ${ip}: неверный пароль VNC или не «Искра»${list.length >= FAIL_LIMIT ? ' — адрес заблокирован на 10 минут' : ''}`);
    });
  });
  server.on('tlsClientError', () => { /* учтено выше, по закрытию соединения */ });
  server.on('secureConnection', (s) => {
    const ip = plainIp(s.remoteAddress);
    secured.add(`${ip}:${s.remotePort}`);
    s.on('error', () => s.destroy());
    s.setTimeout(30000, () => s.destroy());
    s.once('data', async (first) => {
      const cmd = first.subarray(0, 1).toString('latin1');
      if (cmd === 'P') { s.end('K'); return; }
      if (cmd !== 'C') { s.destroy(); return; }
      let ok = (approved.get(ip) || 0) > Date.now();
      if (!ok) {
        try { ok = await consent(ip); } catch { ok = false; }
        if (ok) approved.set(ip, Date.now() + APPROVED_FOR_MS);
      }
      if (!ok || s.destroyed) { if (!s.destroyed) s.end('N'); return; }
      onApproved(ip);
      s.setTimeout(0);
      const up = net.connect(upstreamPort, upstreamHost);
      up.on('error', () => { log(`подключение с ${ip}: x11vnc не отвечает на ${upstreamPort}`); s.destroy(); });
      up.once('connect', () => {
        s.write('Y');
        const rest = first.subarray(1); // всё, что клиент прислал сразу за командой, — уже VNC
        if (rest.length) up.write(rest);
        s.pipe(up); up.pipe(s);
      });
      s.on('close', () => up.destroy());
      up.on('close', () => s.destroy());
    });
  });
  return server;
}

// ---------- служба ----------
const logLine = (text) => { try { fs.appendFileSync(LOG, `${new Date().toLocaleString('sv-SE').replace('T', ' ')} ${text}\n`); } catch { /* нет журнала — не страшно */ } };

// Пароль и политика — только если их меняет один root (как в iskra-vnc.sh). Читаются при каждом
// подключении: сменили пароль или список адресов — действует сразу, без перезапуска службы.
function rootOnly(file, groupOtherMask) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || st.uid !== 0 || (st.mode & groupOtherMask)) return false;
    const dir = fs.statSync(require('path').dirname(file));
    return dir.uid === 0 && !(dir.mode & 0o022);
  } catch { return false; }
}
function readPassword() {
  if (!rootOnly(PWFILE, 0o077)) return null;
  try { return fs.readFileSync(PWFILE, 'utf8').split(/\r?\n/)[0].trim() || null; } catch { return null; }
}
function readAllow() {
  if (!rootOnly(POLICY, 0o022)) return [];
  try { return parseAllow(JSON.parse(fs.readFileSync(POLICY, 'utf8')).vncAllowFrom); } catch { return []; }
}
function askEmployee(ip) {
  return new Promise((resolve) => {
    const p = spawn(ACCEPT_SCRIPT, [], { env: { ...process.env, RFB_CLIENT_IP: ip }, stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

if (require.main === module) {
  if (!readPassword()) {
    logLine(`привратник: нет ${PWFILE} (или он открыт не только root) — порт ${PORT} закрыт, жду пароль`);
    setTimeout(() => process.exit(1), 300000); // служба перезапустит (Restart=always)
  } else {
    // Настоящий адрес техподдержки — для уведомления сотруднику (vnc-notify.sh): x11vnc видит только 127.0.0.1.
    const remember = (ip) => { try { fs.writeFileSync('/run/iskra/vnc-last-client', ip); } catch { /* нет /run/iskra — уведомление без адреса */ } };
    const gate = createGate({ getPassword: readPassword, getAllow: readAllow, consent: askEmployee, onApproved: remember, log: logLine });
    gate.on('error', (e) => { logLine(`привратник: порт ${PORT} — ${e.message}`); process.exit(1); });
    gate.listen(PORT, '0.0.0.0', () => logLine(`привратник: слушаю ${PORT} (шифрование TLS-PSK), x11vnc — 127.0.0.1:${UPSTREAM_PORT}`));
  }
}

module.exports = { createGate, parseAllow, ipAllowed, pskKey, CIPHERS, PSK_IDENTITY };
