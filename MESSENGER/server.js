// Искра — корпоративный мессенджер Липецкстата, сервер на Node.js
// Стек: Express (HTTP+статика) + ws (реалтайм) + node:sqlite (хранилище) + JWT (авторизация)
//
// ВАЖНО: это единственный рабочий сервер проекта. Раньше в desktop-client/ лежала ещё одна копия
// этого файла (более новая, с поддержкой файлов) — именно поэтому загрузка файлов не работала:
// `npm start` всегда запускал ЭТОТ файл, а фича была только в неиспользуемой копии. Больше так не
// делайте — правьте только этот файл, копии в desktop-client/ не существует.
//
// Здесь — маршруты API и WebSocket. Обособленные части вынесены в lib/: журналы (log.js), база со
// схемой и миграциями (db.js), сертификат и HTTPS (tls.js), ограничение попыток входа (rateLimit.js).

const express = require('express');
const { WebSocketServer } = require('ws');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const https = require('https'); // только чтобы сказать при запуске, по https ли работаем (сам TLS — lib/tls.js)
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { openDatabase } = require('./lib/db');
const { createTls } = require('./lib/tls');
const { createRateLimits } = require('./lib/rateLimit');
const { createReleases } = require('./lib/releases');
const { createLogger, dayStamp, parseLogLine, LOG_VIEW_LIMIT } = require('./lib/log');
const { sanitizeHtml, htmlToText, hasFormatting } = require('./lib/richtext');
const { createMetrics, hourSummary } = require('./lib/metrics');
const { startPhonebook } = require('./lib/phonebook');
// Нагрузка: что и сколько проходит через сервер (раздел «Нагрузка» панели, сводка в журнал раз в час).
const metrics = createMetrics();

// 3103, а не 3000: «Искра» стоит на одной машине с платформой, и 3000 занят
// платформой. Тот же порт вшит в сборку клиента (desktop-client/config.js) и
// прописан у модуля в helpdesk-backend/config/modules.js — менять надо во всех
// трёх местах сразу.
const PORT = process.env.PORT || 3103;
const IDLE_AFTER_MS = 30 * 60 * 1000; // 30 минут бездействия = AFK (страховка на стороне сервера)

// Журналы — lib/log.js: папки месяцев, дневные файлы server-/client-.
const { logServer, logClient, logFilePath } = createLogger(path.join(__dirname, 'logs'));
const tlsModule = createTls({ baseDir: __dirname, logServer });
// Иначе процесс просто молча падает без единой строки в наших логах — эти два обработчика есть
// почти в любом node-сервисе, который планируют эксплуатировать всерьёз, а не только на своей машине.
process.on('uncaughtException', (err) => {
  logServer('ERROR', 'uncaught_exception', { message: err.message, stack: err.stack });
  process.exit(1); // состояние после неперехваченного исключения не гарантированно консистентно
});
process.on('unhandledRejection', (reason) => {
  logServer('ERROR', 'unhandled_rejection', { reason: reason instanceof Error ? reason.stack : String(reason) });
});

// ---------- База данных ----------
// Открытие, схема и миграции — lib/db.js.
const { db, transaction, getSettingRaw, setSettingRaw } = openDatabase(path.join(__dirname, 'messenger.db'), { logServer });

// ---------- Ключ подписи токенов ----------
// Раньше здесь стояло `process.env.JWT_SECRET || 'change-me-in-production'`. Строка-заглушка лежала
// в открытом репозитории, а переменную окружения на практике почти никто не выставляет — значит,
// ключ подписи был публично известен. Зная его, любой человек в сети мог сам подписать токен с
// чужим id (в том числе администратора) и получить полный доступ, вообще не зная паролей.
// Теперь: если JWT_SECRET не задан, при первом запуске генерируем случайный ключ и сохраняем его в
// базу — дальше он постоянный, отдельной настройки при развёртывании не требуется, а угадать его
// нельзя. Явно заданный JWT_SECRET по-прежнему в приоритете (удобно, если ключ хранят централизованно).
// ВНИМАНИЕ при обновлении: у тех, кто работал на прежней строке-заглушке, ключ сменится, и всем
// один раз придётся заново войти в клиент. Это ожидаемо и происходит ровно один раз.
function resolveSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  let stored = getSettingRaw('jwt_secret');
  if (!stored) {
    stored = crypto.randomBytes(48).toString('hex');
    setSettingRaw('jwt_secret', stored);
    logServer('INFO', 'jwt_secret_generated', {});
  }
  return stored;
}
const SECRET = resolveSecret();

// Старые сообщения хранили один файл в отдельных колонках (file_url/file_name/file_size), новые —
// произвольное количество файлов в files_json. Приводим и то, и другое к единому виду files[].
// Админ может удалить файл с диска через веб-панель, не трогая саму историю переписки (см.
// DELETE /api/admin/files/:diskName ниже) — сообщение остаётся, но ссылка в нём мертва. exists
// помечает такие файлы, чтобы клиент показал "файл удалён", а не сломанную/вечно грузящуюся карточку.
// Цитата удалённого сообщения (ответ на то, что отправитель потом удалил): снимок reply_snapshot хранит
// его текст, и без этой проверки текст оставался виден участникам в каждом ответе на него — удаление
// «у собеседника пропадает» выходило неполным (2026-10-23). Участникам — без текста, с пометкой
// deleted: клиент пишет «Сообщение удалено». Администратору («Переписки» веб-панели) — текст остаётся,
// как и у самих удалённых сообщений там. Один запрос по первичному ключу на сообщение с ответом.
const getReplyTargetDeleted = db.prepare('SELECT deleted_at FROM messages WHERE id = ?');
function normalizeRow(row) { return normalizeRowFor(row, false); }
function normalizeAdminRow(row) { return normalizeRowFor(row, true); }
function normalizeRowFor(row, admin) {
  if (!row) return row;
  const { file_url, file_name, file_size, files_json, reply_to_id, reply_snapshot, ...rest } = row;
  let files = [];
  if (files_json) {
    try { files = JSON.parse(files_json); } catch { files = []; }
  } else if (file_url) {
    files = [{ url: file_url, name: file_name, size: file_size }];
  }
  // Имя — настоящее, под которым файл загрузили (см. uploadedName): в сообщениях, отправленных до
  // этой проверки, оно могло быть выбрано отправителем, и карточка показывала бы не то, что скачается.
  files = files.map((f) => ({ ...f, name: uploadedName(diskNameFromUrl(f.url)) || f.name, exists: fileExistsForUrl(f.url) }));
  // reply_to_id/reply_snapshot есть только у messages (не у broadcasts, для них оба всегда undefined
  // и reply останется null) — снимок текста/автора сделан сервером в момент ответа (см. миграцию
  // выше), поэтому цитата не зависит от того, загружена ли сейчас страница с самим оригиналом.
  let reply = null;
  if (reply_snapshot) {
    try { reply = { id: reply_to_id, ...JSON.parse(reply_snapshot) }; } catch { reply = null; }
  }
  if (reply && reply_to_id) {
    const target = getReplyTargetDeleted.get(reply_to_id);
    if (target && target.deleted_at) {
      reply.deleted = true;
      if (!admin) delete reply.text;
    }
  }
  return { ...rest, files, reply };
}
// Список файлов, лежащих сейчас в uploads. Раньше на каждый файл в каждом сообщении делался
// отдельный fs.existsSync — на странице истории в 200 сообщений это сотни синхронных обращений к
// диску, и все они блокируют единственный поток, в котором сервер обслуживает вообще всех. Одного
// чтения каталога хватает на все файлы запроса; короткий срок жизни кэша нужен только чтобы
// удаление файла из веб-панели отражалось практически сразу.
const UPLOADS_CACHE_MS = 2000;
let uploadsCache = { names: null, at: 0 };
function uploadedFileNames() {
  const now = Date.now();
  if (!uploadsCache.names || now - uploadsCache.at > UPLOADS_CACHE_MS) {
    try { uploadsCache = { names: new Set(fs.readdirSync(uploadsDir)), at: now }; }
    catch { uploadsCache = { names: new Set(), at: now }; }
  }
  return uploadsCache.names;
}
function invalidateUploadsCache() { uploadsCache = { names: null, at: 0 }; }
function fileExistsForUrl(url) {
  const diskName = String(url || '').split('/').pop();
  return !!diskName && uploadedFileNames().has(diskName);
}

// ---------- Право на файл ----------
// Файл доступен тому, кто его загрузил, и тем, кто может прочитать сообщение или объявление, в
// котором он лежит. Администратор видит всё — он и так читает любую переписку из веб-панели.
//
// Проверка нужна в двух местах, и второе важнее, чем кажется: список файлов в сообщении присылает
// клиент. Если бы при отправке брали любой url, достаточно было бы отправить самому себе сообщение
// с чужим файлом — и право «файл лежит в моём сообщении» появилось бы из ничего. Поэтому при
// отправке файлы проходят ту же проверку (normalizeIncomingFiles ниже): переслать можно только то,
// что уже доступно.

// Имя файла на диске из url вида /uploads/<имя>. Всё прочее — не наш файл.
function diskNameFromUrl(url) {
  const m = /^\/uploads\/([^/\\?#]+)$/.exec(String(url || ''));
  return m ? m[1] : null;
}

const insertUpload = db.prepare('INSERT OR IGNORE INTO uploads (disk_name, user_id, created_at) VALUES (?, ?, ?)');
const uploadOwner = db.prepare('SELECT user_id FROM uploads WHERE disk_name = ?');
// instr, а не LIKE: в имени файла бывают % и _, которые LIKE понял бы как шаблон. Внутри files_json
// url записан строкой JSON — с кавычками по краям, поэтому ищем его вместе с ними: так имя «a.txt»
// не совпадёт с «1a.txt». Индекса по файлам нет, запрос перебирает сообщения с вложениями, но зовут
// его только при скачивании и при отправке файла — не на каждый запрос истории.
const messagesWithFile = db.prepare(`
  SELECT from_id, to_id, room FROM messages
  WHERE (files_json IS NOT NULL AND instr(files_json, @quoted) > 0) OR file_url = @url
`);
const broadcastsWithFile = db.prepare(`
  SELECT from_id, department_id FROM broadcasts
  WHERE files_json IS NOT NULL AND instr(files_json, @quoted) > 0
`);

// Может ли человек прочитать это сообщение: комната — по правилам комнаты, личное — только его
// участники.
function canReadMessage(user, m) {
  if (m.room) return canReadRoom(user, m.room);
  return m.from_id === user.id || m.to_id === user.id;
}

function canAccessFile(user, diskName) {
  if (user.can_admin) return true;
  const owner = uploadOwner.get(diskName);
  if (owner && owner.user_id === user.id) return true;
  const url = `/uploads/${diskName}`;
  const quoted = JSON.stringify(url);
  if (messagesWithFile.all({ quoted, url }).some((m) => canReadMessage(user, m))) return true;
  return broadcastsWithFile.all({ quoted }).some((b) =>
    b.department_id === null || b.from_id === user.id || !!isDepartmentMember.get(user.id, b.department_id));
}

// Список файлов, пришедший от клиента (в сообщении или в рассылке) — приводим к безопасному виду:
// только объекты с url, не больше 20 штук, все поля обрезаны по длине и приведены к нужному типу.
// Раньше это было продублировано в двух местах слово в слово.
//
// Файлы, на которые у отправителя нет права, молча отбрасываются (см. «Право на файл» выше), как и
// url не вида /uploads/<имя> — клиент других не присылает, а чужая ссылка в карточке файла
// выглядела бы вложением с нашего сервера.
function normalizeIncomingFiles(rawFiles, user) {
  if (!Array.isArray(rawFiles)) return [];
  return rawFiles.slice(0, 20)
    .filter((f) => f && typeof f === 'object' && typeof f.url === 'string' && f.url)
    .map((f) => ({
      url: f.url.slice(0, 300),
      // Имя — то, под которым файл загрузили (см. uploadedName), а не присланное клиентом.
      name: uploadedName(diskNameFromUrl(f.url.slice(0, 300)))
        || (typeof f.name === 'string' && f.name ? f.name : 'файл').slice(0, 200),
      size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0,
    }))
    .filter((f) => {
      const diskName = diskNameFromUrl(f.url);
      return diskName !== null && canAccessFile(user, diskName);
    });
}

// Реакции — отдельным батч-запросом по набору id (а не JOIN в каждый history-запрос: их SQL и
// так довольно длинный, а групповая агрегация через GROUP_CONCAT усложнила бы normalizeRow).
// json_each — встроенная в SQLite (JSON1, есть в SQLite, встроенном в Node) функция "развернуть
// JSON-массив в строки", позволяет передать произвольный список id одним параметром.
const reactionsForMessages = db.prepare(`
  SELECT message_id, emoji, user_id FROM message_reactions WHERE message_id IN (SELECT value FROM json_each(?))
`);
function attachReactions(rows) {
  if (!rows.length) return rows;
  const byMsg = new Map();
  for (const r of reactionsForMessages.all(JSON.stringify(rows.map((r) => r.id)))) {
    if (!byMsg.has(r.message_id)) byMsg.set(r.message_id, new Map());
    const byEmoji = byMsg.get(r.message_id);
    if (!byEmoji.has(r.emoji)) byEmoji.set(r.emoji, []);
    byEmoji.get(r.emoji).push(r.user_id);
  }
  return rows.map((row) => ({
    ...row,
    reactions: byMsg.has(row.id) ? [...byMsg.get(row.id)].map(([emoji, userIds]) => ({ emoji, userIds })) : [],
  }));
}

const insertUser = db.prepare('INSERT INTO users (username, password_hash, display_name, can_broadcast, can_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const getUserByName = db.prepare('SELECT * FROM users WHERE username = ?');
// Права регулируются только персонально — на пользователе, без наследования от отдела (раньше можно
// было выдать право сразу всему отделу; отказались от этого в пользу простоты — только "Пользователи").
const getUserById = db.prepare('SELECT id, username, display_name, department_id, can_broadcast, can_admin FROM users WHERE id = ?');
const countUsers = db.prepare('SELECT COUNT(*) AS c FROM users');
const listUsersFullStmt = db.prepare(`
  SELECT u.id, u.username, u.display_name, u.can_broadcast, u.can_admin, u.version
  FROM users u ORDER BY u.display_name
`);
const listUsersBasicStmt = db.prepare(`
  SELECT u.id, u.username, u.display_name FROM users u ORDER BY u.display_name
`);
// Отделы каждого сотрудника одним запросом на всех, а не подзапросом на строку: список людей
// отдаётся целиком и часто (ростер опрашивает его раз в 20 секунд), и N+1 запросов здесь ни к чему.
const listAllUserDepartments = db.prepare(`
  SELECT ud.user_id, d.id, d.name
  FROM user_departments ud JOIN departments d ON d.id = ud.department_id
  ORDER BY d.sort_order, d.id
`);
function departmentsByUser() {
  const map = new Map();
  for (const row of listAllUserDepartments.all()) {
    if (!map.has(row.user_id)) map.set(row.user_id, []);
    map.get(row.user_id).push({ id: row.id, name: row.name });
  }
  return map;
}
// departments — массив; поле department (первый отдел строкой) оставлено для совместимости со
// старыми сборками клиента, которые ещё не знают про несколько отделов.
function withDepartments(rows) {
  const map = departmentsByUser();
  return rows.map((u) => {
    const departments = map.get(u.id) || [];
    return { ...u, departments, department: departments.length ? departments[0].name : null };
  });
}
const listUsersFull = { all: () => withDepartments(listUsersFullStmt.all()) };
const listUsersBasic = { all: () => withDepartments(listUsersBasicStmt.all()) };
const listDepartmentsOfUser = db.prepare(`
  SELECT d.id, d.name FROM user_departments ud JOIN departments d ON d.id = ud.department_id
  WHERE ud.user_id = ? ORDER BY d.sort_order, d.id
`);
const listUserIdsInDepartment = db.prepare('SELECT user_id FROM user_departments WHERE department_id = ?');
const updateUserCaps = db.prepare('UPDATE users SET can_broadcast = ?, can_admin = ? WHERE id = ?');
const clearUserDepartments = db.prepare('DELETE FROM user_departments WHERE user_id = ?');
const linkUserDepartment = db.prepare('INSERT OR IGNORE INTO user_departments (user_id, department_id) VALUES (?, ?)');
const updateUserDept = db.prepare('UPDATE users SET department_id = ? WHERE id = ?');
// Единственное место, где меняется состав отделов сотрудника. Транзакция — чтобы человек ни на
// мгновение не оказался вообще без отделов, если запрос оборвётся на середине.
const setUserDepartments = transaction((userId, ids) => {
  const valid = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  clearUserDepartments.run(userId);
  for (const id of valid) linkUserDepartment.run(userId, id);
  // users.department_id больше ни на что не влияет, но пусть остаётся осмысленной: держим в ней
  // первый отдел, а не устаревшее значение с прошлого раза.
  updateUserDept.run(valid.length ? valid[0] : null, userId);
});
const updateUserPassword = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?');
const updateDisplayName = db.prepare('UPDATE users SET display_name = ? WHERE id = ?');
const updateUsername = db.prepare('UPDATE users SET username = ? WHERE id = ?');
const bumpUserVersion = db.prepare('UPDATE users SET version = version + 1 WHERE id = ?');
const deleteUserStmt = db.prepare('DELETE FROM users WHERE id = ?');

const listDepartments = db.prepare('SELECT * FROM departments ORDER BY sort_order, id');
const insertDepartment = db.prepare('INSERT INTO departments (name, sort_order) VALUES (?, ?)');
const updateDepartmentStmt = db.prepare('UPDATE departments SET name = ? WHERE id = ?');
const setDepartmentOrder = db.prepare('UPDATE departments SET sort_order = ? WHERE id = ?');
const deleteDepartmentStmt = db.prepare('DELETE FROM departments WHERE id = ?');

// ---------- Группы ----------
// room = 'group:<id>' (см. схему выше) — эти две функции — единственное место, где нужно знать
// формат строки, всё остальное работает с числовым groupId.
function isGroupRoom(room) { return typeof room === 'string' && room.startsWith('group:'); }
function groupIdFromRoom(room) { return Number(room.slice('group:'.length)); }

const insertGroup = db.prepare('INSERT INTO groups (name, created_by, created_at) VALUES (?, ?, ?)');
const getGroup = db.prepare('SELECT * FROM groups WHERE id = ?');
const renameGroupStmt = db.prepare('UPDATE groups SET name = ? WHERE id = ?');
const deleteGroupStmt = db.prepare('DELETE FROM groups WHERE id = ?');
const listGroupsForUser = db.prepare(`
  SELECT g.id, g.name, g.created_by, g.created_at,
         (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS member_count -- число у группы в списке клиента
  FROM groups g JOIN group_members gm ON gm.group_id = g.id
  WHERE gm.user_id = ?
  ORDER BY g.name
`);
const listGroupMembers = db.prepare(`
  SELECT u.id, u.username, u.display_name
  FROM group_members gm JOIN users u ON u.id = gm.user_id
  WHERE gm.group_id = ? ORDER BY u.display_name
`);
const listGroupMemberIds = db.prepare('SELECT user_id FROM group_members WHERE group_id = ?');
const isGroupMemberStmt = db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?');
const addGroupMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, added_at) VALUES (?, ?, ?)');
const removeGroupMember = db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?');
const deleteGroupMembersStmt = db.prepare('DELETE FROM group_members WHERE group_id = ?');
const countGroupMembers = db.prepare('SELECT COUNT(*) c FROM group_members WHERE group_id = ?');
const listUserGroupIds = db.prepare('SELECT group_id FROM group_members WHERE user_id = ?');
const removeUserFromGroups = db.prepare('DELETE FROM group_members WHERE user_id = ?');

function groupMemberIds(groupId) { return listGroupMemberIds.all(groupId).map((r) => r.user_id); }
// В группу — только существующие сотрудники: внешние ключи в SQLite выключены, и любое число из
// запроса раньше оседало в group_members «призраком» — завышало число участников в списке групп и
// не давало группе удалиться, когда живых участников в ней не осталось.
function existingUserIds(ids) { return ids.filter((uid) => getUserById.get(uid)); }
// Группа без единого участника никому не видна (listGroupsForUser требует членства) — удаляем саму
// запись. Историю переписки не трогаем, как и при удалении пользователя или отдела.
function dropGroupIfEmpty(groupId) {
  if (countGroupMembers.get(groupId).c === 0) { deleteGroupMembersStmt.run(groupId); deleteGroupStmt.run(groupId); }
}

// «Призраки», накопившиеся до исправления (участники — удалённые сотрудники), убираются при запуске;
// группы, где после этого никого не осталось, — тоже. Повторный запуск ничего не находит.
{
  const ghosts = db.prepare('DELETE FROM group_members WHERE user_id NOT IN (SELECT id FROM users)').run().changes;
  const empty = db.prepare('DELETE FROM groups WHERE id NOT IN (SELECT group_id FROM group_members)').run().changes;
  if (ghosts || empty) logServer('INFO', 'group_ghosts_removed', { members: ghosts, groups: empty });
}
// Управлять группой (переименовать, добавить/убрать участников, удалить) может тот, кто её создал,
// или любой администратор сайта — так группа не "осиротеет" безвозвратно, если создатель уйдёт из
// неё или уволится. Обычный участник может только написать в группу и сам из неё выйти.
function canManageGroup(user, group) { return group.created_by === user.id || !!user.can_admin; }

// Право проверяется по уже эффективному значению req.user, которое auth() перечитывает из базы
// на каждый запрос — смена права действует сразу, без перелогина.
function requireCapability(cap) {
  return (req, res, next) => {
    if (!req.user[cap]) return res.status(403).json({ error: 'Недостаточно прав' });
    next();
  };
}

const insertMessage = db.prepare('INSERT INTO messages (from_id, room, to_id, text, files_json, created_at, reply_to_id, reply_snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
// Удалённые (deleted_at) для ответа, реакции и правки — как несуществующие: участникам их больше не видно.
const getMessageForReply = db.prepare('SELECT id, from_id, to_id, room, text FROM messages WHERE id = ? AND deleted_at IS NULL');
// Реакции — WS-обработчик 'react' ниже: чей маршрут (комната/личка) у сообщения, узнаём отдельным
// запросом, чтобы разослать обновление тем же адресатам, что и само сообщение.
const getMessageRoute = db.prepare('SELECT id, from_id, to_id, room FROM messages WHERE id = ? AND deleted_at IS NULL');
// Правка своего сообщения (WS 'edit'): files_json — чтобы сообщение с файлами можно было оставить без текста.
const getMessageForEdit = db.prepare('SELECT id, from_id, to_id, room, files_json, file_url FROM messages WHERE id = ? AND deleted_at IS NULL');
const updateMessageText = db.prepare('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?');
// Удаление своего сообщения (WS 'delete'): read_at — было ли личное сообщение ещё не прочитано (тогда у
// получателя убавляется счётчик непрочитанных).
const getMessageForDelete = db.prepare('SELECT id, from_id, to_id, room, read_at FROM messages WHERE id = ? AND deleted_at IS NULL');
const markMessageDeleted = db.prepare('UPDATE messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL');
const getUserReactionOnMessage = db.prepare('SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ?');
const deleteReaction = db.prepare('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?');
const upsertReaction = db.prepare(`
  INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at
`);

// История комнаты: по умолчанию (без фильтров) — последние 200; с since/until — диапазон дат; с q — поиск по тексту
// before — курсор постраничной подгрузки (id сообщения, "строго раньше которого" искать): при первой
// загрузке клиент шлёт BEFORE_ID_MAX (см. ниже), дальше — id самого старого уже полученного сообщения.
// Если вернулась полная страница (HISTORY_PAGE_SIZE строк) — клиент считает, что дальше может быть
// ещё, и предлагает "Показать ещё"/подгружает при прокрутке вверх; иначе это был последний кусок.
const HISTORY_PAGE_SIZE = 200;
const roomHistoryAll = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE m.room = ? AND m.id < ? AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
const roomHistoryRange = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE m.room = ? AND m.created_at >= ? AND m.created_at < ? AND m.deleted_at IS NULL ORDER BY m.id ASC
`);
const roomHistorySearch = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE m.room = ? AND m.id < ? AND m.deleted_at IS NULL AND lower_ru(m.text) LIKE '%' || lower_ru(?) || '%' ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
const roomHistoryDays = db.prepare(`
  SELECT strftime('%Y-%m-%d', datetime(m.created_at/1000, 'unixepoch', ?)) AS day, COUNT(*) AS count
  FROM messages m WHERE m.room = ? AND m.deleted_at IS NULL GROUP BY day ORDER BY day DESC
`);

const dmHistoryAll = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.to_id, m.read_at, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?)) AND m.id < ? AND m.deleted_at IS NULL
  ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
const dmHistoryRange = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.to_id, m.read_at, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?)) AND m.created_at >= ? AND m.created_at < ? AND m.deleted_at IS NULL
  ORDER BY m.id ASC
`);
const dmHistorySearch = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.to_id, m.read_at, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?)) AND m.id < ? AND m.deleted_at IS NULL AND lower_ru(m.text) LIKE '%' || lower_ru(?) || '%'
  ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
