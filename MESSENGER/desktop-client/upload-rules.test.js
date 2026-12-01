// Проверка файла до загрузки (renderer/upload-rules.js) — те же правила, что у сервера (server.js).
// Запуск:  node --test  (из папки desktop-client)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { problem, extOf } = require('./renderer/upload-rules');

const block = { mode: 'block', extensions: ['exe', 'bat', 'js'], maxMb: 50 };
const allow = { mode: 'allow', extensions: ['pdf', 'docx'], maxMb: 10 };
const MB = 1024 * 1024;

test('запрещённые расширения: режим «запрещённые» и «разрешённые»', () => {
  assert.match(problem({ name: 'отчёт.exe', size: 10 }, block), /«\.exe» запрещены/);
  assert.match(problem({ name: 'ОТЧЁТ.EXE', size: 10 }, block), /«\.exe» запрещены/, 'регистр не важен');
  assert.match(problem({ name: 'отчёт.exe. ', size: 10 }, block), /«\.exe» запрещены/, 'точка и пробел в конце не спасают — как на сервере');
  assert.strictEqual(problem({ name: 'отчёт.pdf', size: 10 }, block), null);
  assert.strictEqual(problem({ name: 'отчёт.pdf', size: 10 }, allow), null);
  assert.match(problem({ name: 'отчёт.xlsx', size: 10 }, allow), /«\.xlsx» запрещены/);
  assert.match(problem({ name: 'README', size: 10 }, allow), /без расширения/);
  assert.strictEqual(problem({ name: 'README', size: 10 }, block), null);
});

test('размер и пустой файл', () => {
  assert.match(problem({ name: 'большой.pdf', size: 11 * MB }, allow), /больше 10 МБ/);
  assert.strictEqual(problem({ name: 'ровно.pdf', size: 10 * MB }, allow), null);
  assert.match(problem({ name: 'пусто.pdf', size: 0 }, allow), /пустой/);
});

test('правил нет (старый сервер) — не мешаем, решит сервер', () => {
  assert.strictEqual(problem({ name: 'отчёт.exe', size: 10 }, null), null);
  assert.strictEqual(extOf('a.tar.GZ'), 'gz');
});
