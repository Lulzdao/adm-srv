'use strict';

// Доверие окон к серверу на Linux (linux-trust.js). Сертификаты в test-fixtures/linux-trust —
// учебные, выпущены openssl один раз (корень A → промежуточный A → лист iskra.test / 10.0.0.5;
// чужой корень B → свой лист; «не УЦ» под корнем A → лист). Закрытых ключей в репозитории нет.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { isChainTrusted, chainFromElectron, splitPemBundle } = require('./linux-trust');

const pem = (n) => fs.readFileSync(path.join(__dirname, 'test-fixtures', 'linux-trust', `${n}.pem`), 'utf8');
const [rootA, interA, leaf, rootB, leafB, notca, leafNotca] =
  ['rootA', 'interA', 'leaf', 'rootB', 'leafB', 'notca', 'leafNotca'].map(pem);

test('цепочка до нашего корня принимается — по имени и по IP', () => {
  assert.equal(isChainTrusted([leaf, interA], 'iskra.test', [rootA]), true);
  assert.equal(isChainTrusted([leaf, interA, rootA], 'iskra.test', [rootA]), true, 'корень в самой цепочке');
  assert.equal(isChainTrusted([leaf, interA], '10.0.0.5', [rootA]), true);
});

test('чужое имя, чужой корень, нет корней — отказ', () => {
  assert.equal(isChainTrusted([leaf, interA], 'evil.test', [rootA]), false);
  assert.equal(isChainTrusted([leaf, interA], 'iskra.test', [rootB]), false);
  assert.equal(isChainTrusted([leafB], 'iskra.test', [rootA]), false);
  assert.equal(isChainTrusted([leaf, interA], 'iskra.test', []), false);
});

test('разорванная цепочка или выпускающий — не УЦ — отказ', () => {
  assert.equal(isChainTrusted([leaf], 'iskra.test', [rootA]), false, 'без промежуточного не сходится');
  assert.equal(isChainTrusted([leaf, rootB], 'iskra.test', [rootA, rootB]), false, 'лист не выпущен этим звеном');
  assert.equal(isChainTrusted([leafNotca, notca], 'iskra.test', [rootA]), false, 'выпускающий не УЦ');
});

test('просроченное — отказ', () => {
  assert.equal(isChainTrusted([leaf, interA], 'iskra.test', [rootA], Date.parse('2100-01-01')), false);
});

test('мусор вместо сертификата — отказ, без исключения', () => {
  assert.equal(isChainTrusted(['не сертификат'], 'iskra.test', [rootA]), false);
  assert.equal(isChainTrusted([], 'iskra.test', [rootA]), false);
  assert.equal(isChainTrusted([leaf, interA], 'iskra.test', ['не сертификат']), false);
});

test('цепочка из объекта Electron и разбор системного хранилища', () => {
  const r = { data: rootA, fingerprint: 'r' };
  r.issuerCert = r; // самоподписанный корень ссылается сам на себя
  const obj = { data: leaf, fingerprint: 'l', issuerCert: { data: interA, fingerprint: 'i', issuerCert: r } };
  assert.deepEqual(chainFromElectron(obj), [leaf, interA, rootA]);
  assert.deepEqual(splitPemBundle(`# мусор\n${rootA}\n${rootB}\n`).length, 2);
});
