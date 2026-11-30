// Список «Чаты» в окне списка (renderer/chats.js): порядок, новые сообщения, подписи.
// Запуск:  node --test  (из папки desktop-client)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Chats = require('./renderer/chats');

const ME = 1;
const at = (s) => new Date(s).getTime();

test('ответ сервера: личные и группы вперемешку, сверху — где писали последним', () => {
  const list = Chats.fromServer({
    dms: [
      { user_id: 5, last: { id: 10, from_id: 5, created_at: 1000, text: 'старое', files: 0, file: '' } },
      { user_id: 7, last: { id: 30, from_id: ME, created_at: 3000, text: 'новое', files: 0, file: '' } },
    ],
    groups: [
      { id: 3, name: 'Отчёт', created_at: 500, last: { id: 20, from_id: 5, created_at: 2000, text: 'в группе', files: 0, file: '' }, last_from_user: 'Морозов Алексей Павлович' },
      { id: 4, name: 'Пустая', created_at: 2500, last: null },
    ],
  });
  assert.deepStrictEqual(list.map((c) => c.key), ['u:7', 'g:4', 'g:3', 'u:5']);
  assert.strictEqual(list.find((c) => c.key === 'g:3').lastFromUser, 'Морозов Алексей Павлович');
  assert.deepStrictEqual(Chats.fromServer({}), []);
});

test('новое сообщение поднимает переписку наверх: своё, чужое, первое с новым человеком', () => {
  let list = Chats.fromServer({ dms: [
    { user_id: 5, last: { id: 10, from_id: 5, created_at: 1000, text: 'a', files: 0, file: '' } },
    { user_id: 7, last: { id: 11, from_id: 7, created_at: 1100, text: 'b', files: 0, file: '' } },
  ], groups: [] });
  list = Chats.applyMessage(list, { id: 12, from_id: ME, to_id: 5, text: 'Ответ\nв две строки', created_at: 1200 }, ME);
  assert.deepStrictEqual(list.map((c) => c.key), ['u:5', 'u:7']);
  assert.strictEqual(list[0].last.text, 'Ответ в две строки');
  assert.strictEqual(list[0].last.from_id, ME);

  list = Chats.applyMessage(list, { id: 13, from_id: 9, to_id: ME, text: '', files: [{ name: 'план.docx' }], created_at: 1300 }, ME);
  assert.deepStrictEqual(list.map((c) => c.key), ['u:9', 'u:5', 'u:7']);
  assert.strictEqual(list[0].type, 'dm');
  assert.strictEqual(list[0].last.file, 'план.docx');

  assert.strictEqual(Chats.applyMessage(list, { id: 13, from_id: 9, to_id: ME, text: '' }, ME), false, 'повтор того же сообщения');
});

test('группа: наверх и с автором; чужая группа и общая комната — не в «Чатах»', () => {
  let list = Chats.fromServer({ dms: [], groups: [{ id: 3, name: 'Отчёт', created_at: 1, last: null }] });
  list = Chats.applyMessage(list, { id: 5, room: 'group:3', from_id: 8, from_user: 'Смирнова Елена', text: 'готово' }, ME);
  assert.strictEqual(list[0].lastFromUser, 'Смирнова Елена');
  assert.strictEqual(Chats.applyMessage(list, { id: 6, room: 'group:99', from_id: 8, text: 'x' }, ME), false);
  assert.strictEqual(Chats.applyMessage(list, { id: 7, room: 'general', from_id: 8, text: 'x' }, ME), false);
});

test('исправленное сообщение меняет подпись, только если оно последнее', () => {
  const list = Chats.fromServer({ dms: [{ user_id: 5, last: { id: 10, from_id: 5, created_at: 1, text: 'опечтка', files: 0, file: '' } }], groups: [] });
  assert.strictEqual(Chats.applyEdit(list, { id: 10, text: 'опечатка' })[0].last.text, 'опечатка');
  assert.strictEqual(Chats.applyEdit(list, { id: 9, text: 'другое' }), false);
});

