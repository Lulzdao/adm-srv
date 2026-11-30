// Список «Чаты» в окне списка: только свои переписки — личные и группы, сверху та, где писали последним.
// Переключатель «Чаты / Сотрудники» и отрисовка строк — в roster.js; здесь данные и подписи, без DOM:
//
//   fromServer(json)            ответ GET /api/conversations → список переписок, уже по порядку;
//   applyMessage(list, m, meId) новое сообщение по WebSocket (своё или чужое) → переписка наверх;
//                               false — сообщение не отсюда (общая комната) или такой группы в списке нет;
//   applyEdit(list, m)          сообщение исправили — подпись под последним меняется, если это оно;
//   chatTime(ts, now)           время справа: «14:32», «Вчера», «Пн», «12 нояб.», «12.11.2025»;
//   previewOf(c, meId)          строка под именем: «Вы: …», «Морозов: …» (в группе), «📎 отчёт.xlsx».
//
// Переписка: { key: 'u:5' | 'g:3', type: 'dm' | 'group', id, name (у группы), created_at (у группы),
// last: { id, from_id, created_at, text, files, file } | null, lastFromUser (в группе — кто написал) }.
//
// Подключается в окно списка; для теста — обычный модуль Node (см. chats.test.js).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Chats = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PREVIEW_LEN = 200; // как на сервере (lastMessagePreview в server.js)

  // Порядок: у кого последнее сообщение новее — выше; группа без сообщений — по времени создания.
  const lastAt = (c) => (c.last ? c.last.created_at : c.created_at || 0);
  function sort(list) {
    return list.slice().sort((a, b) => lastAt(b) - lastAt(a));
  }

  function fromServer(json) {
    const dms = (json && json.dms) || [];
    const groups = (json && json.groups) || [];
    return sort([
      ...dms.map((d) => ({ key: 'u:' + d.user_id, type: 'dm', id: d.user_id, last: d.last || null })),
      ...groups.map((g) => ({
        key: 'g:' + g.id, type: 'group', id: g.id, name: g.name, created_at: g.created_at || 0,
        last: g.last || null, lastFromUser: g.last_from_user || '',
      })),
    ]);
  }

  function lastOf(m) {
    const files = Array.isArray(m.files) ? m.files : [];
    return {
      id: m.id, from_id: m.from_id, created_at: m.created_at || Date.now(),
      text: String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LEN),
      files: files.length, file: files.length ? String(files[0].name || '') : '',
    };
  }

  // Возвращает новый список (переписка с этим сообщением — первой) или false.
  function applyMessage(list, m, meId) {
    let key;
    if (m.room) {
      if (!/^group:\d+$/.test(m.room)) return false; // общая комната — в «Чатах» её нет
      key = 'g:' + Number(m.room.slice(6));
      if (!list.some((c) => c.key === key)) return false; // новая группа — список перечитают целиком
    } else {
      const peer = m.from_id === meId ? m.to_id : m.from_id;
      if (!peer) return false;
      key = 'u:' + peer;
    }
    const old = list.find((c) => c.key === key);
    if (old && old.last && old.last.id >= m.id) return false; // уже учтено (пришло повторно)
    const entry = old
      ? { ...old, last: lastOf(m), ...(old.type === 'group' ? { lastFromUser: m.from_user || '' } : {}) }
      : { key, type: 'dm', id: Number(key.slice(2)), last: lastOf(m) };
    return [entry, ...list.filter((c) => c.key !== key)];
  }

  function applyEdit(list, m) {
    let changed = false;
    const next = list.map((c) => {
      if (!c.last || c.last.id !== m.id) return c;
      changed = true;
      return { ...c, last: { ...c.last, text: String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LEN) } };
    });
    return changed ? next : false;
  }

  const WEEKDAYS = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const MONTHS = ['янв.', 'февр.', 'марта', 'апр.', 'мая', 'июня', 'июля', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
  const pad = (n) => String(n).padStart(2, '0');

  // Дни — по календарю этого компьютера (как в «Истории»), а не «24 часа назад».
  function chatTime(ts, now) {
    if (!ts) return '';
    const d = new Date(ts);
    const n = now ? new Date(now) : new Date();
    const dayStart = (x, back) => new Date(x.getFullYear(), x.getMonth(), x.getDate() - (back || 0)).getTime();
    if (ts >= dayStart(n)) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (ts >= dayStart(n, 1)) return 'Вчера';
    if (ts >= dayStart(n, 6)) return WEEKDAYS[d.getDay()];
    if (d.getFullYear() === n.getFullYear()) return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  }

  function fileWord(n) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return 'файл';
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'файла';
    return 'файлов';
  }

  // Фамилия — первое слово полного имени: в узкой строке «Морозов: …» читается лучше полного ФИО.
  const shortName = (full) => String(full || '').trim().split(/\s+/)[0] || '';

  function previewOf(c, meId) {
    const l = c.last;
    if (!l) return c.type === 'group' ? 'Сообщений пока нет' : '';
    let body = l.text;
    if (!body && l.files) body = '📎 ' + (l.files === 1 ? l.file : `${l.files} ${fileWord(l.files)}`);
    if (l.from_id === meId) return 'Вы: ' + body;
    if (c.type === 'group' && c.lastFromUser) return `${shortName(c.lastFromUser)}: ${body}`;
    return body;
  }

  // Порядок на экране: закреплённые (prefs[key].pinned_at, с сервера) — над остальными, между собой и
  // внутри остальных — по свежести, как уже отсортирован list. Закрепили человека, с которым ещё не
  // переписывались, — он тоже в списке, ниже закреплённых переписок.
  function order(list, prefs) {
    const p = prefs || {};
    const isPinned = (c) => !!(p[c.key] && p[c.key].pinned_at);
    const have = new Set(list.map((c) => c.key));
    const extra = Object.keys(p)
      .filter((k) => p[k].pinned_at && /^u:\d+$/.test(k) && !have.has(k))
      .sort((a, b) => p[a].pinned_at - p[b].pinned_at)
      .map((k) => ({ key: k, type: 'dm', id: Number(k.slice(2)), last: null }));
    const all = [...list, ...extra];
    return [...all.filter(isPinned), ...all.filter((c) => !isPinned(c))];
  }

  // Ключ чата для настроек по сообщению с сервера: личное — собеседник, группа — 'g:<id>', общая комната — null.
  function keyOfMessage(m, meId) {
    if (m.room) return /^group:\d+$/.test(m.room) ? 'g:' + Number(m.room.slice(6)) : null;
    const peer = m.from_id === meId ? m.to_id : m.from_id;
    return peer ? 'u:' + peer : null;
  }

  return { fromServer, applyMessage, applyEdit, sort, order, keyOfMessage, chatTime, previewOf, fileWord };
});