// Отмечаем прочитанными сообщения ОТ peer КО мне (to_id = я), полученные не позже upTo — тем же
// сигналом, что и разделитель "Новые сообщения" в чате (клик/скролл), а не просто открытием окна.
const markDmRead = db.prepare(`
  UPDATE messages SET read_at = ?
  WHERE from_id = ? AND to_id = ? AND read_at IS NULL AND created_at <= ?
`);
const unreadDmCounts = db.prepare(`
  SELECT from_id, COUNT(*) AS c FROM messages WHERE to_id = ? AND read_at IS NULL AND deleted_at IS NULL GROUP BY from_id
`);
// Список «Чаты» в клиенте (GET /api/conversations): последнее сообщение каждой личной переписки
// пользователя и каждой его группы. Собеседник — «другой» в паре (с самим собой — он же).
const recentDmLast = db.prepare(`
  SELECT m.id, m.from_id, m.to_id, m.text, m.file_name, m.files_json, m.created_at,
         CASE WHEN m.from_id = ? THEN m.to_id ELSE m.from_id END AS peer
  FROM messages m
  WHERE m.id IN (
    SELECT MAX(id) FROM messages
    WHERE (from_id = ? OR to_id = ?) AND to_id IS NOT NULL AND deleted_at IS NULL
    GROUP BY CASE WHEN from_id = ? THEN to_id ELSE from_id END)
`);
// unread — чужие сообщения группы новее прочитанного (group_reads); не читал ни разу — новее вступления в
// группу, но не раньше появления счётчика (:since), чтобы при обновлении вся история не стала «непрочитанной».
const recentGroupLast = db.prepare(`
  SELECT g.id, g.name, g.created_at, m.id AS msg_id, m.from_id, m.text, m.file_name, m.files_json,
         m.created_at AS msg_at, u.display_name AS from_user,
         (SELECT COUNT(*) FROM messages mm WHERE mm.room = 'group:' || g.id AND mm.deleted_at IS NULL AND mm.from_id != :me
            AND mm.created_at > COALESCE(gr.read_ts, MAX(gm.added_at, :since))) AS unread
  FROM groups g JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = :me
  LEFT JOIN group_reads gr ON gr.user_id = :me AND gr.group_id = g.id
  LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE room = 'group:' || g.id AND deleted_at IS NULL)
  LEFT JOIN users u ON u.id = m.from_id
`);
const markGroupRead = db.prepare(`
  INSERT INTO group_reads (user_id, group_id, read_ts) VALUES (?, ?, ?)
  ON CONFLICT (user_id, group_id) DO UPDATE SET read_ts = MAX(read_ts, excluded.read_ts)
`);
// С какого момента считать непрочитанное в группах тем, кто их ещё ни разу не открывал (см. recentGroupLast).
if (!getSettingRaw('group_reads_since')) setSettingRaw('group_reads_since', String(Date.now()));
const GROUP_READS_SINCE = Number(getSettingRaw('group_reads_since')) || 0;
const dmHistoryDays = db.prepare(`
  SELECT strftime('%Y-%m-%d', datetime(m.created_at/1000, 'unixepoch', ?)) AS day, COUNT(*) AS count
  FROM messages m WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?)) AND m.deleted_at IS NULL GROUP BY day ORDER BY day DESC
`);
// Для «Переписок» веб-панели — вместе с удалёнными: администратор видит их с пометкой «удалено».
const adminRoomHistory = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, m.deleted_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE m.room = ? AND m.id < ? ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
const adminDmHistory = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.to_id, m.read_at, m.file_url, m.file_name, m.file_size, m.files_json, m.reply_to_id, m.reply_snapshot, m.edited_at, m.deleted_at, u.display_name AS from_user
  FROM messages m JOIN users u ON u.id = m.from_id
  WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?)) AND m.id < ?
  ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);

const insertBroadcast = db.prepare('INSERT INTO broadcasts (from_id, text, html, files_json, department_id, as_department_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
// Какие объявления попадают в выборку. @department = NULL — обычная лента: объявления всей
// организации плюс сообщения отделов, в которых человек состоит. @department = число — лента
// одного отдела (окно "Сообщение отделу"); право её видеть проверяется в маршруте.
// Список отделов параметром не передаём — база и так его знает, а подставлять список переменной
// длины в IN (...) пришлось бы динамическим SQL.
// @all = 1 — вообще без ограничений: это веб-панель администратора, которая по своей задаче видит
// всю переписку организации (см. раздел "Чего здесь нет" в README сервера).
const BROADCAST_SCOPE = `(
  @all = 1
  OR (@department IS NULL AND (
    b.department_id IS NULL
    OR b.from_id = @viewer          -- своё написанное человек видит всегда, даже если писал в чужой отдел
    OR b.department_id IN (SELECT department_id FROM user_departments WHERE user_id = @viewer)
  ))
  OR (@department IS NOT NULL AND b.department_id = @department)
)`;
const BROADCAST_COLUMNS = `b.id, b.from_id, b.text, b.html, b.created_at, b.edited_at, b.files_json, b.department_id, d.name AS department, u.display_name AS from_user, b.as_department_id, sd.name AS as_department`;
const BROADCAST_FROM = `FROM broadcasts b JOIN users u ON u.id = b.from_id LEFT JOIN departments d ON d.id = b.department_id LEFT JOIN departments sd ON sd.id = b.as_department_id`;

// Объявление «от имени отдела» (as_department_id): подписью — отдел, автор не виден. from_user
// подменяем названием отдела — так подпись верна и у клиентов, которые про это поле не знают. from_id
// оставляем только самому автору (по нему его окно даёт исправить объявление): по номеру любой клиент
// нашёл бы имя в списке сотрудников. Панель администратора (all) видит настоящего автора.
function presentBroadcast(row, viewerId, all) {
  if (!row || !row.as_department_id) return row;
  if (all) return row;
  return { ...row, from_user: row.as_department || 'Отдел', from_id: row.from_id === viewerId ? row.from_id : null };
}

const recentBroadcasts = db.prepare(`
  SELECT ${BROADCAST_COLUMNS} ${BROADCAST_FROM}
  WHERE ${BROADCAST_SCOPE}
  ORDER BY b.id DESC LIMIT 50
`);
// LIMIT 300 + вложенный DESC/ASC: без ограничения тяжёлый день (например, стресс-тест рассылок)
// отдавал бы клиенту весь день целиком — сотни DOM-узлов с карточками файлов в ленте окна рассылок
// ощутимо замедляют рендер на слабых машинах. Берём последние 300 (внутренний DESC), но отдаём в
// привычном хронологическом порядке (внешний ASC), чтобы клиент, как и раньше, не пересортировывал.
const broadcastsRange = db.prepare(`
  SELECT * FROM (
    SELECT ${BROADCAST_COLUMNS} ${BROADCAST_FROM}
    WHERE b.created_at >= @since AND b.created_at < @until AND ${BROADCAST_SCOPE} ORDER BY b.id DESC LIMIT 300
  ) ORDER BY id ASC
`);
const broadcastsSearch = db.prepare(`
  SELECT ${BROADCAST_COLUMNS} ${BROADCAST_FROM}
  WHERE lower_ru(b.text) LIKE '%' || lower_ru(@q) || '%' AND ${BROADCAST_SCOPE} ORDER BY b.id DESC LIMIT 200
`);
const broadcastsDays = db.prepare(`
  SELECT strftime('%Y-%m-%d', datetime(b.created_at/1000, 'unixepoch', @tz)) AS day, COUNT(*) AS count
  ${BROADCAST_FROM} WHERE ${BROADCAST_SCOPE} GROUP BY day ORDER BY day DESC
`);
const isDepartmentMember = db.prepare('SELECT 1 FROM user_departments WHERE user_id = ? AND department_id = ?');
const getDepartment = db.prepare('SELECT id, name FROM departments WHERE id = ?');

const messagesCount = db.prepare('SELECT COUNT(*) AS c FROM messages');
const departmentsCount = db.prepare('SELECT COUNT(*) AS c FROM departments');

// ---------- HTTP API ----------
const app = express();
// Учёт каждого HTTP-запроса для раздела «Нагрузка» — первым, чтобы видеть и статику, и раздачу
// обновлений. Считается по закрытию ответа ('close' — и при обрыве скачивания посередине). Размеры —
// по заголовкам Content-Length: у потоковых ответов без него трафик не учтётся, но таких у нас нет.
// Клиент — сотрудник, если запрос был со входом, иначе адрес (так видно, кто качает обновления).
// Кто качает без входа — это задание обновления на машине сотрудника (работает от имени системы,
// входа в «Искру» у него нет). Чтобы в «Нагрузке» был виден ПК, а не только адрес: задание 1.0.30+
// само называет себя заголовком X-Iskra-Host, а для прежних версий имя узнаём по адресу через DNS
// (обратная запись домена). Поиск — в фоне, с запасом на сутки; до ответа строка подписана адресом.
const dns = require('dns');
const HOST_BY_IP_TTL_MS = 24 * 60 * 60 * 1000;
const hostByIp = new Map(); // ip → { name, at }
function lookupHostName(ip) {
  const c = hostByIp.get(ip);
  if (c && Date.now() - c.at < HOST_BY_IP_TTL_MS) return;
  if (hostByIp.size > 5000) hostByIp.clear(); // защита от разрастания: адресов в сети столько не бывает
  hostByIp.set(ip, { name: c ? c.name : null, at: Date.now() });
  try {
    dns.reverse(ip, (err, names) => {
      if (!err && names && names[0]) hostByIp.set(ip, { name: names[0].split('.')[0].toUpperCase(), at: Date.now() });
    });
  } catch { /* не адрес — подпишем адресом */ }
}
function anonymousClientLabel(req, ip) {
  const hinted = String(req.headers['x-iskra-host'] || '').trim();
  if (/^[A-Za-z0-9._-]{1,63}$/.test(hinted)) return `ПК ${hinted.toUpperCase()}`;
  const c = hostByIp.get(ip);
  return c && c.name ? `ПК ${c.name}` : `адрес ${ip}`;
}
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  const reqIp = String(req.ip || '').replace(/^::ffff:/, '');
  if (!req.headers.authorization && !req.headers['x-iskra-host']) lookupHostName(reqIp);
  res.once('close', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const ip = String(req.ip || '').replace(/^::ffff:/, '');
    metrics.http({
      method: req.method,
      url: req.originalUrl || req.url,
      status: res.statusCode,
      bytesIn: Number(req.headers['content-length']) || 0,
      bytesOut: Number(res.getHeader('content-length')) || 0,
      ms,
      clientKey: req.user ? (req.user.display_name || req.user.username) : anonymousClientLabel(req, ip),
    });
  });
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Файлы обновлений клиента ----------
// Клиент сам проверяет наличие новой версии и качает её отсюда (см. electron-updater в main.js
// десктоп-клиента). Отдельный сервер под это не нужен — у нас уже есть доступ ко всем машинам.
// Внутри — по папке на каждую сборку: updates/win7/ и updates/win10/. Раскладывать их обязательно
// раздельно: сборка для Windows 10 несёт Electron, который на Windows 7 просто не запускается,
// и клиент, скачавший чужое обновление, перестанет открываться.
// В каждой папке лежит то, что положил electron-builder: сам .exe и latest.yml с версией и
// контрольной суммой. Namespace без авторизации намеренно — это установочные файлы, не секрет,
// а клиенту на этапе обновления может быть уже нечем предъявить токен.
const updatesDir = path.join(__dirname, 'updates');
if (!fs.existsSync(updatesDir)) fs.mkdirSync(updatesDir, { recursive: true });
// dotfiles: 'deny' — ничего с точкой в имени (ни файлов, ни папок) наружу: по умолчанию express.static
// прячет только файлы с точкой, а папку «.что-то» раздаёт.
app.use('/updates', express.static(updatesDir, { dotfiles: 'deny' }));

// Разрешаем запросы от десктоп-клиента (Electron грузит страницы с file://)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  // If-None-Match — для условных GET /api/users и /api/departments (см. ниже); без явного
  // разрешения браузер блокирует сам заголовок в запросе (не safelisted), а ETag в ответе —
  // без Expose-Headers JS не может прочитать его через response.headers.get('ETag'), даже
  // если заголовок реально пришёл по сети.
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, If-None-Match');
  res.header('Access-Control-Expose-Headers', 'ETag');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ---------- Вход по токену ----------
// Токен входа живёт 30 дней (клиент на рабочем месте не должен спрашивать пароль каждое утро), но
// отзывается раньше: при удалении сотрудника (нет строки в базе) и при смене пароля администратором
// (растёт session_gen, см. миграцию users выше). Токен на скачивание файла (purpose: 'download')
// входом не является.
const getSessionGen = db.prepare('SELECT session_gen FROM users WHERE id = ?');
const bumpSessionGen = db.prepare('UPDATE users SET session_gen = session_gen + 1 WHERE id = ?');

function issueToken(userId) {
  const { session_gen: sg } = getSessionGen.get(userId);
  return jwt.sign({ id: userId, sg }, SECRET, { expiresIn: '30d' });
}

// Пользователь по токену входа или null. Права всегда свежие из базы, а не из токена.
function userFromToken(token) {
  let payload;
  try { payload = jwt.verify(token, SECRET); } catch { return null; }
  if (payload.purpose !== undefined || !Number.isInteger(payload.id)) return null;
  const row = getSessionGen.get(payload.id);
  if (!row || row.session_gen !== (payload.sg || 0)) return null;
  return getUserById.get(payload.id) || null;
}

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const user = userFromToken(token);
  if (!user) return res.status(401).json({ error: 'Не авторизован' });
  req.user = user;
  next();
}

// ---------- Файлы ----------
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

// Жёсткий потолок на express.raw() ниже — не то, что видит администратор в настройках, а абсолютная
// граница, которую body-parser никогда не превысит, даже если кто-то подделает Content-Length или
// настройка "макс. размер" из app_settings ещё не подгружена. Сам действующий лимит — динамический,
// хранится в app_settings (см. getUploadSettings) и меняется из веб-панели без перезапуска сервера.
const UPLOAD_HARD_CEILING_MB = 1024;
const DEFAULT_MAX_UPLOAD_MB = 50;
// Расширения, которые Windows исполняет одним двойным кликом (или через известный интерпретатор,
// как .ps1/.vbs/.js) — список по умолчанию для режима "запрещённые": для организационного
// мессенджера риск, что кто-то по ошибке (или обманом) запустит присланный "документ.exe",
// перевешивает удобство прислать исполняемый файл напрямую в переписке. Администратор может
// заменить и список, и режим (запрещённые/разрешённые) из веб-панели — см. /api/admin/upload-settings.
const DEFAULT_BLOCKED_EXTENSIONS = [
  'exe', 'bat', 'cmd', 'com', 'scr', 'msi', 'msp', 'msc',
  'ps1', 'ps1xml', 'psc1', 'psd1', 'psm1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'cpl', 'reg', 'lnk', 'inf', 'gadget', 'application', 'jar',
];
function getUploadSettings() {
  const mode = getSettingRaw('upload_ext_mode') === 'allow' ? 'allow' : 'block';
  const extRaw = getSettingRaw('upload_ext_list');
  const extensions = extRaw !== null
    ? extRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_BLOCKED_EXTENSIONS.slice();
  const maxMb = Math.min(Number(getSettingRaw('upload_max_mb')) || DEFAULT_MAX_UPLOAD_MB, UPLOAD_HARD_CEILING_MB);
  return { mode, extensions, maxMb };
}
// Имя файла, как его сохраняем и показываем: без символов, запрещённых в именах Windows, и без
// точек и пробелов в конце — Windows их отбрасывает, и «программа.exe.» сохранялась бы как
// «программа.exe», проскочив проверку расширения.
function cleanUploadName(raw) {
  return String(raw || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 150) || 'file';
}
// Имя, под которым файл загрузили, — из имени на диске (<время>-<8 hex>-<имя>, см. /api/upload).
// Только его и показываем получателям: имя в сообщении присылает клиент отправителя, и раньше
// можно было загрузить разрешённый «отчёт.txt», а в сообщении назвать его «отчёт.exe» — получатель
// сохранял программу, хотя администратор такие файлы запретил.
function uploadedName(diskName) {
  const m = /^\d+-[0-9a-f]{8}-(.+)$/.exec(String(diskName || ''));
  return m ? m[1] : null;
}
function isUploadAllowed(name, settings) {
  const ext = cleanUploadName(name).split('.').pop().toLowerCase();
  const inList = settings.extensions.includes(ext);
  return settings.mode === 'allow' ? inList : !inList;
}