test('время справа: сегодня, вчера, на неделе, в этом году, раньше', () => {
  const now = at('2026-11-30T15:00:00');
  assert.strictEqual(Chats.chatTime(at('2026-11-30T09:05:00'), now), '09:05');
  assert.strictEqual(Chats.chatTime(at('2026-11-29T23:59:00'), now), 'Вчера');
  assert.strictEqual(Chats.chatTime(at('2026-11-26T12:00:00'), now), 'Чт');
  assert.strictEqual(Chats.chatTime(at('2026-11-12T12:00:00'), now), '12 нояб.');
  assert.strictEqual(Chats.chatTime(at('2025-05-03T12:00:00'), now), '03.05.2025');
  assert.strictEqual(Chats.chatTime(0, now), '');
});

test('строка под именем: «Вы:», автор в группе, файлы', () => {
  const dm = (last) => ({ type: 'dm', last });
  assert.strictEqual(Chats.previewOf(dm({ from_id: ME, text: 'Спасибо', files: 0 }), ME), 'Вы: Спасибо');
  assert.strictEqual(Chats.previewOf(dm({ from_id: 5, text: 'Привет', files: 0 }), ME), 'Привет');
  assert.strictEqual(Chats.previewOf(dm({ from_id: 5, text: '', files: 1, file: 'отчёт.xlsx' }), ME), '📎 отчёт.xlsx');
  assert.strictEqual(Chats.previewOf(dm({ from_id: 5, text: '', files: 3, file: 'a' }), ME), '📎 3 файла');
  assert.strictEqual(Chats.previewOf({ type: 'group', lastFromUser: 'Морозов Алексей Павлович', last: { from_id: 5, text: 'таблицы готовы', files: 0 } }, ME), 'Морозов: таблицы готовы');
  assert.strictEqual(Chats.previewOf({ type: 'group', last: null }, ME), 'Сообщений пока нет');
  assert.deepStrictEqual([1, 2, 5, 11, 21, 22, 112].map(Chats.fileWord), ['файл', 'файла', 'файлов', 'файлов', 'файл', 'файла', 'файлов']);
});

test('закреплённые — над остальными; закреплённый без переписки — тоже в списке', () => {
  const list = Chats.fromServer({ dms: [
    { user_id: 5, last: { id: 3, from_id: 5, created_at: 3000, text: 'новое', files: 0, file: '' } },
    { user_id: 6, last: { id: 2, from_id: 6, created_at: 2000, text: 'среднее', files: 0, file: '' } },
    { user_id: 7, last: { id: 1, from_id: 7, created_at: 1000, text: 'старое', files: 0, file: '' } },
  ], groups: [] });
  const prefs = { 'u:7': { pinned_at: 50, muted: false }, 'u:9': { pinned_at: 60, muted: false }, 'u:6': { muted: true, pinned_at: null } };
  const view = Chats.order(list, prefs);
  assert.deepStrictEqual(view.map((c) => c.key), ['u:7', 'u:9', 'u:5', 'u:6']);
  assert.strictEqual(view[1].last, null);
  assert.deepStrictEqual(Chats.order(list).map((c) => c.key), ['u:5', 'u:6', 'u:7'], 'без настроек — как было');
});

test('ключ чата по сообщению: собеседник, группа, общая комната', () => {
  assert.strictEqual(Chats.keyOfMessage({ from_id: 5, to_id: ME }, ME), 'u:5');
  assert.strictEqual(Chats.keyOfMessage({ from_id: ME, to_id: 5 }, ME), 'u:5');
  assert.strictEqual(Chats.keyOfMessage({ room: 'group:12', from_id: 5 }, ME), 'g:12');
  assert.strictEqual(Chats.keyOfMessage({ room: 'general', from_id: 5 }, ME), null);
});
