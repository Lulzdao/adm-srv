// Подключение к ПК с Astra Linux через «привратника» (linux/vnc-gate.js на ПК, порт 5995): шифрованный
// туннель TLS-PSK, ключ — из общего пароля VNC. Просмотрщик UltraVNC шифровать так не умеет, поэтому
// «Искра» администратора поднимает у себя туннель на 127.0.0.1:<случайный порт>, и просмотрщик
// подключается к нему как к обычному VNC (1.1.38, просьба пользователя 2026-12-01: картинка шла открытой,
// окно согласия у сотрудника появлялось до проверки пароля).
//
//   checkPassword({ host, port, password }) → 'ok' | 'auth' (неверный пароль или старая «Искра» на ПК) |
//                                             'unreachable' (ПК не отвечает)
//   openTunnel({ host, port, password, onEvent }) → { port, close() }
//       onEvent('denied') — сотрудник отказал (или не ответил при vncQueryAccept); 'auth', 'unreachable' — как выше.
'use strict';
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const CIPHERS = 'ECDHE-PSK-CHACHA20-POLY1305:ECDHE-PSK-AES256-CBC-SHA:ECDHE-PSK-AES128-CBC-SHA';
const PSK_IDENTITY = 'iskra-vnc';
const pskKey = (password) => crypto.createHash('sha256').update('iskra-vnc:' + password).digest();
const NET_CODES = ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'];

// Соединение с привратником до конца рукопожатия: resolve(сокет) | reject(ошибка с kind).
function connectGate({ host, port, password, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (kind, err) => { if (settled) return; settled = true; s.destroy(); reject(Object.assign(new Error(kind), { kind, cause: err })); };
    const s = tls.connect({
      host, port, ciphers: CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
      pskCallback: () => ({ identity: PSK_IDENTITY, psk: pskKey(password) }),
      checkServerIdentity: () => undefined, // подлинность ПК подтверждает сам ключ: без пароля рукопожатие не сойдётся
    });
    s.setTimeout(timeoutMs, () => fail('unreachable'));
    s.once('secureConnect', () => { if (settled) return; settled = true; s.setTimeout(0); resolve(s); });
    // Не дошли до ПК — сеть; дошли, но рукопожатие не сошлось — пароль (или на ПК старая «Искра», где на
    // 5995 сам x11vnc без шифрования).
    s.once('error', (err) => fail(NET_CODES.includes(err.code) ? 'unreachable' : 'auth', err));
    s.once('close', () => fail('auth'));
  });
}

// Ответ привратника — один байт.
function readByte(s, timeoutMs) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), timeoutMs);
    s.once('data', (b) => { clearTimeout(t); resolve(b); });
    s.once('close', () => { clearTimeout(t); resolve(null); });
  });
}

async function checkPassword({ host, port, password }) {
  try {
    const s = await connectGate({ host, port, password });
    s.write('P');
    const b = await readByte(s, 10000);
    s.destroy();
    return b && b.toString('latin1', 0, 1) === 'K' ? 'ok' : 'auth';
  } catch (e) { return e.kind || 'unreachable'; }
}

function openTunnel({ host, port, password, onEvent = () => {} }) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer(async (viewer) => {
      sockets.add(viewer);
      viewer.on('close', () => sockets.delete(viewer));
      viewer.on('error', () => viewer.destroy());
      viewer.pause(); // что просмотрщик пришлёт до ответа привратника — придержать
      let gate;
      try { gate = await connectGate({ host, port, password }); } catch (e) { onEvent(e.kind || 'unreachable'); viewer.destroy(); return; }
      sockets.add(gate);
      gate.on('close', () => { sockets.delete(gate); viewer.destroy(); });
      gate.on('error', () => gate.destroy());
      gate.write('C');
      // Ждём окно согласия у сотрудника (до 10 с) с запасом.
      const b = await readByte(gate, 30000);
      if (!b || b.toString('latin1', 0, 1) !== 'Y') { onEvent('denied'); gate.destroy(); viewer.destroy(); return; }
      const rest = b.subarray(1); // за 'Y' сразу мог прийти приветственный пакет VNC
      if (rest.length) viewer.write(rest);
      viewer.on('close', () => gate.destroy());
      gate.pipe(viewer); viewer.pipe(gate);
      viewer.resume();
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close() { server.close(); for (const s of sockets) s.destroy(); },
    }));
  });
}

module.exports = { checkPassword, openTunnel, pskKey, CIPHERS, PSK_IDENTITY };