app.post('/api/upload', auth, (req, res, next) => {
  // Проверяем тип и объявленный размер ДО чтения тела запроса (имя файла и Content-Length уже
  // известны на этом этапе) — так запрещённый или слишком большой файл не занимает лишний трафик
  // и не оседает в памяти сервера зря. req._uploadMaxBytes прокидываем дальше на случай, если
  // Content-Length отсутствовал и финальную проверку придётся делать уже по факту принятого тела.
  const settings = getUploadSettings();
  req._uploadMaxBytes = settings.maxMb * 1024 * 1024;
  if (!isUploadAllowed(String(req.query.name || ''), settings)) {
    logServer('WARN', 'upload_blocked', { name: req.query.name, userId: req.user.id, ip: req.ip });
    return res.status(415).json({ error: 'Такой тип файла запрещён к отправке администратором' });
  }
  const declaredLength = Number(req.headers['content-length'] || 0);
  if (declaredLength && declaredLength > req._uploadMaxBytes) {
    return res.status(413).json({ error: `Файл больше ${settings.maxMb} МБ` });
  }
  next();
}, express.raw({ limit: `${UPLOAD_HARD_CEILING_MB}mb`, type: () => true }), (req, res) => {
  const originalName = cleanUploadName(req.query.name);
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Пустой файл' });
  if (req.body.length > req._uploadMaxBytes) {
    return res.status(413).json({ error: `Файл больше ${Math.round(req._uploadMaxBytes / 1024 / 1024)} МБ` });
  }
  const safeName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${originalName}`;
  fs.writeFileSync(path.join(uploadsDir, safeName), req.body);
  insertUpload.run(safeName, req.user.id, Date.now()); // владелец — для права на скачивание
  invalidateUploadsCache(); // иначе только что загруженный файл до 2 секунд считался бы удалённым
  res.json({ url: `/uploads/${safeName}`, name: originalName, size: req.body.length });
});
// Файл больше жёсткого потолка (см. UPLOAD_HARD_CEILING_MB) — express.raw() бросает ошибку мимо
// обработчика выше; ловим её здесь, иначе клиент получит HTML-страницу вместо JSON.
app.use('/api/upload', (err, req, res, next) => {
  if (err) return res.status(413).json({ error: `Файл больше ${UPLOAD_HARD_CEILING_MB} МБ` });
  next();
});

// Правила загрузки — любому вошедшему: клиент проверяет файл ДО отправки (запрещённый тип, размер) и
// говорит об этом сразу, а не когда файл уже пошёл на сервер (клиент 1.1.37, renderer/upload-rules.js).
// Ничего секретного: те же правила сервер и так называет в отказе.
app.get('/api/upload-rules', auth, (req, res) => {
  const { mode, extensions, maxMb } = getUploadSettings();
  res.json({ mode, extensions, maxMb });
});

// Настройки загрузки — какие расширения разрешать/запрещать и максимальный размер файла,
// администратор меняет из веб-панели (раздел "Файлы") без правки кода и перезапуска сервера.
app.get('/api/admin/upload-settings', auth, requireCapability('can_admin'), (req, res) => {
  const s = getUploadSettings();
  res.json({ ...s, hardCeilingMb: UPLOAD_HARD_CEILING_MB });
});
app.patch('/api/admin/upload-settings', auth, requireCapability('can_admin'), (req, res) => {
  const { mode, extensions, maxMb } = req.body || {};
  if (mode !== undefined) {
    if (mode !== 'block' && mode !== 'allow') return res.status(400).json({ error: 'Некорректный режим' });
    setSettingRaw('upload_ext_mode', mode);
  }
  if (extensions !== undefined) {
    const clean = String(extensions).split(/[,\s]+/).map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    setSettingRaw('upload_ext_list', clean.join(','));
  }
  if (maxMb !== undefined) {
    const n = Number(maxMb);
    if (!Number.isFinite(n) || n < 1 || n > UPLOAD_HARD_CEILING_MB) {
      return res.status(400).json({ error: `Размер должен быть от 1 до ${UPLOAD_HARD_CEILING_MB} МБ` });
    }
    setSettingRaw('upload_max_mb', String(Math.round(n)));
  }
  logServer('INFO', 'upload_settings_changed', { adminId: req.user.id, mode, extensions, maxMb });
  res.json({ ...getUploadSettings(), hardCeilingMb: UPLOAD_HARD_CEILING_MB });
});

// Короткоживущий токен на скачивание ОДНОГО конкретного файла — раньше в ?token= подставляли
// основной 30-дневный сессионный JWT, потому что обычная ссылка не может передать заголовок
// Authorization. Проблема: URL с этим токеном оседает в логах сервера/прокси (по умолчанию логируют
// query string), и утечка такого лога на весь этот срок равносильна утечке пароля. Токен здесь
// привязан к конкретному diskName (purpose:'download') и живёт минуту — этого достаточно, чтобы
// начать скачивание, а сама передача байтов уже не зависит от валидности токена.
app.get('/api/download-token', auth, (req, res) => {
  const diskName = String(req.query.path || '').split('/').pop();
  if (!diskName) return res.status(400).json({ error: 'Не указан файл' });
  if (!canAccessFile(req.user, diskName)) {
    logServer('WARN', 'download_denied', { userId: req.user.id, diskName, ip: req.ip });
    return res.status(403).json({ error: 'Нет доступа к этому файлу' });
  }
  const token = jwt.sign({ purpose: 'download', diskName }, SECRET, { expiresIn: '60s' });
  res.json({ token });
});

// На диске файл лежит под "грязным" именем (метка времени + случайный хеш — нужно для исключения
// коллизий и path traversal), поэтому явно задаём оригинальное имя через Content-Disposition —
// иначе при сохранении подставлялось бы страшное техническое имя файла. Имя берём из имени на диске
// (uploadedName), а не из ?name=: его клиент подставляет из сообщения, а в сообщениях, отправленных
// до этой правки, имя выбирал отправитель.
app.get('/uploads/:diskName', (req, res) => {
  let payload;
  try { payload = jwt.verify(req.query.token, SECRET); } catch { return res.sendStatus(401); }
  if (payload.purpose !== 'download' || payload.diskName !== req.params.diskName) return res.sendStatus(401);
  const filePath = path.join(uploadsDir, req.params.diskName);
  // Сравниваем именно каталог файла с uploadsDir, а не начало строки пути: startsWith прошёл бы и
  // для соседнего каталога с похожим именем (uploads-old и т.п.). Тот же приём, что в DELETE ниже.
  if (path.dirname(filePath) !== uploadsDir || !fs.existsSync(filePath)) return res.sendStatus(404);
  const displayName = uploadedName(req.params.diskName) || req.params.diskName;
  res.download(filePath, displayName);
});

// ---------- Rate-limiting против перебора паролей ----------
// Счётчики по IP и по логину — lib/rateLimit.js.
const { ipRateLimit, checkLoginLock, registerLoginFail, clearLoginFails } = createRateLimits({ logServer });


// Самостоятельная регистрация: кто угодно, дотянувшийся до порта сервера, заводит себе учётку и
// попадает в общую комнату и в список сотрудников. Для корпоративного мессенджера это обычно
// нежелательно — учётки должен раздавать администратор. Выключается в веб-панели (раздел
// «Сотрудники»). По умолчанию оставлена включённой, чтобы обновление не отрезало вход тем, у кого
// сейчас все так и регистрируются; рекомендация выключить — в README.
function registrationOpen() { return getSettingRaw('registration_open') !== '0'; }

// Логин — это ФИО (см. PATCH /api/admin/users/:id): любые символы, но строкой, без пробелов по
// краям и не длиннее 60 — как при переименовании. null — логин не годится.
function cleanUsername(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  return clean && clean.length <= 60 ? clean : null;
}

// Хэш несуществующего пароля: вход под несуществующим логином тратит на bcrypt столько же времени,
// сколько под настоящим, — иначе по времени ответа было видно, какие логины заведены.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

app.post('/api/register', ipRateLimit({ windowMs: 60 * 60 * 1000, max: 10 }), (req, res) => {
  if (!registrationOpen()) {
    return res.status(403).json({ error: 'Самостоятельная регистрация отключена. Обратитесь к администратору за учётной записью.' });
  }
  const { password } = req.body || {};
  const username = cleanUsername((req.body || {}).username);
  if (!username || typeof password !== 'string' || password.length < 4) {
    return res.status(400).json({ error: 'Логин и пароль (мин. 4 символа) обязательны' });
  }
  try {
    const hash = bcrypt.hashSync(password, 10);
    // Самостоятельная регистрация никогда не даёт прав — ни рассылок, ни админки. Их выдаёт
    // вручную администратор (сотруднику лично или всему его отделу), либо стартовый администратор
    // из bootstrap-admin.js создаётся отдельно, не через эту форму.
    const info = insertUser.run(username, hash, username, 0, 0, Date.now());
    invalidateUserIdsCache();
    logServer('INFO', 'register', { username, id: info.lastInsertRowid, ip: req.ip });
    res.json({ token: issueToken(info.lastInsertRowid), user: getUserById.get(info.lastInsertRowid) });
  } catch {
    res.status(409).json({ error: 'Такой логин уже занят' });
  }
});

// Проверка "тот ли это адрес и отвечает ли сервер" — без входа, до всякого пароля. Нужна клиенту:
// служебное окно смены адреса (Ctrl+Shift+S в настройках) даёт нажать "Проверить" ДО сохранения,
// вместо того чтобы перезапускаться вслепую и выяснять это уже без связи. Ничего не раскрывает:
// по этому же адресу и так отдаётся страница входа в панель.
app.get('/api/ping', (req, res) => res.json({ ok: true, app: 'iskra', secure: Boolean(req.secure) }));

// ---------- Сообщения от платформы «Центр» ----------
// Платформа присылает сюда напоминания по задачам администраторов, а «Искра» доставляет их
// личным сообщением от служебного пользователя «Центр» — так напоминание всплывает прямо на
// рабочем месте, как любое сообщение. Точка закрыта общим секретом PLATFORM_NOTIFY_TOKEN (тот же
// стоит в ISKRA_NOTIFY_TOKEN у платформы); не задан — точка выключена целиком. Проверять адрес
// отправителя бессмысленно: платформа обращается по имени сервера, а не по 127.0.0.1, и приходит
// с сетевого адреса машины.
//
// Получатель ищется по ФИО: в «Искре» логин и есть ФИО, у администратора платформы оно из домена.
// Регистр, «ё» и лишние пробелы не мешают. Не нашёлся или нашлось двое — так и отвечаем, и
// платформа кладёт причину в журнал доставок, а не теряет сообщение молча.
const PLATFORM_NOTIFY_TOKEN = process.env.PLATFORM_NOTIFY_TOKEN || '';
const SYSTEM_USER_NAME = 'Центр';
const SYSTEM_USER_SETTING = 'system_user_id';
let systemUserIdCache;
function systemUserId() {
  if (systemUserIdCache !== undefined) return systemUserIdCache;
  const stored = Number(getSettingRaw(SYSTEM_USER_SETTING));
  systemUserIdCache = stored && getUserById.get(stored) ? stored : null;
  return systemUserIdCache;
}
// Служебная учётка заводится при первом сообщении. Пароля у неё нет: '!' — не bcrypt-хэш, по нему
// не сойдётся ни один пароль, а вход под ней к тому же отвергается явно (см. /api/login).
function ensureSystemUser() {
  const existing = systemUserId();
  if (existing) return existing;
  const name = getUserByName.get(SYSTEM_USER_NAME) ? `${SYSTEM_USER_NAME} (платформа)` : SYSTEM_USER_NAME;
  const info = insertUser.run(name, '!', name, 0, 0, Date.now());
  systemUserIdCache = Number(info.lastInsertRowid);
  setSettingRaw(SYSTEM_USER_SETTING, String(systemUserIdCache));
  invalidateUserIdsCache();
  broadcastUsersChanged();
  logServer('INFO', 'system_user_created', { id: systemUserIdCache, name });
  return systemUserIdCache;
}
const normName = (v) => String(v || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
function platformTokenOk(req) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  const got = Buffer.from(m ? m[1] : '');
  const want = Buffer.from(PLATFORM_NOTIFY_TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
app.post('/api/system/notify', ipRateLimit({ windowMs: 60 * 1000, max: 600 }), (req, res) => {
  // Только латиница, цифры и знаки: секрет едет в заголовке HTTP, а там кириллица недопустима —
  // с ней платформа не смогла бы его даже отправить.
  if (PLATFORM_NOTIFY_TOKEN.length < 24 || !/^[\x21-\x7e]+$/.test(PLATFORM_NOTIFY_TOKEN)) {
    return res.status(404).json({ error: 'приём сообщений от платформы выключен: PLATFORM_NOTIFY_TOKEN не задан или не годится (нужно не короче 24 символов латиницей и цифрами)' });
  }
  if (!platformTokenOk(req)) {
    logServer('WARN', 'system_notify_denied', { ip: req.ip });
    return res.status(401).json({ error: 'секрет платформы не совпадает с PLATFORM_NOTIFY_TOKEN' });
  }
  const { to, text } = req.body || {};
  if (typeof to !== 'string' || !to.trim() || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'нужны поля to (ФИО) и text' });
  }
  const want = normName(to);
  const sysId = systemUserId();
  const matches = db.prepare('SELECT id, username, display_name FROM users').all()
    .filter((u) => u.id !== sysId && (normName(u.username) === want || normName(u.display_name) === want));
  if (!matches.length) return res.status(404).json({ error: `нет пользователя «${to.trim()}»` });
  if (matches.length > 1) return res.status(409).json({ error: `пользователей «${to.trim()}» несколько — различите их ФИО` });

  const fromId = ensureSystemUser();
  const from = getUserById.get(fromId);
  const target = matches[0];
  const body = text.slice(0, 4000).trim();
  const now = Date.now();
  const info = insertMessage.run(fromId, null, target.id, body, null, now, null, null);
  sendToUser(target.id, JSON.stringify({
    type: 'message', id: info.lastInsertRowid, to_id: target.id, from_id: fromId, from_user: from.display_name,
    text: body, files: [], created_at: now, reply: null,
  }));
  logServer('INFO', 'system_notify', { to: target.id, online: online.has(target.id) });
  res.json({ ok: true, online: online.has(target.id) });
});

// Присутствие для тех, кто пришёл не по WebSocket.
//
// Веб-панель администратора открывают через прокси платформы, а он не пробрасывает
// апгрейд до WebSocket: панель работает, а сокет не поднимается. Из-за этого
// администратор, сидящий в панели, числился «не в сети» — ни в ростере у сотрудников,
// ни в собственном списке присутствия. Здесь он отмечается обычным POST'ом раз в
// PRESENCE_HEARTBEAT_SEC секунд; отметка живёт WEB_PRESENCE_TTL_MS и гаснет сама, если
// вкладку закрыли (никакого события «закрыл вкладку» у нас нет и быть не может).
//
// Имя хоста приходит от клиента и никуда, кроме снимка присутствия, не идёт — обрезаем
// по длине, как и у WebSocket-подключений.
app.post('/api/presence/heartbeat', auth, (req, res) => {
  const hostname = String((req.body || {}).host || ADMIN_WEB_HOSTNAME).slice(0, 64);
  const known = webPresence.has(req.user.id);
  webPresence.set(req.user.id, { hostname, lastSeen: Date.now() });
  // Рассылаем только на появление: продление уже известной отметки снимок не меняет, а
  // broadcastPresence всё равно сравнивает payload и промолчит — но и стрингифай лишний.
  if (!known) broadcastPresence();
  res.json({ ok: true, ttlSec: Math.round(WEB_PRESENCE_TTL_MS / 1000) });
});

app.post('/api/login', ipRateLimit({ windowMs: 10 * 60 * 1000, max: 30 }), (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Введите логин и пароль' });
  }
  const lockedSec = checkLoginLock(username);
  if (lockedSec) {
    logServer('WARN', 'login_locked', { username, ip: req.ip, lockedSec });
    return res.status(429).json({ error: `Слишком много неверных попыток входа, повторите через ${lockedSec} сек.` });
  }
  const user = getUserByName.get(username);
  const passwordOk = bcrypt.compareSync(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk || user.id === systemUserId()) {
    registerLoginFail(username);
    logServer('WARN', 'login_failed', { username, ip: req.ip });
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  clearLoginFails(username);
  logServer('INFO', 'login', { username, id: user.id, ip: req.ip });
  res.json({ token: issueToken(user.id), user: getUserById.get(user.id) });
});

// Ошибки с рабочих мест сотрудников — рендереры десктоп-клиента сами шлют их сюда при window.onerror/
// unhandledrejection (см. installErrorReporting в ui-kit.js). Пишем в отдельный файл лога (не мешаем
// с серверными событиями), с указанием, кто прислал и с какого хоста — так инцидент на чьём-то ПК
// можно разобрать по логам на сервере, не прося сотрудника прислать скриншот или не выезжая к нему.
// Ограничение потока: рендерер шлёт сюда каждую свою ошибку, а ошибка внутри цикла отрисовки или
// переподключения повторяется десятки раз в секунду. Без потолка один сбойный клиент за ночь
// раздувает дневной лог до гигабайтов и забивает диск сервера. Разбирать инцидент хватает и
// нескольких десятков записей — остальные всё равно одинаковые.
const CLIENT_LOG_MAX_PER_MIN = 30;
const clientLogRate = new Map(); // userId -> { count, resetAt }
app.post('/api/client-log', auth, (req, res) => {
  const now = Date.now();
  let bucket = clientLogRate.get(req.user.id);
  if (!bucket || bucket.resetAt < now) {
    bucket = { count: 0, resetAt: now + 60000 };
    clientLogRate.set(req.user.id, bucket);
  }
  bucket.count += 1;
  if (bucket.count > CLIENT_LOG_MAX_PER_MIN) {
    // Одна отметка на «пачку», чтобы в логе осталось видно сам факт шторма ошибок.
    if (bucket.count === CLIENT_LOG_MAX_PER_MIN + 1) {
      logServer('WARN', 'client_log_flood', { userId: req.user.id, username: req.user.username });
    }
    return res.json({ ok: true });
  }
  const { kind, message, extra, source, hostname, level } = req.body || {};
  logClient({
    // Клиент сам говорит, насколько это серьёзно. Раньше всё присланное считалось ошибкой, и
    // «на сервере ещё нет файлов обновления» — обычное состояние до первого выпуска — попадало в
    // журнал красным с каждой машины при каждом запуске. Чужому значению не доверяем: всё, кроме
    // явных WARN/INFO, остаётся ERROR.
    level: ['WARN', 'INFO'].includes(level) ? level : 'ERROR',
    userId: req.user.id,
    username: req.user.username,
    hostname: String(hostname || '?').slice(0, 100),
    source: String(source || '?').slice(0, 30),
    kind: String(kind || '?').slice(0, 60),
    message: String(message || '').slice(0, 2000),
    extra: extra !== undefined ? JSON.stringify(extra).slice(0, 2000) : null,
  });
  res.json({ ok: true });
});

// ---------- Журнал с конкретной машины ----------
// Ошибки внутри окон рендереры шлют сюда сами по мере возникновения (см. /api/client-log выше). Но
// у клиента есть и второй журнал — локальный client.log главного процесса, куда попадает то, что
// рендерер отправить уже не может: падения самого окна и сбои обновления. Раньше он оставался на
// машине сотрудника, и добраться до него можно было, только придя к человеку за компьютер.
// Теперь администратор запрашивает его из веб-панели, клиент отвечает вот сюда.
const clientLogDumps = new Map(); // "userId:hostname" -> { at, username, hostname, text }
const CLIENT_LOG_DUMP_LIMIT = 400 * 1024;

app.post('/api/client-log-file', auth, express.text({ limit: '2mb', type: () => true }), (req, res) => {
  const hostname = String(req.query.host || '?').slice(0, 64);
  const text = String(req.body || '').slice(-CLIENT_LOG_DUMP_LIMIT); // хвост: интересен конец, а не начало
  clientLogDumps.set(`${req.user.id}:${hostname}`, {
    at: Date.now(), username: req.user.username, hostname, text,
  });
  logServer('INFO', 'client_log_received', { userId: req.user.id, hostname, bytes: text.length });
  res.json({ ok: true });
});

app.get('/api/admin/client-log', auth, requireCapability('can_admin'), (req, res) => {
  const key = `${Number(req.query.userId)}:${String(req.query.host || '')}`;
  const dump = clientLogDumps.get(key);
  if (!dump) return res.status(404).json({ error: 'Журнал с этой машины ещё не получен' });
  res.json(dump);
});

// ---------- Профиль (свой аккаунт) ----------
app.get('/api/me', auth, (req, res) => res.json({ ...req.user, departments: listDepartmentsOfUser.all(req.user.id) }));
app.patch('/api/me', auth, (req, res) => {
  const displayName = String((req.body || {}).display_name || '').trim();
  if (!displayName) return res.status(400).json({ error: 'Введите отображаемое имя' });
  updateDisplayName.run(displayName.slice(0, 60), req.user.id);
  broadcastUsersChanged();
  res.json({ ok: true });
});

// Рабочий номер из справочника журнала звонков (lib/phonebook.js) — поле phone у сотрудника, для
// подсказки в клиенте. Справочник поменялся — меняется и ETag, ростер подхватит при следующем опросе.
const phonebook = startPhonebook({
  url: process.env.SMDR_DIRECTORY_URL !== undefined ? process.env.SMDR_DIRECTORY_URL : 'http://127.0.0.1:3102/api/directory',
  log: logServer,
});
app.get('/api/users', auth, (req, res) => {
  const etag = `"users-v${usersVersion}-p${phonebook.version()}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('ETag', etag);
  res.json(listUsersBasic.all().map((u) => {
    const phone = phonebook.phoneOf(u.display_name);
    return phone ? { ...u, phone } : u;
  }));
});
app.get('/api/departments', auth, (req, res) => {
  const etag = `"users-v${usersVersion}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('ETag', etag);
  res.json(listDepartments.all());
});

// ---------- Группы ----------
// Управлять группой (переименовать/добавить-убрать участников/удалить) может только создатель или
// администратор сайта (canManageGroup выше) — обычный участник может написать в группу и сам из неё
// выйти. Права не наследуются от отдела: группу может собрать кто угодно под свою временную задачу,
// не только руководитель отдела.
app.get('/api/groups', auth, (req, res) => res.json(listGroupsForUser.all(req.user.id)));

app.post('/api/groups', auth, (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Укажите название группы' });
  const memberIds = Array.isArray((req.body || {}).memberIds) ? req.body.memberIds.map(Number).filter((n) => Number.isFinite(n)) : [];
  const now = Date.now();
  const info = insertGroup.run(name.slice(0, 80), req.user.id, now);
  const groupId = info.lastInsertRowid;
  addGroupMember.run(groupId, req.user.id, now); // создатель — всегда участник, даже если забыли отметить себя в списке
  for (const uid of existingUserIds(memberIds)) if (uid !== req.user.id) addGroupMember.run(groupId, uid, now);
  broadcastGroupsChanged();
  res.json({ ok: true, id: groupId });
});

app.get('/api/groups/:id/members', auth, (req, res) => {
  const groupId = Number(req.params.id);
  if (!isGroupMemberStmt.get(groupId, req.user.id) && !req.user.can_admin) return res.status(403).json({ error: 'Вы не участник этой группы' });
  res.json(listGroupMembers.all(groupId));
});

app.patch('/api/groups/:id', auth, (req, res) => {
  const group = getGroup.get(Number(req.params.id));
  if (!group) return res.status(404).json({ error: 'Группа не найдена' });
  if (!canManageGroup(req.user, group)) return res.status(403).json({ error: 'Недостаточно прав' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Название не может быть пустым' });
  renameGroupStmt.run(name.slice(0, 80), group.id);
  broadcastGroupsChanged();
  res.json({ ok: true });
});

app.post('/api/groups/:id/members', auth, (req, res) => {
  const group = getGroup.get(Number(req.params.id));
  if (!group) return res.status(404).json({ error: 'Группа не найдена' });
  if (!canManageGroup(req.user, group)) return res.status(403).json({ error: 'Недостаточно прав' });
  const userIds = Array.isArray((req.body || {}).userIds) ? req.body.userIds.map(Number).filter((n) => Number.isFinite(n)) : [];
  const now = Date.now();
  for (const uid of existingUserIds(userIds)) addGroupMember.run(group.id, uid, now);
  broadcastGroupsChanged();
  res.json({ ok: true });
});

app.delete('/api/groups/:id/members/:userId', auth, (req, res) => {
  const group = getGroup.get(Number(req.params.id));
  if (!group) return res.status(404).json({ error: 'Группа не найдена' });
  const targetId = Number(req.params.userId);
  // Убрать ЧУЖОГО участника — только владелец/админ; выйти самому — можно всегда, без разрешения.
  if (targetId !== req.user.id && !canManageGroup(req.user, group)) return res.status(403).json({ error: 'Недостаточно прав' });
  removeGroupMember.run(group.id, targetId);
  dropGroupIfEmpty(group.id); // вышел последний — писать и читать в группу уже некому
  broadcastGroupsChanged();
  res.json({ ok: true });
});

app.delete('/api/groups/:id', auth, (req, res) => {
  const group = getGroup.get(Number(req.params.id));
  if (!group) return res.status(404).json({ error: 'Группа не найдена' });
  if (!canManageGroup(req.user, group)) return res.status(403).json({ error: 'Недостаточно прав' });
  deleteGroupMembersStmt.run(group.id);
  deleteGroupStmt.run(group.id); // историю переписки не трогаем — та же логика, что у удаления пользователя/отдела
  broadcastGroupsChanged();
  res.json({ ok: true });
});

// 'general' — общая комната, видна всем (как и раньше, без проверки членства). Для 'group:<id>' —
// историю может смотреть только участник группы (или админ) — раньше проверки не было вовсе, но
// пока комната была ровно одна и открыта всем, это было не багом, а особенностью.
function canReadRoom(user, room) {
  if (!isGroupRoom(room)) return true;
  return !!isGroupMemberStmt.get(groupIdFromRoom(room), user.id) || !!user.can_admin;
}

// История: без параметров — последние 200 сообщений (как раньше); ?since=&until= — диапазон
// (используется для "сегодняшнего" окна чата и просмотра конкретного дня); ?q= — поиск по тексту
// во всей истории переписки (диапазон дат при этом игнорируется).
app.get('/api/history/room/:room', auth, (req, res) => {
  if (!canReadRoom(req.user, req.params.room)) return res.status(403).json({ error: 'Вы не участник этой группы' });
  const { since, until, q } = req.query;
  const before = beforeId(req);
  if (q) return res.json(attachReactions(roomHistorySearch.all(req.params.room, before, q).reverse().map(normalizeRow)));
  if (since && until) return res.json(attachReactions(roomHistoryRange.all(req.params.room, Number(since), Number(until)).map(normalizeRow))); // уже ASC из SQL
  res.json(attachReactions(roomHistoryAll.all(req.params.room, before).reverse().map(normalizeRow)));
});
// Группировка по дням учитывает часовой пояс КЛИЕНТА (?offsetMinutes= — минуты впереди UTC,
// т.е. для UTC+3 это 180), а не сервера — так деление на дни всегда совпадает с тем, что человек
// видит на часах, даже если сервер физически стоит в другом часовом поясе.
function tzModifier(req) {
  const minutes = Number(req.query.offsetMinutes) || 0;
  const sign = minutes >= 0 ? '+' : '-';
  return `${sign}${Math.abs(minutes)} minutes`;
}

// Курсор постраничной подгрузки для ?before= (см. HISTORY_PAGE_SIZE выше) — без параметра (первая
// страница) берём заведомо больше любого реального id сообщения.
const BEFORE_ID_MAX = Number.MAX_SAFE_INTEGER;
function beforeId(req) {
  const b = Number(req.query.before);
  return Number.isFinite(b) && b > 0 ? b : BEFORE_ID_MAX;
}

app.get('/api/history/room/:room/days', auth, (req, res) => {
  if (!canReadRoom(req.user, req.params.room)) return res.status(403).json({ error: 'Вы не участник этой группы' });
  res.json(roomHistoryDays.all(tzModifier(req), req.params.room));
});

app.get('/api/history/dm/:userId', auth, (req, res) => {
  const other = Number(req.params.userId);
  const { since, until, q } = req.query;
  const before = beforeId(req);
  if (q) return res.json(attachReactions(dmHistorySearch.all(req.user.id, other, other, req.user.id, before, q).reverse().map(normalizeRow)));
  if (since && until) return res.json(attachReactions(dmHistoryRange.all(req.user.id, other, other, req.user.id, Number(since), Number(until)).map(normalizeRow))); // уже ASC из SQL
  res.json(attachReactions(dmHistoryAll.all(req.user.id, other, other, req.user.id, before).reverse().map(normalizeRow)));
});
app.get('/api/history/dm/:userId/days', auth, (req, res) => {
  const other = Number(req.params.userId);
  res.json(dmHistoryDays.all(tzModifier(req), req.user.id, other, other, req.user.id));
});

// Непрочитанные личные сообщения по каждому собеседнику — read_at авторитетен и хранится на
// сервере (в отличие от localStorage-меток в клиенте), поэтому не зависит от того, открывал ли
// клиент этот диалог раньше. Нужно для "досчитывания" значков непрочитанного при старте десктоп-
// клиента (см. main.js/roster.html) — раньше они жили только в памяти главного процесса и
// пополнялись исключительно живыми WS-событиями, поэтому пропущенное, пока клиент был закрыт,
// никак не отражалось на значках до открытия диалога вручную.
app.get('/api/unread-dms', auth, (req, res) => {
  const rows = unreadDmCounts.all(req.user.id);
  const result = {};
  rows.forEach((r) => { result[r.from_id] = r.c; });
  res.json(result);
});

// Список «Чаты» клиента: с кем есть личная переписка и в каких группах человек состоит — у каждой
// последнее сообщение (для строки списка: начало текста, файл, время). Непрочитанные считает сам
// клиент (как и для списка сотрудников), здесь их нет. Текст обрезан — в строке видно только начало.
function lastMessagePreview(row, id = row.id, createdAt = row.created_at) {
  let files = [];
  if (row.files_json) { try { files = JSON.parse(row.files_json); } catch { files = []; } }
  else if (row.file_name) files = [{ name: row.file_name }];
  return {
    id, from_id: row.from_id, created_at: createdAt,
    text: String(row.text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    files: files.length, file: files.length ? String(files[0].name || '') : '',
  };
}
// Настройки чатов (таблица chat_prefs, lib/db.js): уведомления выключены, закреплён наверху.
const listChatPrefs = db.prepare('SELECT chat, muted, pinned_at FROM chat_prefs WHERE user_id = ?');
const getChatPref = db.prepare('SELECT muted, pinned_at FROM chat_prefs WHERE user_id = ? AND chat = ?');
const upsertChatPref = db.prepare(`
  INSERT INTO chat_prefs (user_id, chat, muted, pinned_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (user_id, chat) DO UPDATE SET muted = excluded.muted, pinned_at = excluded.pinned_at
`);
const deleteChatPref = db.prepare('DELETE FROM chat_prefs WHERE user_id = ? AND chat = ?');
function chatPrefsOf(userId) {
  const out = {};
  for (const r of listChatPrefs.all(userId)) out[r.chat] = { muted: !!r.muted, pinned_at: r.pinned_at || null };
  return out;
}

app.get('/api/conversations', auth, (req, res) => {
  const me = req.user.id;
  const dms = recentDmLast.all(me, me, me, me).map((r) => ({ user_id: r.peer, last: lastMessagePreview(r) }));
  const groups = recentGroupLast.all({ me, since: GROUP_READS_SINCE }).map((g) => ({
    id: g.id, name: g.name, created_at: g.created_at, unread: g.unread || 0,
    last: g.msg_id ? lastMessagePreview(g, g.msg_id, g.msg_at) : null,
    ...(g.msg_id ? { last_from_user: g.from_user } : {}),
  }));
  res.json({ dms, groups, prefs: chatPrefsOf(me) });
});

// Выключить/включить уведомления чата, закрепить/открепить его: { chat: 'u:5' | 'g:3', muted?, pinned? }.
// Чат — существующий сотрудник или группа, в которой человек состоит. Остальные окна и ПК человека узнают
// об изменении сразу (chat-prefs по WebSocket).
app.put('/api/chat-prefs', auth, (req, res) => {
  const me = req.user.id;
  const chat = String((req.body && req.body.chat) || '');
  const m = /^([ug]):([1-9]\d{0,9})$/.exec(chat);
  if (!m) return res.status(400).json({ error: 'Неверный чат' });
  const id = Number(m[2]);
  if (m[1] === 'u' && !getUserById.get(id)) return res.status(404).json({ error: 'Сотрудник не найден' });
  if (m[1] === 'g' && !isGroupMemberStmt.get(id, me)) return res.status(403).json({ error: 'Вы не участник этой группы' });
  const { muted, pinned } = req.body;
  if ((muted !== undefined && typeof muted !== 'boolean') || (pinned !== undefined && typeof pinned !== 'boolean')) {
    return res.status(400).json({ error: 'Неверные настройки' });
  }
  const cur = getChatPref.get(me, chat) || { muted: 0, pinned_at: null };
  const next = {
    muted: muted === undefined ? !!cur.muted : muted,
    // Закрепляли раньше — время закрепления прежнее (порядок закреплённых не скачет).
    pinned_at: pinned === undefined ? cur.pinned_at || null : (pinned ? cur.pinned_at || Date.now() : null),
  };
  if (!next.muted && !next.pinned_at) deleteChatPref.run(me, chat);
  else upsertChatPref.run(me, chat, next.muted ? 1 : 0, next.pinned_at);
  sendToUser(me, JSON.stringify({ type: 'chat-prefs', chat, ...next }));
  res.json({ chat, ...next });
});

// ---------- Рассылки ----------
// Лента отдела видна только его сотрудникам: отправитель, пишущий в "Бухгалтерию", рассчитывает,
// что читает это бухгалтерия, а не все подряд. Написать отделу может кто угодно (см. POST ниже) —
// а вот листать чужую переписку незачем.
function departmentScope(req, res) {
  const raw = req.query.departmentId;
  // Панель администратора просит всю ленту целиком — но только если права действительно есть.
  const all = req.query.all === '1' && !!req.user.can_admin ? 1 : 0;
  if (raw === undefined || raw === '') return { department: null, all };
  const department = Number(raw);
  if (!Number.isInteger(department) || department <= 0) {
    res.status(400).json({ error: 'Неверный отдел' });
    return null;
  }
  if (!isDepartmentMember.get(req.user.id, department) && !req.user.can_admin) {
    res.status(403).json({ error: 'Лента отдела видна только его сотрудникам' });
    return null;
  }
  return { department, all };
}

app.get('/api/broadcasts', auth, (req, res) => {
  const scope = departmentScope(req, res);
  if (!scope) return;
  const base = { viewer: req.user.id, department: scope.department, all: scope.all };
  const { since, until, q } = req.query;
  const out = (row) => presentBroadcast(normalizeRow(row), req.user.id, scope.all);
  if (q) return res.json(broadcastsSearch.all({ ...base, q: String(q) }).reverse().map(out));
  if (since && until) return res.json(broadcastsRange.all({ ...base, since: Number(since), until: Number(until) }).map(out)); // уже ASC из SQL
  res.json(recentBroadcasts.all(base).reverse().map(out));
});
app.get('/api/broadcasts/days', auth, (req, res) => {
  const scope = departmentScope(req, res);
  if (!scope) return;
  res.json(broadcastsDays.all({ viewer: req.user.id, department: scope.department, all: scope.all, tz: tzModifier(req) }));
});

// Объявление всей организации — по-прежнему право can_broadcast. Сообщение отделу — доступно всем:
// новой досягаемости оно не даёт (написать каждому сотруднику отдела по одному человек и так может,
// список людей открыт), а экономит десяток одинаковых сообщений. Отправитель везде подписан именем.
// Текст с оформлением приходит в html (редактор в окне объявлений и в панели): сервер чистит его по
// белому списку и сам делает из него text — клиенту в этом верить незачем. Без html — как раньше.
const BROADCAST_HTML_MAX = 50000;
app.post('/api/broadcast', auth, (req, res) => {
  const rawHtml = (req.body || {}).html;
  if (typeof rawHtml === 'string' && rawHtml.length > BROADCAST_HTML_MAX) return res.status(400).json({ error: 'Объявление слишком длинное' });
  let html = typeof rawHtml === 'string' && rawHtml.trim() ? sanitizeHtml(rawHtml) : null;
  const text = (html !== null ? htmlToText(html) : String((req.body || {}).text || '')).slice(0, 4000).trim();
  if (html !== null && (!text || !hasFormatting(html))) html = null;   // оформления нет — хватит текста
  const files = normalizeIncomingFiles((req.body || {}).files, req.user);
  const rawDepartment = (req.body || {}).departmentId;
  if (!text && !files.length) return res.status(400).json({ error: 'Пустая рассылка' });

  // «От имени отдела»: только своего — в котором автор состоит (решение пользователя 2026-11-19),
  // иначе подписаться можно было бы чужим отделом. Право писать (ниже) от этого не меняется.
  const rawAs = (req.body || {}).asDepartmentId;
  let asDepartment = null;
  if (rawAs !== undefined && rawAs !== null && rawAs !== '') {
    asDepartment = Number(rawAs);
    if (!Number.isInteger(asDepartment) || asDepartment <= 0 || !getDepartment.get(asDepartment)) {
      return res.status(400).json({ error: 'Такого отдела нет' });
    }
    if (!isDepartmentMember.get(req.user.id, asDepartment)) {
      return res.status(403).json({ error: 'Подписать объявление можно только своим отделом' });
    }
  }

  let department = null;
  if (rawDepartment !== undefined && rawDepartment !== null && rawDepartment !== '') {
    department = Number(rawDepartment);
    if (!Number.isInteger(department) || department <= 0 || !getDepartment.get(department)) {
      return res.status(400).json({ error: 'Такого отдела нет' });
    }
    // Решение 2026-10-14: писать отделу могут только его сотрудники. Любому отделу — тот, у кого
    // есть хотя бы одно из прав: «Рассылки» или «Админка». Раньше отделу мог написать кто угодно.
    if (!isDepartmentMember.get(req.user.id, department) && !req.user.can_broadcast && !req.user.can_admin) {
      return res.status(403).json({ error: 'Написать отделу могут только его сотрудники' });
    }
  } else if (!req.user.can_broadcast) {
    return res.status(403).json({ error: 'Нет права на рассылку всей организации' });
  }

  const now = Date.now();
  const filesJson = files.length ? JSON.stringify(files) : null;
  const { lastInsertRowid } = insertBroadcast.run(req.user.id, text, html, filesJson, department, asDepartment, now);
  const row = {
    type: 'broadcast',
    // Номер — чтобы окно могло убрать это объявление, если администратор его удалит (broadcast_deleted).
    id: Number(lastInsertRowid),
    from_id: req.user.id, // своё объявление окно автора позволяет исправить
    from_user: req.user.display_name,
    text, html, files, created_at: now,
    department_id: department,
    department: department ? getDepartment.get(department).name : null,
    as_department_id: asDepartment,
    as_department: asDepartment ? getDepartment.get(asDepartment).name : null,
  };
  // Автору — со своим номером (может исправить), остальным — как покажет лента (presentBroadcast).
  const payload = JSON.stringify(presentBroadcast(row, null, false));
  const ownPayload = JSON.stringify(presentBroadcast(row, req.user.id, false));
  const deliver = (userId) => sendToUser(userId, userId === req.user.id ? ownPayload : payload);
  if (department) {
    // Отправителю — тоже: он мог написать в отдел, в котором сам не состоит, и без этого его
    // собственное сообщение не появилось бы у него в ленте до перезагрузки окна.
    const recipients = new Set(listUserIdsInDepartment.all(department).map((r) => r.user_id));
    recipients.add(req.user.id);
    for (const userId of recipients) deliver(userId);
    logServer('INFO', 'department_broadcast', { fromId: req.user.id, departmentId: department, asDepartmentId: asDepartment, recipients: recipients.size });
  } else if (asDepartment) {
    for (const [ws, meta] of connMeta) sendTo(ws, meta && meta.userId === req.user.id ? ownPayload : payload);
    logServer('INFO', 'broadcast_as_department', { fromId: req.user.id, asDepartmentId: asDepartment });
  } else {
    sendToAll(payload);
  }
  res.json({ ok: true });
});

// Правка объявления его автором — как правка сообщения: тот же разбор текста и оформления, что при
// отправке, у объявления появляется «изменено». Файлы не меняются. Право писать проверяем заново:
// у автора его могли забрать, и тогда исправлять разосланное он уже не должен.
const updateBroadcastText = db.prepare('UPDATE broadcasts SET text = ?, html = ?, edited_at = ? WHERE id = ?');
const getBroadcastForEdit = db.prepare('SELECT id, from_id, files_json, department_id FROM broadcasts WHERE id = ?');
app.patch('/api/broadcast/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const b = Number.isInteger(id) && id > 0 ? getBroadcastForEdit.get(id) : null;
  if (!b) return res.status(404).json({ error: 'Объявление не найдено' });
  if (b.from_id !== req.user.id) return res.status(403).json({ error: 'Исправить объявление может только его автор' });
  if (b.department_id) {
    if (!isDepartmentMember.get(req.user.id, b.department_id) && !req.user.can_broadcast && !req.user.can_admin) {
      return res.status(403).json({ error: 'Написать отделу могут только его сотрудники' });
    }
  } else if (!req.user.can_broadcast) {
    return res.status(403).json({ error: 'Нет права на рассылку всей организации' });
  }
  const rawHtml = (req.body || {}).html;
  if (typeof rawHtml === 'string' && rawHtml.length > BROADCAST_HTML_MAX) return res.status(400).json({ error: 'Объявление слишком длинное' });
  let html = typeof rawHtml === 'string' && rawHtml.trim() ? sanitizeHtml(rawHtml) : null;
  const text = (html !== null ? htmlToText(html) : String((req.body || {}).text || '')).slice(0, 4000).trim();
  if (html !== null && (!text || !hasFormatting(html))) html = null;
  const hasFiles = !!(b.files_json && b.files_json !== '[]');
  if (!text && !hasFiles) return res.status(400).json({ error: 'Пустое объявление' });
  const now = Date.now();
  updateBroadcastText.run(text, html, now, id);
  const payload = JSON.stringify({ type: 'broadcast_edited', id, text, html, edited_at: now });
  if (b.department_id) {
    const recipients = new Set(listUserIdsInDepartment.all(b.department_id).map((r) => r.user_id));
    recipients.add(req.user.id);
    for (const userId of recipients) sendToUser(userId, payload);
  } else {
    sendToAll(payload);
  }
  logServer('INFO', 'broadcast_edited', { fromId: req.user.id, broadcastId: id, departmentId: b.department_id });
  res.json({ ok: true, id, text, html, edited_at: now });
});

// ---------- Админка ----------
app.get('/api/admin/users', auth, requireCapability('can_admin'), (req, res) => res.json(listUsersFull.all()));

// Кто сейчас в сети и с каких машин. То же самое рассылается по WebSocket, но
// панель администратора открывают и через прокси платформы, где апгрейд до WS
// не пробрасывается, — а список пользователей должен показывать статус в любом
// случае. Отдаём снимок целиком: он маленький и считается по памяти процесса.
app.get('/api/admin/presence', auth, requireCapability('can_admin'), (req, res) => {
  // connections — сколько сокетов сервер видит прямо сейчас. Без этого числа
  // список, где все «не в сети», ничего не объясняет: непонятно, панель ли
  // сломалась, или клиенты действительно не подключены (например, не проходит
  // рукопожатие TLS). Ноль соединений при работающих клиентах — это ответ.
  res.json({ users: presenceSnapshot(), connections: connMeta.size });
});

// Включение/выключение самостоятельной регистрации (см. registrationOpen выше).
app.get('/api/admin/registration', auth, requireCapability('can_admin'), (req, res) => {
  res.json({ open: registrationOpen() });
});
app.patch('/api/admin/registration', auth, requireCapability('can_admin'), (req, res) => {
  const open = !!(req.body || {}).open;
  setSettingRaw('registration_open', open ? '1' : '0');
  logServer('INFO', 'registration_toggled', { adminId: req.user.id, open });
  res.json({ open });
});

app.post('/api/admin/users', auth, requireCapability('can_admin'), (req, res) => {
  const { password, department_id, department_ids, can_broadcast, can_admin } = req.body || {};
  const username = cleanUsername((req.body || {}).username);
  if (!username || typeof password !== 'string' || password.length < 4) return res.status(400).json({ error: 'Логин и пароль (мин. 4 символа) обязательны' });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const info = insertUser.run(username, hash, username, can_broadcast ? 1 : 0, can_admin ? 1 : 0, Date.now());
    invalidateUserIdsCache();
    // department_id — старая форма запроса (один отдел); принимаем обе, чтобы не ломать ничего,
    // что обращается к API напрямую.
    const ids = Array.isArray(department_ids) ? department_ids : (department_id ? [department_id] : []);
    if (ids.length) setUserDepartments(info.lastInsertRowid, ids);
    broadcastUsersChanged();
    res.json({ ok: true, id: info.lastInsertRowid });
  } catch {
    res.status(409).json({ error: 'Такой логин уже занят' });
  }
});

app.patch('/api/admin/users/:id', auth, requireCapability('can_admin'), (req, res) => {
  const id = Number(req.params.id);
  if (id === systemUserId()) return res.status(400).json({ error: '«Центр» — служебная учётка платформы, её не меняют' });
  const { department_id, department_ids, password, display_name, username, can_broadcast, can_admin, version } = req.body || {};
  const current = db.prepare('SELECT can_broadcast, can_admin, version FROM users WHERE id = ?').get(id);
  if (!current) return res.status(404).json({ error: 'Пользователь не найден' });
  // Оптимистичная блокировка: панель присылает версию строки, которую видела при загрузке. Если она
  // разошлась с текущей — правки внёс кто-то другой (второй администратор) уже после этого, и молча
  // затирать их нельзя. При 20-200 сотрудниках такая гонка редкая, но раз возможна — проверяем.
  if (version !== undefined && Number(version) !== current.version) {
    return res.status(409).json({ error: 'Пользователя уже изменил другой администратор — обновите страницу и повторите' });
  }
  // Сначала проверяем всё, потом пишем: раньше права и отделы успевали сохраниться, а потом запрос
  // отказывал из-за короткого пароля — и в панели было «ошибка», хотя половина правок уже прошла.
  if (password !== undefined && password !== '' && (typeof password !== 'string' || password.length < 4)) {
    return res.status(400).json({ error: 'Пароль слишком короткий' });
  }
  const cleanDisplay = display_name !== undefined ? String(display_name).trim() : null;
  if (display_name !== undefined && !cleanDisplay) return res.status(400).json({ error: 'Имя не может быть пустым' });
  // Снять право администратора с самого себя нельзя: так панель теряет последнего, кто может
  // вернуть права, а стартовая учётка из bootstrap-admin.js создаётся только при пустом списке
  // админов и только если файл ещё лежит на сервере. Другой администратор снять его может.
  if (id === req.user.id && can_admin !== undefined && !can_admin) {
    return res.status(400).json({ error: 'Нельзя снять право администратора с самого себя' });
  }
  // Логин меняется вместе с ФИО (см. ниже, где он записывается).
  const cleanLogin = username !== undefined ? String(username).trim().slice(0, 60) : null;
  if (username !== undefined) {
    if (!cleanLogin) return res.status(400).json({ error: 'Логин не может быть пустым' });
    const занят = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(cleanLogin, id);
    if (занят) return res.status(409).json({ error: 'Такой логин уже занят' });
  }
  if (can_broadcast !== undefined || can_admin !== undefined) {
    updateUserCaps.run(
      can_broadcast !== undefined ? (can_broadcast ? 1 : 0) : current.can_broadcast,
      can_admin !== undefined ? (can_admin ? 1 : 0) : current.can_admin,
      id,
    );
  }
  if (department_ids !== undefined) setUserDepartments(id, department_ids);
  else if (department_id !== undefined) setUserDepartments(id, department_id ? [department_id] : []);
  if (password) {
    updateUserPassword.run(bcrypt.hashSync(password, 10), id);
    // Решение пользователя 2026-10-08: новый пароль — для СЛЕДУЮЩЕГО входа, уже вошедшие клиенты работают
    // дальше без сообщений и без выхода (вылет сотрудника из мессенджера посреди работы критичнее). Раньше
    // смена пароля поднимала session_gen и рвала соединения — клиент видел «соединение потеряно» и через
    // ~20 с оказывался на экране входа. Механизм session_gen остался (userFromToken) для отзыва входа отдельно.
    logServer('INFO', 'password_reset', { adminId: req.user.id, userId: id });
  }
  if (cleanDisplay) updateDisplayName.run(cleanDisplay.slice(0, 60), id);
  // Логин меняется вместе с ФИО. Здесь это одно и то же: пользователя заводят с
  // логином вида «Иванов Иван Иванович», и правка только отображаемого имени
  // оставляла опечатку в логине навсегда.
  //
  // Правим в том же запросе, а не отдельным маршрутом: переименование — одно
  // действие, и разъехаться его половины не должны. Токен у сотрудника остаётся
  // рабочим (в нём id, а не логин) — из клиента его не выкинет, но следующий вход
  // будет уже по исправленному логину.
  //
  // Никаких ограничений на состав символов: логин — это ФИО, с пробелами,
  // кириллицей и дефисами. Регистр тоже не трогаем, вход сверяет строку как есть.
  if (cleanLogin) updateUsername.run(cleanLogin, id);
  bumpUserVersion.run(id);
  broadcastUsersChanged();
  res.json({ ok: true, version: current.version + 1 });
});

app.delete('/api/admin/users/:id', auth, requireCapability('can_admin'), (req, res) => {
  const id = Number(req.params.id);
  if (id === systemUserId()) return res.status(400).json({ error: '«Центр» — служебная учётка платформы, её не удаляют' });
  if (id === req.user.id) return res.status(400).json({ error: 'Нельзя удалить свою же учётку' });
  // Внешние ключи в SQLite здесь не включены (PRAGMA foreign_keys), поэтому связи чистим руками —
  // иначе строки в user_departments и group_members пережили бы самого сотрудника и всплыли бы у
  // нового с тем же id. Группы, где он был последним участником, удаляются (история остаётся).
  const groupIds = listUserGroupIds.all(id).map((r) => r.group_id);
  transaction(() => {
    clearUserDepartments.run(id);
    removeUserFromGroups.run(id);
    for (const gid of groupIds) dropGroupIfEmpty(gid);
    deleteUserStmt.run(id);
  })();
  // Открытые окна удалённого сотрудника отключаем сразу: HTTP-запросы с его токеном уже получают
  // 401, а уже открытый WebSocket иначе продолжал бы принимать от него сообщения.
  dropConnections(id);
  invalidateUserIdsCache();
  broadcastUsersChanged();
  if (groupIds.length) broadcastGroupsChanged();
  res.json({ ok: true });
});

app.post('/api/admin/departments', auth, requireCapability('can_admin'), (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Укажите название отдела' });
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),-1) m FROM departments').get().m;
  try {
    const info = insertDepartment.run(name, maxOrder + 1);
    broadcastUsersChanged();
    res.json({ ok: true, id: info.lastInsertRowid });
  } catch {
    res.status(409).json({ error: 'Такой отдел уже есть' });
  }
});

app.delete('/api/admin/departments/:id', auth, requireCapability('can_admin'), (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM user_departments WHERE department_id = ?').run(id); // см. комментарий у удаления сотрудника
  deleteDepartmentStmt.run(id);
  broadcastUsersChanged();
  res.json({ ok: true });
});
app.patch('/api/admin/departments/:id', auth, requireCapability('can_admin'), (req, res) => {
  const id = Number(req.params.id);
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Укажите название отдела' });
  try {
    updateDepartmentStmt.run(name, id);
    broadcastUsersChanged();
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: 'Такой отдел уже есть' });
  }
});
// Порядок отображения отделов — целиком пересчитывается за один запрос: клиент присылает id-шники
// в желаемом порядке (например, после перетаскивания строк местами), сервер проставляет sort_order
// по позиции в массиве.
app.post('/api/admin/departments/reorder', auth, requireCapability('can_admin'), (req, res) => {
  const order = Array.isArray((req.body || {}).order) ? req.body.order : [];
  if (!order.length) return res.status(400).json({ error: 'Пустой список порядка' });
  const tx = transaction((ids) => { ids.forEach((id, i) => setDepartmentOrder.run(i, Number(id))); });
  tx(order);
  broadcastUsersChanged();
  res.json({ ok: true });
});

// ---------- Управление загруженными файлами ----------
// Сопоставляем файлы на диске с сообщениями/рассылками, в которых они упоминаются — чтобы в
// админке было видно не только "какой-то файл весом 3 МБ", а кто его отправил и куда.
function buildFileIndex() {
  const index = new Map(); // diskName -> { from, context, created_at, originalName }
  // Имена авторов запрашиваем по одному разу на человека, а не на каждый файл: у активной
  // организации файлов тысячи, а отправителей — десятки.
  const nameCache = new Map();
  const userName = (id) => {
    if (!nameCache.has(id)) nameCache.set(id, (getUserById.get(id) || {}).display_name || `#${id}`);
    return nameCache.get(id);
  };
  const groupNames = new Map(db.prepare('SELECT id, name FROM groups').all().map((g) => [g.id, g.name]));

  const msgs = db.prepare('SELECT from_id, room, to_id, files_json, created_at FROM messages WHERE files_json IS NOT NULL').all();
  for (const m of msgs) {
    let files = [];
    try { files = JSON.parse(m.files_json); } catch { continue; }
    // Раньше любая комната подписывалась как «общая комната» — с появлением групп это стало
    // неправдой: файл из закрытой группы выглядел в панели как выложенный всей организации.
    let context = 'личная переписка';
    if (isGroupRoom(m.room)) context = `группа «${groupNames.get(groupIdFromRoom(m.room)) || '?'}»`;
    else if (m.room) context = 'общая комната';
    for (const f of files) {
      const diskName = String(f.url || '').split('/').pop();
      if (diskName) index.set(diskName, { from: userName(m.from_id), context, created_at: m.created_at, originalName: f.name });
    }
  }
  const bcs = db.prepare('SELECT from_id, files_json, created_at FROM broadcasts WHERE files_json IS NOT NULL').all();
  for (const b of bcs) {
    let files = [];
    try { files = JSON.parse(b.files_json); } catch { continue; }
    for (const f of files) {
      const diskName = String(f.url || '').split('/').pop();
      if (diskName) index.set(diskName, { from: userName(b.from_id), context: 'рассылка', created_at: b.created_at, originalName: f.name });
    }
  }
  return index;
}

app.get('/api/admin/files', auth, requireCapability('can_admin'), (req, res) => {
  const index = buildFileIndex();
  let entries;
  try {
    entries = fs.readdirSync(uploadsDir).map((diskName) => {
      const stat = fs.statSync(path.join(uploadsDir, diskName));
      const meta = index.get(diskName);
      return {
        diskName,
        size: stat.size,
        created_at: meta?.created_at || stat.mtimeMs,
        originalName: meta?.originalName || diskName,
        from: meta?.from || null,
        context: meta?.context || null,
        // Файл есть на диске, но ни в одном сообщении/рассылке на него нет ссылки — например,
        // загрузку начали, а сообщение так и не отправили. Такие можно чистить не глядя.
        orphaned: !meta,
      };
    });
  } catch {
    entries = [];
  }
  entries.sort((a, b) => b.created_at - a.created_at);
  res.json(entries);
});

app.delete('/api/admin/files/:diskName', auth, requireCapability('can_admin'), (req, res) => {
  const diskName = req.params.diskName;
  const filePath = path.join(uploadsDir, diskName);
  // Двойная защита от выхода за пределы папки uploads (path traversal через имя файла)
  if (path.dirname(filePath) !== uploadsDir) return res.status(400).json({ error: 'Некорректное имя файла' });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Файл не найден' });
  fs.unlinkSync(filePath);
  invalidateUploadsCache();
  logServer('INFO', 'file_deleted', { adminId: req.user.id, diskName });
  // Сообщение/рассылка, где был этот файл, никуда не денется — просто ссылка в ней перестанет
  // скачиваться. Это осознанное решение: удаляем файл с диска, а не переписываем историю.
  res.json({ ok: true });
});

// Удалить объявление (раздел «Рассылка» панели): неактуальное, ошибочное. Вместе с ним — его
// файлы, если больше ни одно сообщение или объявление на них не ссылается (пересланный файл
// остаётся на месте). Открытые окна объявлений и строка «Объявления» в списке убирают его сразу
// (broadcast_deleted) — у клиентов, которые это умеют; остальные не увидят его при следующем
// открытии окна: ленту клиент всегда берёт с сервера.
const getBroadcast = db.prepare('SELECT id, from_id, files_json, department_id, created_at FROM broadcasts WHERE id = ?');
const deleteBroadcastStmt = db.prepare('DELETE FROM broadcasts WHERE id = ?');
app.delete('/api/admin/broadcasts/:id', auth, requireCapability('can_admin'), (req, res) => {
  const id = Number(req.params.id);
  const b = Number.isInteger(id) && id > 0 ? getBroadcast.get(id) : null;
  if (!b) return res.status(404).json({ error: 'Объявление не найдено' });
  let files = [];
  try { files = b.files_json ? JSON.parse(b.files_json) : []; } catch { files = []; }
  deleteBroadcastStmt.run(id);
  let filesRemoved = 0;
  for (const f of files) {
    const diskName = String((f && f.url) || '').split('/').pop();
    const filePath = path.join(uploadsDir, diskName);
    if (!diskName || path.dirname(filePath) !== uploadsDir) continue;
    const url = `/uploads/${diskName}`;
    const quoted = JSON.stringify(url);
    if (messagesWithFile.all({ quoted, url }).length || broadcastsWithFile.all({ quoted }).length) continue;
    try { fs.unlinkSync(filePath); filesRemoved++; } catch { /* уже нет — не беда */ }
  }
  if (filesRemoved) invalidateUploadsCache();
  logServer('INFO', 'broadcast_deleted', { adminId: req.user.id, broadcastId: id, departmentId: b.department_id, filesRemoved });
  sendToAll(JSON.stringify({ type: 'broadcast_deleted', id }));
  res.json({ ok: true, filesRemoved });
});

// Админ может открыть историю любого чата
// Лента всех последних сообщений — личных, групп и общей комнаты вперемешку, новые снизу, по 200
// (?before= — более ранние). Открывается скрытой кнопкой в разделе «Переписки» панели. Это вся
// переписка организации разом, поэтому каждое открытие ленты пишется в журнал: кто смотрел.
const allMessagesRecent = db.prepare(`
  SELECT m.id, m.text, m.created_at, m.from_id, m.to_id, m.room, m.file_url, m.file_name, m.file_size, m.files_json,
         m.reply_to_id, m.reply_snapshot, m.edited_at, m.deleted_at, u.display_name AS from_user, t.display_name AS to_user, g.name AS group_name
  FROM messages m
  JOIN users u ON u.id = m.from_id
  LEFT JOIN users t ON t.id = m.to_id
  LEFT JOIN groups g ON m.room LIKE 'group:%' AND g.id = CAST(substr(m.room, 7) AS INTEGER)
  WHERE m.id < ? ORDER BY m.id DESC LIMIT ${HISTORY_PAGE_SIZE}
`);
// Где написано — подпись для ленты: кому лично, в какую группу или в общую комнату.
function messagePlace(row) {
  if (row.to_id) return `лично → ${row.to_user || '#' + row.to_id}`;
  if (row.room === 'general') return 'общая комната';
  if (isGroupRoom(row.room)) return `группа «${row.group_name || row.room}»`;
  return row.room || '';
}
app.get('/api/admin/history/all', auth, requireCapability('can_admin'), (req, res) => {
  if (!req.query.before) logServer('INFO', 'admin_all_messages_viewed', { adminId: req.user.id, username: req.user.username, ip: req.ip });
  res.json(allMessagesRecent.all(beforeId(req)).reverse().map((row) => {
    const { to_user, group_name, ...rest } = row;
    return { ...normalizeAdminRow(rest), place: messagePlace(row) };
  }));
});

// Все группы — для «Переписок» панели: администратор открывает переписку любой группы. Раньше там
// был только пункт «Общая комната» — один общий чат первых версий, который в клиенте давно заменили
// группами. generalMessages — есть ли что смотреть в той комнате: пункт показывается, только если да.
const listAllGroups = db.prepare(`
  SELECT g.id, g.name,
         (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS member_count,
         (SELECT COUNT(*) FROM messages WHERE room = 'group:' || g.id) AS messages
  FROM groups g ORDER BY g.name
`);
const countGeneralMessages = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE room = 'general'");
app.get('/api/admin/groups', auth, requireCapability('can_admin'), (req, res) => {
  res.json({ groups: listAllGroups.all(), generalMessages: countGeneralMessages.get().c });
});

app.get('/api/admin/history/room/:room', auth, requireCapability('can_admin'), (req, res) => {
  res.json(adminRoomHistory.all(req.params.room, beforeId(req)).reverse().map(normalizeAdminRow));
});
app.get('/api/admin/history/dm/:u1/:u2', auth, requireCapability('can_admin'), (req, res) => {
  const a = Number(req.params.u1), b = Number(req.params.u2);
  res.json(adminDmHistory.all(a, b, b, a, beforeId(req)).reverse().map(normalizeAdminRow));
});

// ---------- Обновления клиентов ----------
// Под этим именем к серверу подключается веб-панель администратора (см. connectPresenceWs в
// public/panel.js) — рабочим местом она не является.
const ADMIN_WEB_HOSTNAME = 'Веб-панель администратора';
// Какая версия сейчас выложена на сервере — читаем прямо из latest.yml, который положил
// electron-builder. Полноценный разбор YAML ради одного поля не нужен и потянул бы зависимость:
// строка "version: 1.0.1" в этом файле всегда первая и всегда такого вида.
function publishedVersion(track) {
  try {
    const text = fs.readFileSync(path.join(updatesDir, track, track === 'linux' ? 'latest-linux.yml' : 'latest.yml'), 'utf8');
    const m = text.match(/^version:\s*(\S+)/m);
    const f = text.match(/^path:\s*(\S+)/m);
    return m ? { version: m[1], file: f ? f[1] : null } : null;
  } catch { return null; }
}
app.get('/api/admin/update-published', auth, requireCapability('can_admin'), (req, res) => {
  res.json({ win7: publishedVersion('win7'), win10: publishedVersion('win10'), linux: publishedVersion('linux') });
});

// Кто сейчас на связи и с какой версией. Один человек может сидеть с нескольких компьютеров и
// держать несколько окон — схлопываем по паре "сотрудник + компьютер", иначе в списке было бы по
// строке на каждое открытое окно чата. sockets — подключения этой машины (в ответ панели не идут).
function connectedMachines() {
  const byMachine = new Map();
  for (const [ws, meta] of connMeta) {
    // Сама веб-панель тоже держит подключение (чтобы показывать, кто в сети), но это не рабочее
    // место: обновлять там нечего и журнала у неё нет. В списке машин она была бы только шумом.
    if (meta.hostname === ADMIN_WEB_HOSTNAME) continue;
    const key = `${meta.userId}:${meta.hostname}`;
    const prev = byMachine.get(key);
    if (!prev) {
      const u = getUserById.get(meta.userId);
      byMachine.set(key, {
        userId: meta.userId,
        user: u ? u.display_name : `#${meta.userId}`,
        hostname: meta.hostname,
        version: meta.appVersion || null,
        track: meta.buildTrack || null,
        canElevate: meta.canElevate,
        connections: 1,
        hasLogDump: clientLogDumps.has(key),
        updater: meta.updater || null,
        sockets: [ws],
      });
    } else {
      prev.connections += 1;
      prev.sockets.push(ws);
      // Версию берём с того подключения, которое её сообщило: у окон, открытых старым клиентом
      // после обновления сборки, её может не быть. Так же — сведения о правах: их сообщает
      // только окно списка сотрудников.
      if (!prev.version && meta.appVersion) { prev.version = meta.appVersion; prev.track = meta.buildTrack; }
      if (prev.canElevate == null && meta.canElevate != null) prev.canElevate = meta.canElevate;
      // Состояние обновления присылает только окно списка — берём с того подключения, где оно есть.
      if (!prev.updater && meta.updater) prev.updater = meta.updater;
    }
  }
  return [...byMachine.values()];
}

// Отстаёт ли машина от выложенной версии. Только когда есть с чем сравнивать: версия клиента
// известна и для его сборки на сервере что-то выложено (то же правило, что в панели).
function isOutdated(machine) {
  const pub = machine.track ? publishedVersion(machine.track) : null;
  return !!(pub && machine.version && pub.version !== machine.version);
}

app.get('/api/admin/clients', auth, requireCapability('can_admin'), (req, res) => {
  const list = connectedMachines().map(({ sockets, ...m }) => m);
  res.json(list.sort((a, b) => a.user.localeCompare(b.user, 'ru')));
});

// ---------- Принудительное обновление ----------
// Клиент по команде скачивает обновление и перезапускается (см. force-update в main.js клиента).
//
// Установщик требует прав администратора. У сотрудника без них установка не пройдёт, а клиент к
// этому моменту уже закрыт и сам обратно не запустится — человек остаётся без мессенджера. Поэтому
// клиент сообщает при подключении, сможет ли он поставить обновление (canElevate), и команду
// получают только те, кто сможет. Клиенты старых версий этого не сообщают (canElevate = null).
const NO_RIGHTS_TEXT = 'У сотрудника на этом компьютере нет прав администратора — установщик не запустится, '
  + 'а приложение закроется. Версия обновится при перезагрузке компьютера (сценарий установки).';

// Одна машина. Неизвестные права (старый клиент) не мешают: администратор выбрал машину сам и
// видит, что делает; известное «прав нет» — отказ.
app.post('/api/admin/force-update', auth, requireCapability('can_admin'), (req, res) => {
  const { userId, host } = req.body || {};
  const target = toUserId(userId);
  if (!target) return res.status(400).json({ error: 'Не указан сотрудник' });
  const machines = connectedMachines().filter((m) => m.userId === target && (!host || m.hostname === host));
  const allowed = machines.filter((m) => m.canElevate !== false);
  const out = JSON.stringify({ type: 'force-update' });
  let sent = 0;
  for (const m of allowed) for (const ws of m.sockets) { sendTo(ws, out); sent += 1; }
  logServer('INFO', 'force_update_requested', { adminId: req.user.id, userId: target, host, connections: sent, noRights: machines.length - allowed.length });
  if (!machines.length) return res.status(409).json({ error: 'Этот клиент сейчас не в сети' });
  if (!sent) return res.status(409).json({ error: NO_RIGHTS_TEXT });
  res.json({ ok: true, sent });
});

// Все отстающие разом. Здесь осторожнее, чем с одной машиной: команду получают только те, про
// кого точно известно, что обновление у них встанет. Остальных считаем и называем в ответе.
app.post('/api/admin/force-update-all', auth, requireCapability('can_admin'), (req, res) => {
  const out = JSON.stringify({ type: 'force-update' });
  const result = { ok: true, sent: 0, noRights: 0, unknown: 0, current: 0, skipped: [] };
  for (const m of connectedMachines()) {
    if (!isOutdated(m)) { result.current += 1; continue; }
    if (m.canElevate === true) {
      for (const ws of m.sockets) sendTo(ws, out);
      result.sent += 1;
      continue;
    }
    if (m.canElevate === false) result.noRights += 1; else result.unknown += 1;
    result.skipped.push({ user: m.user, hostname: m.hostname, reason: m.canElevate === false ? 'noRights' : 'unknown' });
  }
  logServer('INFO', 'force_update_all_requested', {
    adminId: req.user.id, sent: result.sent, noRights: result.noRights, unknown: result.unknown, current: result.current,
  });
  res.json(result);
});

// Запрос журнала с машины сотрудника — клиент пришлёт его на /api/client-log-file (см. выше).
app.post('/api/admin/request-log', auth, requireCapability('can_admin'), (req, res) => {
  const { userId, host } = req.body || {};
  const target = toUserId(userId);
  if (!target) return res.status(400).json({ error: 'Не указан сотрудник' });
  const out = JSON.stringify({ type: 'send-log' });
  let sent = 0;
  for (const [ws, meta] of connMeta) {
    if (meta.userId !== target) continue;
    if (host && meta.hostname !== host) continue;
    sendTo(ws, out);
    sent += 1;
  }
  logServer('INFO', 'client_log_requested', { adminId: req.user.id, userId: target, host });
  if (!sent) return res.status(409).json({ error: 'Этот клиент сейчас не в сети' });
  res.json({ ok: true });
});

// ---------- Сертификат сервера (раздел "Сертификат" в панели) ----------
// Маршруты /api/admin/tls — lib/tls.js.
tlsModule.registerRoutes(app, { auth, requireCapability });

// ---------- Версии клиента: выкладка, откат, удаление (раздел "Клиенты" в панели) ----------
// Маршруты /api/admin/releases — lib/releases.js. Выкладка версии — это запуск программы на всех
// ПК, поэтому она подтверждается паролем администратора ЗАНОВО: открытого окна панели или
// украденного токена для неё мало. Попытки считаются тем же счётчиком, что и вход, — подбирать
// пароль через эту точку не быстрее, чем через экран входа.
function confirmPassword(req, password) {
  if (typeof password !== 'string' || !password) return { status: 400, error: 'Введите свой пароль: выкладка версии подтверждается паролем администратора' };
  const username = req.user.username;
  const lockedSec = checkLoginLock(username);
  if (lockedSec) return { status: 429, error: `Слишком много неверных попыток, повторите через ${lockedSec} сек.` };
  const row = getUserByName.get(username);
  if (!row || !bcrypt.compareSync(password, row.password_hash)) {
    registerLoginFail(username);
    logServer('WARN', 'release_password_failed', { adminId: req.user.id, username, ip: req.ip });
    // 403, а не 401: 401 панель понимает как «сеанс кончился».
    return { status: 403, error: 'Пароль неверный' };
  }
  clearLoginFails(username);
  return null;
}
createReleases({ updatesDir, logServer }).registerRoutes(app, { auth, requireCapability, confirmPassword });


app.get('/api/admin/stats', auth, requireCapability('can_admin'), (req, res) => {
  const onlineUserIds = new Set();
  for (const meta of connMeta.values()) onlineUserIds.add(meta.userId);
  res.json({
    usersTotal: countUsers.get().c,
    onlineNow: onlineUserIds.size,
    departmentsTotal: departmentsCount.get().c,
    messagesTotal: messagesCount.get().c,
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// Логи читаются прямо из дневных файлов (см. logFilePath в lib/log.js), без отдельной БД-таблицы под них —
// для 20-200 человек файл за день весит от силы сотни КБ, гонять его целиком в память при каждом
// открытии панели не проблема, а второе хранилище логов ради этого не оправдано.
app.get('/api/admin/logs', auth, requireCapability('can_admin'), (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day) ? req.query.day : dayStamp();
  const typeFilter = ['server', 'client'].includes(req.query.type) ? req.query.type : 'all';
  const levelFilter = ['INFO', 'WARN', 'ERROR'].includes(req.query.level) ? req.query.level : 'all';
  let entries = [];
  for (const source of ['server', 'client']) {
    if (typeFilter !== 'all' && typeFilter !== source) continue;
    const filePath = logFilePath(source, day);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const parsed = parseLogLine(line, source);
      if (parsed) entries.push(parsed);
    }
  }
  // Фильтр по уровню — "от" (WARN означает WARN и выше), а не точное совпадение: так выбор
  // "Предупреждения и ошибки" в панели действительно скрывает только шумные INFO-записи.
  const LEVEL_RANK = { INFO: 0, WARN: 1, ERROR: 2 };
  if (levelFilter !== 'all') entries = entries.filter((e) => (LEVEL_RANK[e.level] ?? 0) >= LEVEL_RANK[levelFilter]);
  entries.sort((a, b) => (a.ts < b.ts ? 1 : -1)); // новые сверху
  res.json({ entries: entries.slice(0, LOG_VIEW_LIMIT), truncated: entries.length > LOG_VIEW_LIMIT, total: entries.length });
});

// ---------- HTTPS ----------
// Сертификат: откуда берётся, проверка при запуске, замена на ходу — lib/tls.js.

const server = tlsModule.createServer(app);
const wss = new WebSocketServer({ server });

const online = new Map();   // userId -> Set(ws)              — для маршрутизации сообщений
const connMeta = new Map(); // ws -> { userId, hostname, state } — для presence (может быть несколько ПК на юзера)

// Присутствие без WebSocket — см. /api/presence/heartbeat выше. userId -> { hostname, lastSeen }.
// Ровно одна отметка на человека: веб-панель у него одна, а если он к тому же сидит в клиенте,
// его хосты из connMeta добавятся к этой отметке обычным порядком.
const webPresence = new Map();
const WEB_PRESENCE_TTL_MS = 60000;   // отметка живёт минуту без продления
const PRESENCE_SWEEP_MS = 15000;     // как часто выметаем протухшие

function sweepWebPresence() {
  const deadline = Date.now() - WEB_PRESENCE_TTL_MS;
  let changed = false;
  for (const [userId, entry] of webPresence) {
    if (entry.lastSeen < deadline) { webPresence.delete(userId); changed = true; }
  }
  if (changed) broadcastPresence();
}
setInterval(sweepWebPresence, PRESENCE_SWEEP_MS).unref();

// ---------- Короткий обрыв — не «вышел из сети» ----------
// Соединение клиента рвётся и без того, чтобы человек уходил: сеть моргнула, промежуточное
// оборудование (прокси, межсетевой экран) закрыло долгое соединение. Клиент переподключается сам
// через пару секунд, но коллеги успевали увидеть «не в сети → в сети» — статусы моргали, причём у
// целой группы сразу, если связь рвалась у неё одновременно. Поэтому последнее соединение человека,
// закрывшись, ещё OFFLINE_GRACE_MS держит его прежний статус; вернулся за это время — никто ничего
// не заметил, не вернулся — уходит «не в сети», как раньше. Переопределяется PRESENCE_GRACE_MS (мс).
const graceEnv = process.env.PRESENCE_GRACE_MS;
const OFFLINE_GRACE_MS = graceEnv !== undefined && graceEnv !== '' && Number(graceEnv) >= 0 ? Number(graceEnv) : 20000;
const recentlyGone = new Map(); // userId -> { until, state, idleSince, hosts: [...] }
// Недавние отправки по номеру от клиента ("userId:cid" -> { out, at }) — чтобы повтор не записался
// дважды (см. обработку 'send'). Живёт в памяти: последних RECENT_SENDS_MAX хватает с запасом —
// клиент повторяет в пределах часов, а не недель.
const recentSends = new Map();
const RECENT_SENDS_MAX = 5000;

// Обрыв связи — закрытие без прощания (1006) или с ошибкой. Обычные закрытия (окно чата закрыли,
// клиент вышел) не пишем: их тысячи, и они ничего не говорят. Адрес — чтобы было видно, общая ли
// у оборвавшихся подсеть (например, все за одним прокси).
const NORMAL_CLOSE_CODES = new Set([1000, 1001, 1005]);

// ---------- Статус переживает перезапуск службы ----------
// «В сети с», «отошёл с», «не в сети с» раньше жили только в памяти процесса, и после перезапуска
// службы — в том числе при каждом обновлении сервера — отсчёт у всех начинался заново. Теперь
// статус и момент его смены пишутся в базу (presence_state) при каждой смене и читаются при запуске.
//
// После перезапуска клиенты переподключаются не мгновенно (до 10 секунд между попытками), поэтому
// те, кто был в сети, ещё STARTUP_GRACE_MS числятся с прежним статусом — так же, как при коротком
// обрыве (см. recentlyGone): вернулся за это время — отсчёт продолжается, а не начинается заново.
// Переопределяется PRESENCE_STARTUP_GRACE_MS (мс).
const startupGraceEnv = process.env.PRESENCE_STARTUP_GRACE_MS;
const STARTUP_GRACE_MS = startupGraceEnv !== undefined && startupGraceEnv !== '' && Number(startupGraceEnv) >= 0 ? Number(startupGraceEnv) : 60000;
const lastIdleSince = new Map(); // userId -> с какого момента человек «отошёл» (пока он «отошёл»)
// Последние ПК, с которых человек был в «Искре» (без веб-панели и «неизвестного ПК»). Нужны тем, кто
// не в сети: «Искра» могла не запуститься или упасть, а компьютер включён — администратор видит имя
// ПК в подсказке и может подключиться (просьба пользователя 2026-10-22). В базе — в presence_state.hosts
// строки со статусом offline (раньше там был пустой список), поэтому переживает перезапуск службы.
const lastHosts = new Map(); // userId -> [имя ПК, ...]
// Имена ПК, с которых подключался клиент сборки linux (Astra): удалённый доступ к ним — x11vnc с общим
// паролем, без плагина шифрования UltraVNC, и администратору это нужно знать до подключения (см.
// linuxHosts в presenceSnapshot, connectToPc в roster.js клиента). Только в памяти: после перезапуска
// сервера ПК снова попадёт сюда, как только его клиент подключится.
const linuxHostNames = new Set();
function clientHostsOf(hosts) {
  return [...hosts].filter((h) => h && h !== ADMIN_WEB_HOSTNAME && h !== 'неизвестный ПК');
}
const savePresenceStmt = db.prepare(`
  INSERT INTO presence_state (user_id, state, since, idle_since, hosts) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, since = excluded.since, idle_since = excluded.idle_since, hosts = excluded.hosts
`);
function savePresence(userId, state, since, idleSince, hosts) {
  try { savePresenceStmt.run(userId, state, since, idleSince || null, JSON.stringify(hosts || [])); }
  catch (err) { logServer('WARN', 'presence_save_failed', { userId, message: err.message }); }
}

// Отправка в сокет всегда через это, а не ws.send() напрямую. Между обрывом связи и событием
// 'close' сокет какое-то время ещё числится в connMeta, но писать в него уже нельзя — а рассылок
// "всем подключённым" здесь много, и попасть в этот промежуток тем легче, чем больше людей онлайн.
// Ошибку при этом гасим: недоставленное сообщение отдельному отвалившемуся клиенту не повод
// прерывать рассылку остальным.
function sendTo(ws, payload) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  try { ws.send(payload); } catch { /* сокет закрылся между проверкой и отправкой */ return; }
  const meta = connMeta.get(ws);
  metrics.ws('out', payload, meta && meta.name);
}
function sendToAll(payload) {
  for (const ws of connMeta.keys()) sendTo(ws, payload);
}
function sendToUser(userId, payload) {
  const conns = online.get(userId);
  if (conns) for (const ws of conns) sendTo(ws, payload);
}
// Отключить все окна сотрудника — после смены пароля или удаления учётки. Клиент переподключится
// со старым токеном, получит отказ и попросит войти заново. Отметка веб-панели тоже гасится.
function dropConnections(userId) {
  for (const ws of online.get(userId) || []) ws.terminate();
  if (webPresence.delete(userId)) broadcastPresence();
}

// Кэш id всех пользователей — чтобы presenceSnapshot() не делал SELECT по таблице users на каждый
// вызов (а вызывается он на каждое presence-событие: подключение/отключение/каждый статус-тик от
// клиентов, т.е. часто). Сбрасывается при создании/удалении пользователя.
let allUserIdsCache = null;
function getAllUserIds() {
  if (!allUserIdsCache) allUserIdsCache = db.prepare('SELECT id FROM users').all().map((r) => r.id);
  return allUserIdsCache;
}
function invalidateUserIdsCache() { allUserIdsCache = null; }

// userId -> { state, since } — момент последней смены АГРЕГИРОВАННОГО (по всем подключениям
// пользователя) статуса. Живёт в памяти процесса (не в БД), поэтому переживает переподключения
// конкретных WS, но не перезапуск сервера — после рестарта отсчёт для всех начнётся заново.
const statusSince = new Map();

// Статусы с прошлого запуска (см. «Статус переживает перезапуск службы» выше).
(function restorePresence() {
  const now = Date.now();
  let rows = [];
  try { rows = db.prepare('SELECT user_id, state, since, idle_since, hosts FROM presence_state').all(); }
  catch (err) { logServer('WARN', 'presence_restore_failed', { message: err.message }); }
  let restored = 0;
  for (const r of rows) {
    if (!['active', 'idle', 'offline'].includes(r.state) || !Number.isFinite(r.since)) continue;
    statusSince.set(r.user_id, { state: r.state, since: r.since });
    let saved = [];
    try { saved = JSON.parse(r.hosts || '[]'); } catch { /* испорчено — без имён ПК */ }
    const known = Array.isArray(saved) ? clientHostsOf(saved.map(String)) : [];
    if (known.length) lastHosts.set(r.user_id, known);
    if (r.state === 'idle' && r.idle_since) lastIdleSince.set(r.user_id, r.idle_since);
    if (r.state !== 'offline' && STARTUP_GRACE_MS > 0) {
      let hosts = [];
      try { hosts = JSON.parse(r.hosts || '[]'); } catch { /* испорчено — без имён ПК */ }
      recentlyGone.set(r.user_id, {
        until: now + STARTUP_GRACE_MS,
        state: r.state,
        idleSince: r.state === 'idle' ? r.idle_since : null,
        hosts: Array.isArray(hosts) && hosts.length ? hosts.map(String) : ['неизвестный ПК'],
      });
      restored += 1;
    }
  }
  if (restored) setTimeout(() => broadcastPresence(), STARTUP_GRACE_MS + 50).unref();
})();

function presenceSnapshot() {
  const onlineByUser = new Map(); // не путать с внешней online (userId -> Set(ws) для маршрутизации)
  // Сначала отметки веб-панели, потом живые сокеты: если человек одновременно и в панели, и в
  // клиенте, его хосты сложатся, а состояние определит клиент (сокет знает про "отошёл", панель нет).
  const webDeadline = Date.now() - WEB_PRESENCE_TTL_MS;
  for (const [userId, entry] of webPresence) {
    if (entry.lastSeen < webDeadline) continue; // протухла, но подметальщик до неё ещё не дошёл
    onlineByUser.set(userId, { state: 'active', hosts: new Set([entry.hostname]), idleSince: null });
  }
  for (const meta of connMeta.values()) {
    if (!onlineByUser.has(meta.userId)) onlineByUser.set(meta.userId, { state: 'offline', hosts: new Set(), idleSince: null });
    const entry = onlineByUser.get(meta.userId);
    entry.hosts.add(meta.hostname || 'неизвестный ПК');

    // Живое соединение — это уже «в сети». Раньше состояние выводилось ТОЛЬКО из
    // meta.state, и запись оставалась 'offline', если состояние оказывалось
    // чем-то третьим: человек значился не в сети, хотя его сокет висел прямо
    // здесь, в этом же цикле. Теперь «не в сети» может получиться единственным
    // способом — когда соединений нет вовсе.
    if (meta.state === 'idle') {
      if (entry.state !== 'active') {
        entry.state = 'idle';
        // Если у пользователя несколько ПК и оба "отошли" — берём более раннее время, т.е. самый
        // давний по времени переход в AFK (человек отошёл ото всех, начиная с этого момента).
        if (meta.idleSince && (!entry.idleSince || meta.idleSince < entry.idleSince)) entry.idleSince = meta.idleSince;
      }
    } else {
      entry.state = 'active';
      entry.idleSince = null;
    }
  }

  // Только что потерявшие связь — с прежним статусом, пока не вышел срок (см. OFFLINE_GRACE_MS).
  const now = Date.now();
  for (const [userId, gone] of recentlyGone) {
    if (onlineByUser.has(userId) && onlineByUser.get(userId).hosts.size) { recentlyGone.delete(userId); continue; }
    if (gone.until <= now) { recentlyGone.delete(userId); continue; }
    if (!onlineByUser.has(userId)) onlineByUser.set(userId, { state: gone.state, hosts: new Set(gone.hosts), idleSince: gone.idleSince });
  }

  const result = {};
  for (const uid of getAllUserIds()) {
    const entry = onlineByUser.get(uid);
    const state = entry ? entry.state : 'offline';
    if (entry) {
      const known = clientHostsOf(entry.hosts);
      if (known.length) lastHosts.set(uid, known);
    }
    // «Отошёл с» — помним, пока человек отошёл: переподключившееся окно продолжит отсчёт, а не
    // начнёт его заново (см. status в handleClientMessage).
    if (state === 'idle') { if (entry.idleSince) lastIdleSince.set(uid, entry.idleSince); }
    else lastIdleSince.delete(uid);
    const prev = statusSince.get(uid);
    if (!prev || prev.state !== state) {
      statusSince.set(uid, { state, since: now });
      savePresence(uid, state, now, state === 'idle' ? entry.idleSince : null, entry ? [...entry.hosts] : (lastHosts.get(uid) || []));
    }
    result[uid] = {
      state,
      hosts: entry ? [...entry.hosts] : [],
      idleSince: entry ? entry.idleSince : null,
      since: statusSince.get(uid).since, // с какого момента текущий статус действует — для тултипа в клиенте
    };
    // Только у тех, кто не в сети: у остальных живые имена ПК и так в hosts, а лишнее поле давало бы
    // лишние рассылки изменений (см. broadcastPresence). hosts у них остаётся пустым — по нему клиент
    // решает, можно ли писать человеку.
    if (state === 'offline' && lastHosts.has(uid)) result[uid].lastHosts = lastHosts.get(uid);
    // ПК на Astra Linux среди его ПК — поле только когда такие есть (иначе лишние рассылки изменений).
    const linux = [...(entry ? entry.hosts : (lastHosts.get(uid) || []))].filter((h) => linuxHostNames.has(h));
    if (linux.length) result[uid].linuxHosts = linux;
  }
  return result;
}

// Клиенты присылают свой статус каждые 15 секунд, и раньше КАЖДЫЙ такой тик рассылал полный
// снимок присутствия всем подключённым. При 200 сотрудниках это 200 снимков в 15 секунд, каждый
// размером со список всех пользователей, каждый — всем 200 адресатам: трафик растёт как квадрат
// численности, хотя сам статус почти всегда не меняется. Сравниваем с прошлым снимком и молчим,
// если он тот же — рассылка идёт только когда кто-то реально появился, отошёл или отключился.
//
// Но и реальная смена у одного человека рассылала список на всех (~11 КБ) каждому окну: журнал
// 2026-10-21 — 126 МБ в час, около 3 ГБ в сутки. Теперь подключения с presence=delta (клиент 1.0.31+,
// веб-панель) получают только изменившихся — сотню-другую байт; null — учётку удалили. Полный список
// им уходит один раз, при подключении. Клиентам до 1.0.31 — по-прежнему полный список.
let lastPresencePayload = null;
let lastPresenceByUser = {}; // id → JSON статуса из прошлой рассылки: с чем сравнивать
function broadcastPresence() {
  const users = presenceSnapshot();
  const payload = JSON.stringify({ type: 'presence', users });
  if (payload === lastPresencePayload) return;
  lastPresencePayload = payload;
  const changed = {};
  const byUser = {};
  for (const [uid, p] of Object.entries(users)) {
    byUser[uid] = JSON.stringify(p);
    if (lastPresenceByUser[uid] !== byUser[uid]) changed[uid] = p;
  }
  for (const uid of Object.keys(lastPresenceByUser)) if (!(uid in byUser)) changed[uid] = null;
  lastPresenceByUser = byUser;
  const delta = JSON.stringify({ type: 'presence-delta', users: changed });
  for (const [ws, meta] of connMeta) {
    if (meta.presenceMode === 'none') continue;
    sendTo(ws, meta.presenceMode === 'delta' ? delta : payload);
  }
}

// Оповещаем всех подключённых клиентов, что список пользователей/отделов/ролей изменился —
// клиент сам решает, что переспросить (роль/имя/список), без необходимости перезаходить в аккаунт.
// Счётчик версии списка пользователей/отделов — растёт на каждое изменение (см. вызовы ниже) и
// используется как ETag для GET /api/users и /api/departments (см. эти маршруты выше). Ростер
// опрашивает оба раз в 20 секунд на каждого клиента — при 20-200 сотрудниках это не проблема, но
// с ростом штата отдавать одинаковый JSON заново на каждый пустой тик бессмысленно: с ETag сервер
// в подавляющем большинстве тиков просто отвечает 304 без сборки списка и передачи тела.
let usersVersion = 0;
function broadcastUsersChanged() {
  usersVersion++;
  sendToAll(JSON.stringify({ type: 'users-changed' }));
}

// Группа создана/переименована/у неё поменялись участники/её удалили — оповещаем ВСЕХ подключённых
// (не только текущих/бывших участников — проще и надёжнее целевой рассылки, а список групп у
// каждого клиента крошечный, перезапросить его не накладно), клиент сам решает, актуально ли это
// для него, и просто перезапрашивает /api/groups.
function broadcastGroupsChanged() {
  sendToAll(JSON.stringify({ type: 'groups-changed' }));
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token');
  // Имя ПК присылает сам клиент, то есть доверять ему нельзя: обрезаем по длине, чтобы через него
  // нельзя было раздуть снимок присутствия (он рассылается всем) или дневной лог сервера.
  const hostname = (url.searchParams.get('host') || 'неизвестный ПК').slice(0, 64);
  // Версия клиента и трек сборки — чтобы администратор видел в панели, у кого что установлено и до
  // кого обновление ещё не доехало. Как и имя ПК, приходят от клиента, поэтому обрезаем по длине.
  const appVersion = (url.searchParams.get('ver') || '').slice(0, 20) || null;
  const buildTrack = (url.searchParams.get('track') || '').slice(0, 20) || null;
  // Сможет ли клиент сам поставить обновление (есть ли у сотрудника права администратора на этом
  // ПК): '1' — да, '0' — нет. Клиенты до 1.0.26 этого не сообщают — тогда null, «неизвестно».
  const adm = url.searchParams.get('adm');
  // Как присылать статусы «в сети» (см. broadcastPresence): 'delta' — полный список при подключении,
  // дальше только изменившиеся (клиент 1.0.31+, веб-панель); 'none' — не присылать (окно рассылки);
  // без ключа — как раньше, полный список при каждой смене (клиенты до 1.0.31).
  const presenceParam = url.searchParams.get('presence');
  const presenceMode = presenceParam === 'delta' || presenceParam === 'none' ? presenceParam : 'full';
  const canElevate = adm === '1' ? true : adm === '0' ? false : null;
  const user = userFromToken(token);
  if (!user) { logServer('WARN', 'ws_auth_failed', { ip: req.socket.remoteAddress }); return ws.close(); }

  // Сокет без обработчика 'error' — это падение всего сервера: 'error' на EventEmitter без
  // слушателя превращается в исключение, а неперехваченное исключение у нас завершает процесс
  // (см. process.on('uncaughtException') в начале файла). А прилетает такой 'error' в самой
  // обычной ситуации: ECONNRESET, когда клиентский ПК выключили или он потерял сеть, не успев
  // корректно закрыть соединение. То есть один погасший в неудачный момент Windows-клиент мог
  // уронить мессенджер у всей организации.
  ws.on('error', (err) => logServer('WARN', 'ws_error', { userId: user.id, message: err.message }));

  if (!online.has(user.id)) online.set(user.id, new Set());
  online.get(user.id).add(ws);
  // Новое соединение начинает с прежнего статуса человека: если он числится «отошёл», то и окно —
  // «отошёл» с тем же моментом, пока клиент не прислал свой статус. Иначе после переподключения он
  // на долю секунды становился «в сети», и отсчёт «отошёл с» начинался заново.
  const idleSince = lastIdleSince.get(user.id) || null;
  if (buildTrack === 'linux' && hostname) linuxHostNames.add(hostname);
  connMeta.set(ws, { userId: user.id, name: user.display_name, hostname, appVersion, buildTrack, canElevate, presenceMode, state: idleSince ? 'idle' : 'active', lastSeen: Date.now(), lastPong: Date.now(), idleSince });
  // Ответ на служебный ping (см. «Не дать промежуточному оборудованию…» ниже) — признак, что клиент жив.
  ws.on('pong', () => { const m = connMeta.get(ws); if (m) m.lastPong = Date.now(); });
  metrics.wsConnect();
  // Продление входа (2026-10-08): токен выдаётся на 30 дней, и клиент, который месяц не перезаходил, вылетал
  // на экран входа. Окно подключается — если его токену больше суток, сервер выдаёт свежий, окно его
  // сохраняет. Так у работающих клиентов вход не кончается никогда, а у выключенного больше 30 дней — кончается.
  try {
    const { iat } = jwt.decode(token) || {};
    if (iat && Date.now() / 1000 - iat > 24 * 3600) sendTo(ws, JSON.stringify({ type: 'token', token: issueToken(user.id) }));
  } catch (err) { logServer('WARN', 'token_renew_failed', { userId: user.id, message: err.message }); }
  // Снимок присутствия этому сокету — обязательно отдельно от broadcastPresence(): та теперь молчит,
  // когда снимок не изменился (см. её комментарий), а при втором подключении с того же ПК он и не
  // меняется — новое окно осталось бы вообще без списка, кто сейчас в сети.
  if (presenceMode !== 'none') sendTo(ws, JSON.stringify({ type: 'presence', users: presenceSnapshot() }));
  broadcastPresence();

  ws.on('message', (raw) => {
    metrics.ws('in', raw, user.display_name);
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    // Всё тело обработчика — под try: исключение здесь ничем не перехватывается и убивает процесс.
    // Достаточно было прислать, например, {"type":"send","to":{},"text":"x"} — объект вместо числа
    // роняет привязку параметров в драйвере базы, и сервер выключался. То есть любой вошедший
    // сотрудник (или тот, кто добрался до порта) мог погасить мессенджер одной строкой.
    try {
      // Права — свежие из базы на каждое сообщение, как у HTTP (auth выше): снятое право
      // администратора иначе продолжало бы действовать в уже открытом окне до переподключения.
      const fresh = getUserById.get(user.id);
      if (!fresh) return ws.terminate();
      handleClientMessage(ws, fresh, msg);
    } catch (err) {
      logServer('ERROR', 'ws_message_failed', { userId: user.id, type: msg && msg.type, message: err.message });
    }
  });

  const openedAt = Date.now();
  const ip = req.socket.remoteAddress;
  ws.on('close', (code) => {
    const meta = connMeta.get(ws);
    online.get(user.id)?.delete(ws);
    const lastOne = online.get(user.id)?.size === 0;
    if (lastOne) online.delete(user.id);
    connMeta.delete(ws);
    metrics.wsClose(!NORMAL_CLOSE_CODES.has(code));
    if (!NORMAL_CLOSE_CODES.has(code)) {
      logServer('WARN', 'ws_dropped', { userId: user.id, hostname, ip, code, aliveSec: Math.round((Date.now() - openedAt) / 1000) });
    }
    // Последнее соединение человека — держим его статус ещё немного: вдруг сейчас переподключится.
    if (lastOne && meta && OFFLINE_GRACE_MS > 0) {
      recentlyGone.set(user.id, {
        until: Date.now() + OFFLINE_GRACE_MS,
        state: meta.state === 'idle' ? 'idle' : 'active',
        idleSince: meta.state === 'idle' ? meta.idleSince : null,
        hosts: [meta.hostname || 'неизвестный ПК'],
      });
      setTimeout(broadcastPresence, OFFLINE_GRACE_MS + 50).unref();
    }
    broadcastPresence();
  });
});

// Ошибка самого сервера WebSocket (не отдельного соединения) — тоже обязана иметь слушателя,
// иначе она всплывает как неперехваченное исключение и гасит процесс.
wss.on('error', (err) => logServer('ERROR', 'wss_error', { message: err.message }));

// Вынесено из wss.on('connection') отдельной функцией, чтобы её вызов можно было целиком обернуть
// в try/catch выше. Все входящие поля здесь — из сети, поэтому каждое приводится к ожидаемому типу
// явно (см. toUserId/toRoom), а не подставляется в SQL как пришло.
function toUserId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function toRoom(v) {
  return typeof v === 'string' && v.length && v.length <= 64 ? v : null;
}

// Соединение, с которого человек что-то сделал (печатает, отправил), — «в сети». Достаточно этого
// одного сокета: в снимке присутствия любое активное соединение делает человека «в сети».
function markSocketActive(ws) {
  const meta = connMeta.get(ws);
  if (!meta || meta.state !== 'idle') return;
  meta.state = 'active';
  meta.idleSince = null;
  meta.lastSeen = Date.now();
  broadcastPresence();
}

function handleClientMessage(ws, user, msg) {
    if (!msg || typeof msg !== 'object') return;

    // Состояние обновления машины (клиент 1.0.30+, окно списка): для панели «Клиенты». Берём только
    // известные поля и короткие строки — это показывается администратору как есть.
    if (msg.type === 'client-status') {
      const meta = connMeta.get(ws);
      const u = msg.updater && typeof msg.updater === 'object' ? msg.updater : null;
      if (meta && u) {
        const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
        const last = u.last && typeof u.last === 'object' ? u.last : null;
        meta.updater = {
          plan: ['self', 'task', 'none'].includes(u.plan) ? u.plan : null,
          last: last ? {
            state: str(last.state, 20),
            version: str(last.version, 20),
            from: str(last.from, 20),
            detail: str(last.detail, 200),
            at: Number.isFinite(last.at) ? last.at : null,
          } : null,
          reportedAt: Date.now(),
        };
      }
      return;
    }

    if (msg.type === 'status') {
      const meta = connMeta.get(ws);
      if (meta) {
        const newState = msg.state === 'idle' ? 'idle' : 'active';
        // Момент перехода в AFK. Если человек уже числится «отошёл» (окно переподключилось после
        // обрыва или перезапуска службы) — прежний момент, иначе отсчёт начинался бы заново.
        if (newState === 'idle' && meta.state !== 'idle') meta.idleSince = lastIdleSince.get(user.id) || Date.now();
        if (newState === 'active') meta.idleSince = null;
        meta.state = newState;
        meta.lastSeen = Date.now();
      }
      broadcastPresence();
      return;
    }

    // Печатает или отправляет — значит, человек за компьютером, даже если его клиент ещё числит его
    // «отошёл»: клиент сообщает бездействие по таймеру раз в 15 секунд (startIdleWatch в main.js),
    // и вернувшийся к ПК человек успевал написать раньше очередной отметки. Получатель тогда
    // секунды видел у автора «отошёл» рядом с только что пришедшим сообщением (жалоба 2026-11-27).
    // Теперь «в сети» уходит сразу — раньше самого сообщения: broadcastPresence синхронна.
    if (msg.type === 'typing' || msg.type === 'send') markSocketActive(ws);

    // "Печатает..." — ничего не сохраняем, чистый ретранслятор с throttle на СТОРОНЕ КЛИЕНТА
    // (см. sendTyping в chat.html); индикатор у получателя гаснет сам по таймауту без нового
    // события, так что явного "закончил печатать" сигнала не нужно.
    if (msg.type === 'typing') {
      const room = toRoom(msg.room);
      const to = toUserId(msg.to);
      const out = JSON.stringify({ type: 'typing', room, from_id: user.id, from_user: user.display_name });
      if (isGroupRoom(room)) {
        // Только участникам группы, а не буквально всем (как для 'general') — иначе кто угодно
        // подключённый увидел бы, что кто-то печатает в группе, где его самого нет.
        // Проверка членства обязательна и здесь: без неё посторонний, подставив id группы, узнавал
        // бы её состав по тому, кому доставился его собственный «печатает».
        const groupId = groupIdFromRoom(room);
        if (!isGroupMemberStmt.get(groupId, user.id)) return;
        for (const uid of groupMemberIds(groupId)) {
          if (uid === user.id) continue;
          sendToUser(uid, out);
        }
      } else if (room) {
        for (const [c, meta] of connMeta) { if (meta.userId !== user.id) sendTo(c, out); }
      } else if (to) {
        sendToUser(to, out);
      }
      return;
    }

    // Группа прочитана до upTo (created_at последнего увиденного) — для счётчика непрочитанного у групп.
    if (msg.type === 'read' && typeof msg.room === 'string') {
      const upTo = Number(msg.upTo);
      if (!isGroupRoom(msg.room) || !Number.isFinite(upTo) || upTo <= 0) return;
      const gid = groupIdFromRoom(msg.room);
      if (!isGroupMemberStmt.get(gid, user.id)) return;
      markGroupRead.run(user.id, gid, Math.min(upTo, Date.now()));
      return;
    }
    if (msg.type === 'read') {
      const peer = toUserId(msg.peer);
      const upTo = Number(msg.upTo);
      if (!peer || !Number.isFinite(upTo) || upTo <= 0) return;
      const info = markDmRead.run(Date.now(), peer, user.id, upTo);
      if (info.changes > 0) {
        // Сообщаем автору (peer), что я прочитал его сообщения по upTo включительно — если он сейчас
        // онлайн, его открытое окно переписки со мной сразу перекрасит галочки в синий.
        const out = JSON.stringify({ type: 'read-receipt', peer: user.id, upTo });
        sendToUser(peer, out);
      }
      return;
    }

    // Реакции — по одной эмодзи на пользователя на сообщение: повторный клик той же эмодзи снимает
    // реакцию, другой — заменяет. Рассылаем ПОЛНЫЙ актуальный набор реакций сообщения (а не дельту) —
    // проще и надёжнее инкрементального патча, а реакций на одном сообщении обычно немного.
    if (msg.type === 'react') {
      const messageId = toUserId(msg.messageId); // тот же критерий: целое положительное
      const emoji = typeof msg.emoji === 'string' ? msg.emoji.slice(0, 8) : '';
      if (!messageId || !emoji) return;
      const target = getMessageRoute.get(messageId);
      if (!target) return;
      // Реакция в группе — только от её участника: иначе посторонний мог бы и пометить чужое
      // сообщение, и по разосланному обновлению узнать, что за переписка скрывается за id.
      if (isGroupRoom(target.room) && !isGroupMemberStmt.get(groupIdFromRoom(target.room), user.id)) return;
      // В личной переписке реакцию может ставить только один из двух её участников.
      if (!target.room && target.from_id !== user.id && target.to_id !== user.id) return;
      const existing = getUserReactionOnMessage.get(messageId, user.id);
      if (existing && existing.emoji === emoji) deleteReaction.run(messageId, user.id);
      else upsertReaction.run(messageId, user.id, emoji, Date.now());
      const byEmoji = new Map();
      for (const r of reactionsForMessages.all(JSON.stringify([messageId]))) {
        if (!byEmoji.has(r.emoji)) byEmoji.set(r.emoji, []);
        byEmoji.get(r.emoji).push(r.user_id);
      }
      const reactions = [...byEmoji].map(([e, userIds]) => ({ emoji: e, userIds }));
      const out = JSON.stringify({ type: 'reaction', messageId, reactions });
      if (isGroupRoom(target.room)) {
        // Реакция в закрытой группе — только её участникам: раньше она уходила всем подключённым,
        // и по ней было видно, кто и когда отвечает в группе, где тебя нет.
        for (const uid of groupMemberIds(groupIdFromRoom(target.room))) sendToUser(uid, out);
      } else if (target.room) {
        sendToAll(out);
      } else {
        const targets = new Set([...(online.get(target.to_id) || []), ...(online.get(target.from_id) || [])]);
        targets.forEach((c) => sendTo(c, out));
      }
      return;
    }

    // Правка своего сообщения — как в Telegram: исправить может только отправитель, у сообщения
    // появляется «изменено». Рассылается тем же адресатам, что и само сообщение (см. 'react' выше).
    // Ответы, которые цитируют это сообщение, хранят свой снимок текста (reply_snapshot) — их не трогаем.
    if (msg.type === 'edit') {
      const messageId = toUserId(msg.id); // тот же критерий: целое положительное
      const target = messageId ? getMessageForEdit.get(messageId) : null;
      if (!target || target.from_id !== user.id) return;
      // Писать туда отправитель должен мочь и сейчас: из группы его могли исключить.
      if (isGroupRoom(target.room) && !isGroupMemberStmt.get(groupIdFromRoom(target.room), user.id)) return;
      const text = typeof msg.text === 'string' ? msg.text.slice(0, 4000).trim() : '';
      const hasFiles = !!(target.files_json && target.files_json !== '[]') || !!target.file_url;
      if (!text && !hasFiles) return;
      const now = Date.now();
      updateMessageText.run(text, now, messageId);
      const out = JSON.stringify({ type: 'message_edited', id: messageId, text, edited_at: now });
      if (isGroupRoom(target.room)) {
        for (const uid of groupMemberIds(groupIdFromRoom(target.room))) sendToUser(uid, out);
      } else if (target.room) {
        sendToAll(out);
      } else {
        const targets = new Set([...(online.get(target.to_id) || []), ...(online.get(target.from_id) || [])]);
        targets.forEach((c) => sendTo(c, out));
      }
      logServer('INFO', 'message_edited', { userId: user.id, messageId });
      return;
    }

    // Удаление своего сообщения — без срока, в личке и в группе (решение пользователя 2026-10-22).
    // «Мягкое»: строка с текстом и файлами остаётся в базе (deleted_at), участникам она больше не
    // показывается, у получателя сообщение пропадает сразу; администратор видит его в «Переписках»
    // веб-панели с пометкой «удалено». Рассылка — тем же адресатам, что и само сообщение.
    // unread — личное сообщение получатель ещё не прочитал: его клиент убавит счётчик непрочитанных.
    if (msg.type === 'delete') {
      const messageId = toUserId(msg.id);
      const target = messageId ? getMessageForDelete.get(messageId) : null;
      if (!target || target.from_id !== user.id) return;
      if (isGroupRoom(target.room) && !isGroupMemberStmt.get(groupIdFromRoom(target.room), user.id)) return;
      const now = Date.now();
      if (!markMessageDeleted.run(now, messageId).changes) return;
      const out = JSON.stringify({
        type: 'message_deleted', id: messageId, from_id: target.from_id, to_id: target.to_id || null,
        room: target.room || null, unread: !!target.to_id && !target.read_at, deleted_at: now,
      });
      if (isGroupRoom(target.room)) {
        for (const uid of groupMemberIds(groupIdFromRoom(target.room))) sendToUser(uid, out);
      } else if (target.room) {
        sendToAll(out);
      } else {
        const targets = new Set([...(online.get(target.to_id) || []), ...(online.get(target.from_id) || [])]);
        targets.forEach((c) => sendTo(c, out));
      }
      logServer('INFO', 'message_deleted', { userId: user.id, messageId });
      return;
    }

    if (msg.type !== 'send') return;
    const room = toRoom(msg.room);
    const to = toUserId(msg.to);
    if (!room && !to) return;
    // «Центр» — служебный отправитель напоминаний, читать ему некому.
    if (to && to === systemUserId()) return;
    // Писать в группу может только её участник — молча игнорируем чужую попытку (не подсказываем
    // подбором id группы, что именно там за люди/переписка).
    if (isGroupRoom(room) && !isGroupMemberStmt.get(groupIdFromRoom(room), user.id)) return;
    const now = Date.now();
    const text = typeof msg.text === 'string' ? msg.text.slice(0, 4000).trim() : '';
    // Несколько файлов в одном сообщении: msg.files — массив; msg.file (в ед. числе) — старый формат,
    // поддерживаем на случай, если где-то остался не обновлённый клиент.
    const rawFiles = Array.isArray(msg.files) ? msg.files : (msg.file ? [msg.file] : []);
    const files = normalizeIncomingFiles(rawFiles, user);
    if (!text && !files.length) return;
    const filesJson = files.length ? JSON.stringify(files) : null;

    // Номер отправки от клиента (1.1.33+): клиент держит сообщение «отправляется», пока не увидит его
    // эхо с этим номером, а не дождался — шлёт ещё раз. Повтор того, что уже записано (эхо потерялось
    // на мёртвом соединении), не пишем второй раз — только снова отдаём эхо отправителю. Раньше
    // сообщение, отправленное в тихий обрыв сети, пропадало молча (найдено 2026-10-26 на Win7-ВМ).
    const cid = typeof msg.cid === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.cid) ? msg.cid : null;
    if (cid) {
      const seen = recentSends.get(`${user.id}:${cid}`);
      if (seen) { for (const c of online.get(user.id) || []) sendTo(c, seen.out); return; }
    }
    const remember = (out) => {
      if (!cid) return;
      recentSends.set(`${user.id}:${cid}`, { out, at: now });
      if (recentSends.size > RECENT_SENDS_MAX) recentSends.delete(recentSends.keys().next().value);
    };

    // Ответ на сообщение (reply) — снимок автора/текста делаем ЗДЕСЬ, на сервере (источник истины),
    // а не доверяем тому, что прислал клиент: то, на что отвечают, могло не быть у него в DOM
    // (старая страница пагинации), а после отправки должно остаться верным, даже если оригинал
    // потом станет недоступен клиенту.
    let replyToId = null, replySnapshot = null, replyOut = null;
    const replyToRaw = toUserId(msg.replyTo); // тот же критерий: целое положительное
    if (replyToRaw) {
      const target = getMessageForReply.get(replyToRaw);
      // Только то, что отправитель и так может прочитать: снимок текста уходит в ответ всем
      // адресатам, и по чужому id иначе вытаскивалось начало сообщения из чужой личной переписки.
      if (target && canReadMessage(user, target)) {
        const targetUser = getUserById.get(target.from_id);
        replyToId = target.id;
        replyOut = { id: target.id, from_user: targetUser ? targetUser.display_name : '?', text: (target.text || '').slice(0, 300) };
        replySnapshot = JSON.stringify({ from_user: replyOut.from_user, text: replyOut.text });
      }
    }

    if (room) {
      const info = insertMessage.run(user.id, room, null, text, filesJson, now, replyToId, replySnapshot);
      const out = JSON.stringify({ type: 'message', id: info.lastInsertRowid, room, from_id: user.id, from_user: user.display_name, text, files, created_at: now, reply: replyOut, ...(cid ? { cid } : {}) });
      remember(out);
      if (isGroupRoom(room)) {
        for (const uid of groupMemberIds(groupIdFromRoom(room))) sendToUser(uid, out);
      } else {
        sendToAll(out); // общая комната — всем
      }
    } else {
      const info = insertMessage.run(user.id, null, to, text, filesJson, now, replyToId, replySnapshot);
      const out = JSON.stringify({ type: 'message', id: info.lastInsertRowid, to_id: to, from_id: user.id, from_user: user.display_name, text, files, created_at: now, reply: replyOut, ...(cid ? { cid } : {}) });
      remember(out);
      const targets = new Set([...(online.get(to) || []), ...(online.get(user.id) || [])]);
      targets.forEach((c) => sendTo(c, out));
    }
}

// ---------- Не занят ли сервер ----------
// Сервер — один процесс: пока он занят чем-то тяжёлым (большой поиск по переписке, разбор файла),
// он не отвечает никому. Раз в секунду смотрим, насколько опоздал таймер; опоздание больше двух
// секунд пишем в журнал — по нему видно, была ли нагрузка в момент, когда «что-то тормозило».
const LOOP_CHECK_MS = 1000;
let loopExpected = Date.now() + LOOP_CHECK_MS;
// Тот же ежесекундный таймер снимает показатели «на сейчас» для раздела «Нагрузка»: подключения,
// люди на связи, опоздание таймера; раз в 10 секунд — память и загрузка процессора самим процессом.
let cpuPrev = process.cpuUsage();
let cpuPrevAt = Date.now();
let loopTicks = 0;
setInterval(() => {
  const lag = Math.max(0, Date.now() - loopExpected);
  if (lag > 2000) logServer('WARN', 'event_loop_lag', { lagMs: lag, connections: connMeta.size });
  loopExpected = Date.now() + LOOP_CHECK_MS;
  const gauges = { connections: connMeta.size, users: online.size, lagMaxMs: lag };
  if (++loopTicks % 10 === 0) {
    const usage = process.cpuUsage(cpuPrev);
    const elapsedMs = Date.now() - cpuPrevAt;
    cpuPrev = process.cpuUsage(); cpuPrevAt = Date.now();
    const mem = process.memoryUsage();
    gauges.cpuPct = elapsedMs > 0 ? Math.round((usage.user + usage.system) / 1000 / elapsedMs * 100) : 0;
    gauges.rssMb = Math.round(mem.rss / 1024 / 1024);
    gauges.heapMb = Math.round(mem.heapUsed / 1024 / 1024);
  }
  metrics.gauges(gauges);
}, LOOP_CHECK_MS).unref();

// Нагрузка переживает перезапуск службы (решение пользователя 2026-10-15): при запуске — последние
// сутки из базы, дальше раз в минуту изменившиеся минуты пишутся обратно, при остановке — тоже.
// Пропасть может только последняя минута, если процесс убьют без остановки.
const saveMetricMinute = db.prepare('INSERT INTO metrics_minutes (t, data) VALUES (?, ?) ON CONFLICT(t) DO UPDATE SET data = excluded.data');
const pruneMetricMinutes = db.prepare('DELETE FROM metrics_minutes WHERE t < ?');
try {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const rows = db.prepare('SELECT data FROM metrics_minutes WHERE t >= ? ORDER BY t').all(since);
  const loaded = metrics.load(rows.map((r) => { try { return JSON.parse(r.data); } catch { return null; } }));
  if (loaded) logServer('INFO', 'load_history_restored', { minutes: loaded });
} catch (err) {
  logServer('WARN', 'load_history_restore_failed', { message: String(err && err.message) });
}
function saveMetrics() {
  try {
    const list = metrics.takeDirty();
    if (!list.length) return;
    transaction(() => {
      for (const b of list) saveMetricMinute.run(b.t, JSON.stringify(b));
      pruneMetricMinutes.run(Date.now() - 24 * 60 * 60 * 1000 - 60 * 1000);
    })();
  } catch (err) {
    logServer('WARN', 'load_history_save_failed', { message: String(err && err.message) });
  }
}
// METRICS_SAVE_MS — только для тестов: им не ждать минуту.
setInterval(saveMetrics, Number(process.env.METRICS_SAVE_MS) || 60 * 1000).unref();
// Остановка службы (NSSM шлёт Ctrl+C) — дописываем последнюю минуту и выходим.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.once(sig, () => { saveMetrics(); process.exit(0); });
}

// Раз в час — сводка нагрузки за прошедший час в журнал: в памяти хранятся только последние сутки,
// а по журналу видна и история за прошлые дни (раздел «Логи», событие load_summary).
setInterval(() => logServer('INFO', 'load_summary', hourSummary(metrics.summary(60))), 60 * 60 * 1000).unref();

// Раздел «Нагрузка» панели: сводка за последние ?minutes= минут (по умолчанию час, не больше суток).
app.get('/api/admin/load', auth, requireCapability('can_admin'), (req, res) => {
  const minutes = Math.min(24 * 60, Math.max(5, Number(req.query.minutes) || 60));
  const s = metrics.summary(minutes);
  const mem = process.memoryUsage();
  res.json({
    ...s,
    groups: s.groups.slice(0, 40),
    clients: s.clients.slice(0, 20),
    now: {
      connections: connMeta.size,
      users: online.size,
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapMb: Math.round(mem.heapUsed / 1024 / 1024),
      uptimeSec: Math.round(process.uptime()),
    },
  });
});

// ---------- Не дать промежуточному оборудованию закрыть соединение ----------
// Журнал 2026-10-14: у клиентов, которые ходят через прокси (адрес 10.148.130.87), соединение
// рвалось каждые 9–13 секунд (ws_dropped, код 1006) — прокси закрывает подключение, по которому
// какое-то время ничего не шло, а клиент шлёт свой статус раз в 15 секунд. Отсюда моргание статусов.
// Поэтому сервер сам раз в WS_PING_MS шлёт по каждому соединению служебный ping: это несколько байт,
// клиент (Chromium) отвечает на него сам, без нашего кода — работает и с уже установленными
// клиентами. Переопределяется WS_PING_MS (мс), 0 — выключить.
const pingEnv = process.env.WS_PING_MS;
const WS_PING_MS = pingEnv !== undefined && pingEnv !== '' && Number(pingEnv) >= 0 ? Number(pingEnv) : 5000;
// Тот же ping — и проверка, что клиент жив: на ping клиент (Chromium) отвечает pong сам, любой версии.
// Нет ответа дольше WS_DEAD_MS — соединение мёртвое (выключили питание, выдернули кабель, пропала
// сеть): рвём его, и человек через OFFLINE_GRACE_MS уходит «не в сети». Раньше ответ не проверялся, и
// такое соединение снимала только подстраховка ниже — через 90 минут: всё это время человек числился
// «в сети» (найдено 2026-10-26 на Win7-ВМ: сеть оборвана на 3 минуты — сервер всё время показывал
// «в сети»). Переопределяется WS_DEAD_MS (мс); по умолчанию — 6 пропущенных ping, но не меньше 30 с.
const deadEnv = process.env.WS_DEAD_MS;
const WS_DEAD_MS = deadEnv !== undefined && deadEnv !== '' && Number(deadEnv) > 0 ? Number(deadEnv) : Math.max(30000, WS_PING_MS * 6);
if (WS_PING_MS > 0) {
  setInterval(() => {
    const now = Date.now();
    for (const [ws, meta] of connMeta) {
      if (ws.readyState !== ws.OPEN) continue;
      if (now - meta.lastPong > WS_DEAD_MS) {
        logServer('WARN', 'ws_no_pong', { userId: meta.userId, hostname: meta.hostname, silentSec: Math.round((now - meta.lastPong) / 1000) });
        ws.terminate(); // дальше — обычное закрытие: 'close', отсрочка OFFLINE_GRACE_MS, «не в сети»
        continue;
      }
      try { ws.ping(); } catch { /* сокет закрылся между проверкой и отправкой */ }
    }
  }, WS_PING_MS).unref();
}

// Подстраховка: если клиент отвалился без close-события, считаем его оффлайн через таймаут
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [ws, meta] of connMeta) {
    if (now - meta.lastSeen > IDLE_AFTER_MS * 3) { ws.terminate(); changed = true; }
  }
  if (changed) broadcastPresence();
}, 60000);

// ---------- Стартовый администратор ----------
// Создаётся один раз при запуске сервера, если в системе ещё нет НИ ОДНОГО пользователя с правом
// can_admin — читает логин/пароль из bootstrap-admin.js (см. bootstrap-admin.example.js — скопируйте
// его и заполните перед первым запуском). После того как через этот аккаунт создали настоящих
// админов — саму стартовую учётку можно и нужно удалить через веб-панель, файл при этом можно не
// трогать: повторно он ничего не создаст, пока в системе есть хотя бы один админ.
function ensureBootstrapAdmin() {
  const adminUsers = db.prepare('SELECT COUNT(*) c FROM users WHERE can_admin = 1').get().c;
  if (adminUsers > 0) return; // администратор уже есть — стартовый файл не нужен

  let seed = null;
  try { seed = require('./bootstrap-admin.js'); } catch { /* файла нет — см. предупреждение ниже */ }

  if (!seed || !seed.username || !seed.password) {
    console.warn(
      '\n⚠️  В системе нет ни одного администратора, а bootstrap-admin.js не найден (или заполнен неверно).\n' +
      '   Скопируйте bootstrap-admin.example.js в bootstrap-admin.js, укажите логин/пароль и перезапустите сервер.\n'
    );
    return;
  }
  if (seed.password.length < 4) {
    console.warn('\n⚠️  Пароль в bootstrap-admin.js короче 4 символов — стартовый админ не создан.\n');
    return;
  }

  const existing = getUserByName.get(seed.username);
  if (existing) {
    // Логин уже кем-то занят (не админом, иначе adminUsers было бы > 0) — не трогаем чужой аккаунт
    // автоматически, просто предупреждаем, чтобы разобрались вручную.
    console.warn(`\n⚠️  В bootstrap-admin.js указан логин "${seed.username}", но он уже занят пользователем без прав администратора. Автосоздание пропущено.\n`);
    return;
  }

  const hash = bcrypt.hashSync(seed.password, 10);
  insertUser.run(seed.username, hash, seed.username, 1, 1, Date.now());
  console.log(`\n✅ Создан стартовый администратор "${seed.username}" из bootstrap-admin.js.`);
  console.log('   Войдите под этой учёткой, создайте реальных администраторов и удалите стартовую через веб-панель.\n');
}

// Обработчик ошибок Express — САМЫЙ ПОСЛЕДНИЙ app.use, после всех маршрутов: без него Express уже
// логирует необработанные исключения из синхронных обработчиков в stderr сам по себе (через
// finalhandler), но только в консоль — в файл ничего не попадает. Пишем оба места.
app.use((err, req, res, next) => {
  logServer('ERROR', 'request_error', { path: req.path, method: req.method, message: err.message, stack: err.stack });
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

// Порт не открылся — выходим. Раньше ошибку перехватывал обработчик 'error' у WebSocketServer (он
// пересылает ошибки HTTP-сервера себе) и только писал в журнал: процесс оставался жить, не слушая
// ничего, — служба «работает», а подключиться нельзя (проверено на стенде со второй копией).
server.on('error', (err) => {
  logServer('ERROR', 'listen_failed', {
    port: PORT, code: err.code, message: err.message,
    hint: err.code === 'EADDRINUSE' ? 'порт занят — «Искра» уже запущена (служба ITS-Iskra или вручную) или порт занят другой программой' : undefined,
  });
  process.exit(1);
});
// Только IPv4 (0.0.0.0, а не все адреса): тогда и адрес собеседника всегда IPv4 — «10.48.1.15», а не
// «::ffff:10.48.1.15» и не локальный IPv6 «fe80::…%10», по которому в журнале не понять, чей это ПК
// (решение пользователя 2026-10-22: в журналах — только IPv4). Браузер и клиент, нашедшие имя сервера
// по IPv6, сами переподключаются по IPv4. Переопределяется BIND_HOST.
const BIND_HOST = process.env.BIND_HOST || '0.0.0.0';
server.listen(PORT, BIND_HOST, () => {
  ensureBootstrapAdmin();
  const scheme = server instanceof https.Server ? 'https' : 'http';
  console.log(`Искра запущена: ${scheme}://localhost:${PORT}`);
  if (scheme === 'https') tlsModule.reportTlsCertificate();
  tlsModule.watchCertStore();
});
