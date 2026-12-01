// Окно «chat.html»: скрипт (вынесен из страницы, текст без правок).
const params = new URLSearchParams(location.search);
const type = params.get('type');       // 'room' | 'dm'
const id = type === 'dm' ? Number(params.get('id')) : params.get('id');
const label = params.get('label');
let token = params.get('token'); // может обновиться: сервер продлевает вход (сообщение 'token')
const serverUrl = params.get('serverUrl');
// Окно группы (id «group:7»): см. раздел «Окно группы» ниже. Объявлено здесь, потому что строка
// под названием (paintHeaderSub) рисуется раньше, чем дойдёт до того раздела.
const groupId = type === 'room' && /^group:\d+$/.test(id) ? Number(id.slice(6)) : null;
let groupInfo = null;    // { id, name, created_by } из /api/groups; null — ещё не загружено или я уже не участник
let groupLoaded = false;
const me = JSON.parse(localStorage.getItem('me') || 'null');
installErrorReporting(serverUrl, token, 'chat'); // см. ui-kit.js

document.getElementById('label').textContent = label;
// Заголовок окна — с кем чат: его Windows показывает в подсказке и миниатюре на панели задач. Раньше у
// всех окон чата там было одно «Чат», и несколько открытых не отличить (просьба пользователя 2026-11-07).
document.title = label || 'Чат';
if (type !== 'dm') document.getElementById('statusDot').style.display = 'none';
// В шапке окна группы — та же иконка, что у группы в ростере (просьба пользователя 2026-10-22).
if (groupId) document.getElementById('statusDot').insertAdjacentHTML('afterend', `<div class="badge-icon group-badge">${uiIcon('group')}</div>`);

// Настройка "Скрывать имя в сообщениях" — только в личных чатах (в общей комнате имя нужно, чтобы
// различать реплики). Применяется сразу во всех открытых окнах при переключении слайдера (см.
// onSettingsChanged), не только при следующем открытии чата.
function applyHideNames(settings) {
  document.body.classList.toggle('hide-names', type === 'dm' && !!settings.hideNameInMessages);
}
desktop.getSettings().then(applyHideNames);
desktop.onSettingsChanged(applyHideNames);

// Текст статуса собеседника: для "отошёл" — сколько времени он уже отошёл, а не просто "AFK"
function formatIdleDuration(idleSince) {
  if (!idleSince) return '';
  const mins = Math.max(1, Math.round((Date.now() - idleSince) / 60000));
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.floor(mins / 60);
  return `${hours} ч назад`;
}
function statusLabel(state, idleSince) {
  if (state === 'active') return 'В сети';
  if (state === 'idle') return `Отошёл (${formatIdleDuration(idleSince)})`;
  return 'Не в сети';
}
// Плюс строка "с какого момента" (since — от сервера, formatStatusSince из ui-kit.js), как в тултипах ростера.
function statusTitle(state, idleSince, since) {
  const sinceLine = formatStatusSince(state, since);
  return sinceLine ? `${statusLabel(state, idleSince)}\n${sinceLine}` : statusLabel(state, idleSince);
}
document.getElementById('statusDot').title = statusTitle('offline');

// Вторая строка шапки (под именем): статус собеседника; в группе — только «Вы больше не участник».
// «Печатает…» здесь больше не пишется — его и так видно пузырём с точками в конце ленты (решение
// пользователя 2026-10-22: не дублировать).
let headerState = 'offline', headerIdleSince = null;
function paintHeaderSub() {
  const el = document.getElementById('labelSub');
  el.className = 'hsub';
  if (type !== 'dm') { el.textContent = groupId && groupLoaded && !groupInfo ? 'Вы больше не участник этой группы' : ''; return; }
  if (headerState === 'active') el.textContent = 'В сети';
  else if (headerState === 'idle') el.textContent = headerIdleSince ? `Отошёл · ${formatIdleDuration(headerIdleSince).replace(' назад', '')}` : 'Отошёл';
  else el.textContent = 'Не в сети';
}
paintHeaderSub();

// Всплывающая карточка по клику на имя — то же самое, что тултип у точки статуса (см. statusTitle
// выше), плюс имена ПК: если у собеседника несколько одновременных подключений под одним аккаунтом
// (сидит с двух компов), сервер уже присылает их все в presence.hosts (см. presenceSnapshot в
// server.js) — просто не показывали эту часть нигде в интерфейсе.
let lastPresence = null; // последний presence этого собеседника — чтобы перерисовать карточку, если она открыта, когда придёт обновление
const presencePanel = document.getElementById('presencePanel');
function presencePopupHtml(p) {
  const state = p ? p.state : 'offline';
  let html = `<div class="pp-state"><span class="dot2 ${state}"></span>${escapeHtml(statusLabel(state, p?.idleSince))}</div>`;
  const sinceLine = formatStatusSince(state, p?.since);
  if (sinceLine) html += `<div class="pp-since">${escapeHtml(sinceLine)}</div>`;
  const hosts = p?.hosts || [];
  if (hosts.length) {
    html += `<div class="pp-hosts-title">${hosts.length > 1 ? 'Подключён с устройств' : 'Подключён с устройства'}</div>`;
    html += hosts.map((h) => `<div class="pp-host">${uiIcon('monitor')}${escapeHtml(h)}</div>`).join('');
  }
  return html;
}
function renderPresencePanel() {
  presencePanel.innerHTML = groupId ? groupPresenceHtml() : presencePopupHtml(lastPresence);
}
function closePresencePanel() {
  presencePanel.classList.remove('open');
}
function togglePresencePanel() {
  const opening = !presencePanel.classList.contains('open');
  if (opening) renderPresencePanel();
  presencePanel.classList.toggle('open', opening);
}
if (type === 'dm') {
  const labelEl = document.getElementById('label');
  labelEl.classList.add('clickable'); // .clickable также снимает -webkit-app-region:drag с имени — иначе клик внутри drag-области шапки не всегда доходит
  labelEl.addEventListener('click', togglePresencePanel);
  document.addEventListener('click', (e) => {
    if (presencePanel.classList.contains('open') && !e.target.closest('#presencePanel') && !e.target.closest('#label')) closePresencePanel();
  });
}

// ---------- Окно группы: шапка «Группа · название · 4/6», кто в сети, настройки ----------
// Решение пользователя 2026-10-21: по шапке сразу видно, что это группа и сколько в ней людей
// в сети; щелчок по «4/6» — список, кто в сети, а кто нет; шестерёнка рядом с «Историей» —
// то же окно настроек, что у группы в списке сотрудников (group-modal.js).
// «В сети» — любое живое подключение, «отошёл» тоже: сообщение до него дойдёт.
let groupMembers = [];   // [{ id, username, display_name }]
let presenceAll = {};    // последний снимок presence на всех: id сотрудника → { state, … }
function memberState(uid) {
  const state = presenceAll[uid]?.state || 'offline';
  // Своё окно открыто — значит, я в сети, даже если снимок ещё не пришёл.
  return uid === me?.id && state === 'offline' ? 'active' : state;
}
function memberName(m) { return m.display_name || m.username; }
function paintGroupHeader() {
  const total = groupMembers.length;
  const online = groupMembers.filter((m) => memberState(m.id) !== 'offline').length;
  const name = groupInfo ? groupInfo.name : label;
  document.title = name || 'Чат'; // группу могли переименовать, пока окно открыто
  // Слова «Группа» перед названием больше нет: то же говорит иконка группы слева (2026-10-22), а в
  // узком окне каждое место на счету — название и так обрезалось до первых букв.
  document.getElementById('label').innerHTML = `<span class="hg-name" title="Группа «${escapeAttr(name)}»">${escapeHtml(name)}</span>`
    + (groupInfo && total ? `<span class="hg-count" title="В сети ${online} из ${total} — нажмите, чтобы увидеть, кто">${online}/${total}</span>` : '');
  document.getElementById('groupBtn').hidden = !groupInfo;
  paintHeaderSub();
  if (presencePanel.classList.contains('open')) renderPresencePanel();
}
function groupPresenceHtml() {
  const byName = (a, b) => memberName(a).localeCompare(memberName(b), 'ru');
  const on = groupMembers.filter((m) => memberState(m.id) !== 'offline').sort(byName);
  const off = groupMembers.filter((m) => memberState(m.id) === 'offline').sort(byName);
  const row = (m) => {
    const state = memberState(m.id);
    return `<div class="pp-member" title="${escapeHtml(statusLabel(state, presenceAll[m.id]?.idleSince))}"><span class="dot2 ${state}"></span>`
      + `<span class="n">${escapeHtml(memberName(m))}${m.id === me?.id ? ' <span class="pp-me">(вы)</span>' : ''}</span></div>`;
  };
  const list = (arr) => arr.map(row).join('') || '<div class="pp-none">никого</div>';
  return `<div class="pp-group"><div class="pp-hosts-title">В сети — ${on.length}</div>${list(on)}`
    + `<div class="pp-hosts-title">Не в сети — ${off.length}</div>${list(off)}</div>`;
}
async function loadGroup() {
  try {
    const groups = await api('/api/groups');
    if (!Array.isArray(groups)) return; // сервер ответил ошибкой — оставляем, что было
    groupInfo = groups.find((g) => g.id === groupId) || null;
    const members = groupInfo ? await api(`/api/groups/${groupId}/members`) : [];
    groupMembers = Array.isArray(members) ? members : [];
    groupLoaded = true;
  } catch { /* сервер недоступен — оставляем, что было; повторим по groups-changed */ }
  paintGroupHeader();
}
// Запрос с изменением (api() выше — только чтение и без разбора ошибок).
async function apiSend(method, path, body) {
  const res = await fetch(serverUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Сервер не ответил');
  return data;
}
async function openGroupSettings() {
  await loadGroup(); // состав мог поменяться, пока окно было открыто
  if (!groupInfo) return uiAlert('Вы больше не участник этой группы.', 'Группа');
  let users;
  try { users = await api('/api/users'); } catch { users = null; }
  if (!Array.isArray(users)) return uiAlert('Не удалось загрузить список сотрудников — проверьте подключение.', 'Группа');
  IskraGroupModal.open({
    mode: 'manage', group: groupInfo, me, users, memberIds: groupMembers.map((m) => m.id),
    canManage: groupInfo.created_by === me?.id || !!me?.can_admin,
    request: apiSend,
    // Вышел или удалил — переписка этого окна больше недоступна, закрываем его.
    onChanged: async (kind) => { if (kind === 'saved') await loadGroup(); else desktop.windowAction('close'); },
  });
}
if (groupId) {
  const labelEl = document.getElementById('label');
  labelEl.classList.add('hg');
  // Щёлкается только «4/6»: за название окно по-прежнему можно тащить.
  labelEl.addEventListener('click', (e) => { if (e.target.closest('.hg-count')) togglePresencePanel(); });
  document.addEventListener('click', (e) => {
    if (presencePanel.classList.contains('open') && !e.target.closest('#presencePanel') && !e.target.closest('.hg-count')) closePresencePanel();
  });
  const btn = document.getElementById('groupBtn');
  btn.querySelector('span').innerHTML = uiIcon('gear');
  btn.title = 'Настройки группы: название и участники';
  btn.onclick = openGroupSettings;
  paintGroupHeader();
  loadGroup();
}

// Собеседник, подключённый ТОЛЬКО через веб-панель администратора (без единого реального хоста),
// не может получить ни сообщение, ни файл — у веб-панели нет интерфейса чата. Композер и вложения
// блокируются, пока у него не появится ещё один хост (запущен десктоп-клиент на реальном ПК).
// canReceiveMessages — общая функция из ui-kit.js (используется и в ростере).
let chatReachable = true;
function updateComposerReachability(hosts) {
  if (type !== 'dm') return;
  chatReachable = canReceiveMessages(hosts);
  document.getElementById('text').disabled = !chatReachable;
  document.getElementById('send').disabled = !chatReachable;
  document.getElementById('attach').disabled = !chatReachable;
  document.getElementById('emojiBtn').disabled = !chatReachable;
  if (!chatReachable) closeEmojiPanel();
  document.getElementById('text').placeholder = chatReachable
    ? 'Написать сообщение...'
    : 'Собеседник недоступен — подключён только через веб-панель администратора';
}

document.getElementById('historyBtn').querySelector('span').innerHTML = uiIcon('history');
document.getElementById('historyBtn').title = 'Открыть историю переписки';
document.getElementById('attach').innerHTML = uiIcon('attach');
document.getElementById('send').innerHTML = uiIcon('send');
document.querySelector('#dropOverlay span').innerHTML = uiIcon('attach');

async function api(path) {
  const res = await fetch(serverUrl + path, { headers: { Authorization: 'Bearer ' + token } });
  return res.json();
}

// Кавычки экранируем наравне с угловыми скобками: значение нередко подставляется в атрибут, где
// собственная кавычка закрыла бы его и всё дальнейшее читалось бы уже как разметка. String() —
// на случай, если вместо строки придёт число или null (у них нет .replace).
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function escapeAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// Подсветка совпадений при поиске по истории (см. runSearch) — экранируем текст точно так же, как
// в обычном escapeHtml, и уже В ЭКРАНИРОВАННОЙ строке оборачиваем совпадения запроса в <mark>.
// Запрос экранируем тем же escapeHtml (чтобы сравнивать "как есть" с уже экранированным текстом),
// а затем ещё и как regex-спецсимволы, раз он идёт в new RegExp().
function highlightHtml(text, query) {
  let html = escapeHtml(text);
  const q = (query || '').trim();
  if (q) {
    const pattern = escapeRegex(escapeHtml(q));
    if (pattern) html = html.replace(new RegExp(pattern, 'gi'), (m) => `<mark class="hl">${m}</mark>`);
  }
  return emojiHtml(html); // emoji-символы в тексте — картинками (см. ui-kit.js), не системным шрифтом
}

// Вид файла по расширению — вторая половина подписи в карточке: «284 КБ · Excel».
const FILE_KINDS = {
  Excel: ['xls', 'xlsx', 'xlsm', 'csv'], Word: ['doc', 'docx', 'rtf', 'odt'], PDF: ['pdf'], PowerPoint: ['ppt', 'pptx'],
  'Изображение': ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff'], 'Архив': ['zip', 'rar', '7z', 'gz', 'tar'],
  'Текст': ['txt', 'log', 'md'], 'Видео': ['mp4', 'avi', 'mkv', 'mov'], 'Звук': ['mp3', 'wav', 'ogg'], 'Сертификат': ['cer', 'crt', 'pfx', 'p12', 'sig'],
};
function fileKind(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (!ext || ext === String(name || '').toLowerCase()) return '';
  for (const [kind, exts] of Object.entries(FILE_KINDS)) if (exts.includes(ext)) return kind;
  return ext.length <= 5 ? ext.toUpperCase() : '';
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' КБ';
  return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
}

// Галочка прочтения рисуется только у СВОИХ сообщений в личной переписке (в общей комнате читателей
// много, "прочитано/не прочитано" одним битом не выразить) — синяя, если read_at уже проставлен
// сервером (см. markDmRead в server.js), иначе серая.
function readTickHtml(m) {
  if (type !== 'dm' || m.from_id !== me.id) return '';
  // Как в Telegram — одна галочка "отправлено", две галочки "прочитано" (а не одна и та же
  // галочка, просто перекрашенная).
  return `<span class="read-tick${m.read_at ? ' read' : ''}" title="${m.read_at ? 'Прочитано' : 'Отправлено'}">${uiIcon(m.read_at ? 'checkDouble' : 'check')}</span>`;
}

// card: true — вид для панели истории: карточка во всю ширину с шапкой «кто — когда» вместо
// пузыря слева/справа (в истории важнее быстро пробежать глазами, чем видеть, чья реплика с какой стороны).
// «Петров Игорь Николаевич» → «Петров И. Н.» — в карточках истории, как в макете; полное ФИО — в
// подсказке. Имя не из трёх слов (логин, «Центр», «admin») остаётся как есть.
function shortFio(name) {
  const parts = String(name || '').trim().split(/\s+/);
  if (parts.length !== 3) return String(name || '');
  return `${parts[0]} ${parts[1].charAt(0)}. ${parts[2].charAt(0)}.`;
}

function bubbleHtml(m, { withDate, query, card } = {}) {
  const own = m.from_id === me.id;
  const d = new Date(m.created_at);
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const stamp = withDate
    ? (card ? d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '') + ', ' + time : d.toLocaleDateString('ru-RU') + ' ' + time)
    : time;
  const files = m.files || [];
  const tick = readTickHtml(m);

  // Время сообщения — один и тот же узел, который живёт либо рядом с текстом/файлами, либо в
  // строке реакций, если она есть (см. placeTime и ".msg .reactions-bar .time" в стилях).
  const timeEl = card ? '' : `<span class="time">${editedMarkHtml(m.edited_at)}${stamp}${tick}</span>`;
  const reactions = m.reactions || [];
  const inlineTime = reactions.length ? '' : timeEl;
  const head = card
    ? `<div class="hhead"><span class="hwho${own ? ' me' : ''}" title="${own ? '' : escapeHtml(m.from_user)}">${own ? 'Вы' : escapeHtml(shortFio(m.from_user))}</span><span class="hwhen">${editedMarkHtml(m.edited_at)}${stamp}</span></div>`
    // Над пузырём — «Голубева Ж. А.», полное ФИО — в подсказке (просьба пользователя 2026-10-22).
    : `<div class="who" title="${escapeAttr(m.from_user || '')}">${escapeHtml(shortFio(m.from_user))}</div>`;

  let body = '';
  if (m.text) body += `<div class="txt selectable" data-raw-text="${escapeAttr(m.text)}">${highlightHtml(m.text, query)}${files.length ? '' : inlineTime}</div>`;
  if (files.length) {
    // Все карточки файлов — одинаковой ширины (друг под другом, а не в одну строку с временем
    // у последней — раньше время отнимало место только у последней карточки, и та казалась
    // урезанной по сравнению с остальными). Время сообщения — отдельной строкой под всеми файлами.
    const cards = files.map((f) => {
      // Админ мог удалить файл с диска через веб-панель, не трогая саму переписку (см. normalizeRow
      // в server.js) — вместо карточки, которая всё равно не скачается, показываем это прямо.
      if (f.exists === false) {
        return `<div class="file file-deleted"><span class="fi">${uiIcon('warn')}</span><span class="fmeta"><span class="fn">${escapeHtml(f.name || 'файл')}</span><span class="fs">Файл удалён с сервера</span></span></div>`;
      }
      // Без токена в href — короткоживущий токен на скачивание запрашивается прямо перед кликом
      // (см. wireFileClicks/wireMessageContextMenu), а не подставляется здесь заранее: ссылка может
      // провисеть в DOM часами, и токен на момент клика уже истёк бы.
      // Картинка — сразу видна над своей карточкой (см. «Картинки прямо в ленте»); карточка остаётся:
      // по ней картинку, как любой файл, можно скачать.
      return (isPreviewableImage(f) ? imagePreviewHtml(f) : '') + `<a class="file" href="#" data-url="${escapeAttr(f.url)}" data-name="${escapeAttr(f.name || 'файл')}"><span class="fi"><span class="fi-file">${uiIcon('file')}</span><span class="fi-download">${uiIcon('download')}</span><span class="fi-progress"><svg viewBox="0 0 24 24"><circle class="ring-bg" cx="12" cy="12" r="10"></circle><circle class="ring-bar" cx="12" cy="12" r="10"></circle></svg><span class="fi-pct"></span></span><span class="fi-check">${uiIcon('check')}</span></span><span class="fmeta"><span class="fn">${escapeHtml(f.name || 'файл')}</span><span class="fs">${[fmtSize(f.size), fileKind(f.name)].filter(Boolean).join(' · ')}</span></span></a>`;
    }).join('');
    body += `<div class="files-block">${cards}</div><div class="files-time">${inlineTime}</div>`;
  }
  // «Изменить» — только у своих сообщений с текстом (как в Telegram; файлы не меняются).
  const editBtn = own && m.text ? `<button type="button" class="mt-btn mt-edit" data-mid="${m.id}" title="Изменить">${uiIcon('pencil')}</button>` : '';
  // «Удалить» — у любого своего сообщения, и с файлами тоже (у собеседника оно пропадёт; см. confirmDelete).
  const deleteBtn = own ? `<button type="button" class="mt-btn mt-delete" data-mid="${m.id}" title="Удалить">${uiIcon('trash')}</button>` : '';
  const toolbar = `<div class="msg-toolbar"><button type="button" class="mt-btn mt-react" data-mid="${m.id}" title="Реакция">${uiIcon('emoji')}</button><button type="button" class="mt-btn mt-reply" data-mid="${m.id}" title="Ответить">${uiIcon('reply')}</button>${editBtn}${deleteBtn}</div>`;
  // has-files — пузырь с карточками файлов: у него свои поля (карточка почти вплотную к краям).
  const cls = `msg${own ? ' own' : ''}${card ? ' hcard' : ''}${files.length ? ' has-files' : ''}`;
  return `<div class="${cls}" data-ts="${m.created_at}" data-id="${m.id}">${toolbar}${card ? head : ''}${replyQuoteHtml(m)}${card ? '' : head}${body}${reactionsMarkup(m.id, reactions, timeEl)}</div>`;
}

// «изменено» перед временем — как в Telegram; точное время правки — во всплывающей подсказке.
function editedMarkHtml(editedAt) {
  if (!editedAt) return '';
  const when = new Date(editedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  return `<span class="edited" title="Изменено ${escapeAttr(when)}">изменено</span> `;
}

// Отправитель исправил сообщение (WS 'message_edited'): новый текст и «изменено» — в уже
// отрисованной карточке, и в ленте, и в панели истории. Узел времени переносим, а не рисуем
// заново: на нём галочка прочтения (см. applyReactions).
function applyEdit(msgEl, text, editedAt) {
  const timeNode = msgEl.querySelector('.time');
  if (timeNode) timeNode.remove();
  let txt = msgEl.querySelector('.txt');
  if (text) {
    if (!txt) {
      txt = document.createElement('div');
      txt.className = 'txt selectable';
      msgEl.insertBefore(txt, msgEl.querySelector('.files-block') || msgEl.querySelector('.reactions-bar'));
    }
    txt.dataset.rawText = text;
    txt.innerHTML = highlightHtml(text, '');
  } else if (txt) {
    txt.remove();
  }
  // Метку ищем и в узле времени: он уже вынут из сообщения (строкой выше), и поиск по одному
  // msgEl её не находил — при каждой правке «изменено» добавлялось ещё раз (жалоба 2026-10-22).
  const mark = (timeNode && timeNode.querySelector('.edited')) || msgEl.querySelector('.edited');
  if (mark) mark.outerHTML = editedMarkHtml(editedAt).trim();
  else if (timeNode) timeNode.insertAdjacentHTML('afterbegin', editedMarkHtml(editedAt));
  else { const when = msgEl.querySelector('.hwhen'); if (when) when.insertAdjacentHTML('afterbegin', editedMarkHtml(editedAt)); }
  if (timeNode) placeTime(msgEl, timeNode);
}

// Удаление своего сообщения — с подтверждением: у собеседника оно пропадёт сразу. На сервере остаётся
// (администратор видит его в «Переписках» с пометкой «удалено»), но участникам больше не показывается.
async function confirmDelete(mid) {
  const ok = await uiConfirm('Сообщение пропадёт и у вас, и у собеседника.', { title: 'Удалить сообщение?', okText: 'Удалить', danger: true });
  if (ok) sendPayload({ type: 'delete', id: mid });
}

// Сообщение удалили (WS 'message_deleted' — и своё из любого окна, и чужое): убираем карточку из ленты
// и из панели истории; разделитель дня, под которым ничего не осталось, — тоже. Правку или ответ на
// него — отменяем. Окно, открывшееся само ради этого сообщения, закрывается (см. autoOpenMsgs).
function applyDelete(mid) {
  document.querySelectorAll(`#messages [data-id="${mid}"], #hpMessages [data-id="${mid}"]`).forEach((el) => {
    const prev = el.previousElementSibling;
    const next = el.nextElementSibling;
    el.remove();
    if (prev && prev.classList.contains('day-sep') && (!next || !next.classList.contains('msg') || next.id === 'typingBubble')) prev.remove();
  });
  markQuotesDeleted(mid);
  if (editingId === mid) cancelEdit();
  if (replyingTo && replyingTo.id === mid) clearReplyingTo();
  if (autoOpenMsgs.delete(mid) && !autoOpenMsgs.size && !userEngaged) window.close();
}

// Цитата сообщения, на которое отвечают — снимок автора/текста сделан на сервере в момент отправки
// (см. миграцию reply_snapshot в server.js), поэтому не ломается, даже если само оригинальное
// сообщение сейчас не загружено в этом окне (старая страница пагинации/другой день).
const DELETED_QUOTE_HTML = '<i>Сообщение удалено</i>';
function replyQuoteHtml(m) {
  if (!m.reply) return '';
  // Оригинал удалён отправителем — сервер присылает цитату без текста (reply.deleted, сервер 1.1.32+).
  const text = m.reply.deleted ? DELETED_QUOTE_HTML : escapeHtml((m.reply.text || '').slice(0, 140));
  return `<div class="reply-quote${m.reply.deleted ? ' deleted' : ''}" data-reply-id="${m.reply.id}"><div class="rq-bar"></div><div class="rq-body"><span class="rq-name">${escapeHtml(m.reply.from_user || '')}</span><span class="rq-text">${text}</span></div></div>`;
}

// Оригинал удалили, пока окно открыто: в уже показанных ответах на него убираем текст цитаты — так же,
// как сервер отдаст их при следующей загрузке истории.
function markQuotesDeleted(mid) {
  document.querySelectorAll(`#messages .reply-quote[data-reply-id="${mid}"], #hpMessages .reply-quote[data-reply-id="${mid}"]`).forEach((q) => {
    q.classList.add('deleted');
    const t = q.querySelector('.rq-text');
    if (t) t.innerHTML = DELETED_QUOTE_HTML;
  });
}

// Реакции — переиспользуется и при первой отрисовке сообщения (bubbleHtml), и при живом обновлении
// по WS-событию 'reaction' (см. applyReactions). trailing — время сообщения: когда реакции есть,
// оно едет последним элементом их строки, чтобы не остаться висеть на уровне текста.
function reactionsMarkup(mid, reactions, trailing = '') {
  if (!reactions || !reactions.length) return '';
  const pills = reactions.map((r) => {
    const mine = r.userIds.includes(me.id);
    return `<button type="button" class="reaction-pill${mine ? ' mine' : ''}" data-emoji="${escapeAttr(r.emoji)}" data-mid="${mid}">${emojiHtml(r.emoji)}<span class="rcount">${r.userIds.length}</span></button>`;
  }).join('');
  return `<div class="reactions-bar">${pills}${trailing}</div>`;
}

// Куда положить время у уже отрисованного сообщения: строка реакций, если она есть, иначе строка
// под файлами, иначе — конец текста (там оно прижимается float'ом). Порядок именно такой, поэтому
// одна и та же функция годится и когда реакцию поставили, и когда сняли последнюю.
function placeTime(msgEl, timeNode) {
  const home = msgEl.querySelector('.reactions-bar') || msgEl.querySelector('.files-time') || msgEl.querySelector('.txt');
  if (home) home.appendChild(timeNode);
}

// Пересборка реакций уже отрисованного сообщения. Узел времени вынимаем ДО пересборки и потом
// возвращаем тот же самый, а не рисуем заново: он несёт галочку прочтения, которая к этому моменту
// могла уже перекраситься в "прочитано" (см. applyReadReceipt) — перерисовка откатила бы её.
// Плюс он вполне может лежать внутри той самой строки реакций, которую мы сейчас заменим.
function applyReactions(msgEl, mid, reactions) {
  const timeNode = msgEl.querySelector('.time');
  if (timeNode) timeNode.remove();
  const bar = msgEl.querySelector('.reactions-bar');
  const html = reactionsMarkup(mid, reactions);
  if (bar) { if (html) bar.outerHTML = html; else bar.remove(); }
  else if (html) msgEl.insertAdjacentHTML('beforeend', html);
  if (timeNode) placeTime(msgEl, timeNode);
}

// Живое обновление галочек на уже отрисованных своих сообщениях, когда приходит read-receipt —
// без этого пришлось бы перезагружать историю, чтобы увидеть, что собеседник прочитал ответ.
function applyReadReceipt(upTo) {
  document.querySelectorAll('#messages .msg.own[data-ts]').forEach((el) => {
    if (Number(el.dataset.ts) > upTo) return;
    const tick = el.querySelector('.read-tick');
    if (!tick || tick.classList.contains('read')) return;
    tick.classList.add('read');
    tick.title = 'Прочитано';
    tick.innerHTML = uiIcon('checkDouble'); // была одна галочка ("отправлено") — становится две
  });
}

// ---------- "Новые сообщения" — та же логика, что в окне рассылок (см. addLiveBroadcast/loadFeed
// там же по смыслу): полоска перед первым непрочитанным ВХОДЯЩИМ сообщением, прячется по клику или
// прокрутке — но не мгновенно, а с трёхсекундной паузой (см. scheduleUnreadClear), чтобы её успели
// увидеть, даже если клик/скролл случились почти сразу. Метка "последнее увиденное" хранится в
// localStorage персонально на этот диалог (dm:id или room:id) — переживает закрытие окна. ----------
const LAST_SEEN_KEY = `chatLastSeenTs:${type}:${id}`;
function getLastSeenTs() { return Number(localStorage.getItem(LAST_SEEN_KEY)) || 0; }
function setLastSeenTs(ts) { if (ts) localStorage.setItem(LAST_SEEN_KEY, String(ts)); }
// Общая комната и группы: своей отметки о прочтении на сервере нет (читателей много, см.
// readTickHtml), поэтому "что уже новое" определяем по локальной метке "докуда я долистал". Она
// не работает при самом первом открытии диалога — метки в localStorage ещё нет, и полоска
// отметила бы новым вообще всё, что было отправлено сегодня. Разрываем это тем же приёмом, что и
// раньше: при первом открытии сразу проставляем метку на "сейчас" — то, что уже в истории на этот
// момент, считается прочитанным по умолчанию, а всё, что придёт ПОСЛЕ, покажет разделитель как
// обычно. Для личных чатов (см. addMessage ниже) это не нужно вовсе — там есть кое-что понадёжнее.
if (type !== 'dm' && !getLastSeenTs()) setLastSeenTs(Date.now());
let maxKnownTs = getLastSeenTs(); // растёт по мере отрисовки/получения входящих в этой сессии
let hasUnreadDivider = false;
let unreadClearTimer = null;
let programmaticScroll = false; // чтобы автоскролл к новому сообщению не считался "пользователь прокрутил"
function unreadDividerHtml() { return `<div class="unread-divider" id="unreadDivider"><span>Новые сообщения</span></div>`; }

// "Пользователь смотрит конец ленты" — с запасом в пару строк, чтобы это не ломалось от пары
// пикселей округления при дробном масштабе интерфейса (см. uiScale).
function isNearBottom(box) { return box.scrollHeight - box.scrollTop - box.clientHeight < 60; }

// День последнего показанного сообщения — по нему ставится разделитель дня (см. addMessage).
let lastShownDay = null;

// Строка вверху ленты: здесь только последние дни, остальное — в «Истории». Она же и кнопка.
function ensureHistoryHint() {
  const box = document.getElementById('messages');
  if (box.querySelector('.history-hint')) return;
  const hint = document.createElement('button');
  hint.type = 'button';
  hint.className = 'history-hint';
  hint.textContent = Recent.HINT;
  hint.title = 'Открыть историю переписки';
  hint.onclick = () => openHistoryPanel();
  box.insertBefore(hint, box.firstChild);
}

function addMessage(m) {
  const box = document.getElementById('messages');
  const incoming = m.from_id !== me.id;
  // В ленте окна — последние три дня (остальное — в «Истории»). Перед первым сообщением каждого дня —
  // разделитель; он же появится сам, если окно открыто через полночь и пришло сообщение нового дня.
  const day = Recent.dayKey(m.created_at);
  if (day !== lastShownDay) {
    lastShownDay = day;
    box.insertAdjacentHTML('beforeend', `<div class="day-sep">${escapeHtml(Recent.dayLabel(m.created_at, new Date()))}</div>`);
  }
  // Личный чат: "непрочитано" — то, что говорит СЕРВЕР (read_at ещё не проставлен у входящего
  // сообщения), а не локальная метка "докуда я долистал" в localStorage. Раньше использовалась
  // только метка — и она в принципе не знает о сообщениях, которые пришли ДО самого первого
  // открытия этого диалога на этом компьютере: при первом открытии метка сразу выставлялась на
  // "сейчас", молча объявляя всё уже присланное прочитанным, без единого read-receipt на сервер.
  // Кружок непрочитанного в ростере после этого возвращался при каждом перезапуске клиента — сервер
  // отвечал по своим данным, а по ним сообщения и правда ещё не были прочитаны. read_at свободен от
  // этой проблемы: он не про то, что запомнил этот конкретный компьютер, а про факт на сервере.
  const isUnread = type === 'dm'
    ? incoming && m.read_at == null
    : incoming && getLastSeenTs() && m.created_at > getLastSeenTs();
  if (isUnread && !hasUnreadDivider) {
    box.insertAdjacentHTML('beforeend', unreadDividerHtml());
    hasUnreadDivider = true;
  }
  const div = document.createElement('div');
  div.innerHTML = bubbleHtml(m);
  box.appendChild(div.firstElementChild);
  // Пузырь "печатает" должен оставаться в самом низу. Обычно его к этому моменту уже сняли (см.
  // ws.onmessage), но в комнате может печатать один, а сообщение прийти от другого.
  // Неотправленное (см. addPendingSend) — всегда ниже пришедшего: оно ещё не в переписке.
  box.querySelectorAll('.msg.pending, .msg.uploading').forEach((p) => box.appendChild(p));
  const typing = document.getElementById('typingBubble');
  if (typing) box.appendChild(typing);
  if (incoming && m.created_at > maxKnownTs) maxKnownTs = m.created_at;
  programmaticScroll = true;
  box.scrollTop = box.scrollHeight;
  if (incoming) reportReadIfSeen();
}

// ---------- «Прочитано» — серверу сразу, как только окно на виду ----------
// Значки непрочитанного после перезапуска клиента (обновление, выключение ПК) берутся с сервера
// (seedMissedUnread в roster.js). Раньше «прочитано» уходило серверу только вместе со снятием
// полоски «Новые сообщения» — по щелчку или прокрутке и через 3 секунды. Пришло сообщение в
// открытое окно, человек прочитал его глазами и закрыл окно (или закрыл раньше 3 секунд) — на
// сервере оно оставалось непрочитанным, и после обновления снова горело (жалоба 2026-10-14).
// Теперь: окно в фокусе — всё, что в нём показано, прочитано, сразу. Полоска живёт по-прежнему.
// Окно, открывшееся само по новому сообщению и не получившее фокус, прочитанным не считается.
let readReportedTs = 0;
// Окно открылось само по новому сообщению (настройка «Открывать чат при новом сообщении», см.
// notify в main.js). Windows делает его активным, но человек мог отойти от компьютера — поэтому
// такое окно отмечает «прочитано» только после его действия в окне: щелчок (в том числе по
// крестику), клавиша, прокрутка колёсиком — или когда он ушёл в другое окно и вернулся.
let userEngaged = params.get('autoOpened') !== '1';
let windowWasBlurred = false;
function engage() { if (userEngaged) return; userEngaged = true; reportReadIfSeen(); }
['mousedown', 'keydown', 'wheel'].forEach((ev) => window.addEventListener(ev, engage, true));
window.addEventListener('blur', () => { windowWasBlurred = true; });
window.addEventListener('focus', () => { if (windowWasBlurred) engage(); });
// Сообщения, из-за которых окно открылось само и которые человек ещё «не трогал»: то, по которому
// открылось (autoMsg из notify в main.js), и пришедшие следом, пока он ничего не делал в окне. Удалил
// их отправитель все — окно закрывается: человек написал не тому и сразу удалил, получателю незачем
// видеть пустой чат (просьба пользователя 2026-10-22). Человек уже что-то делал в окне — не закрываем.
const autoOpenMsgs = new Set(userEngaged ? [] : [Number(params.get('autoMsg'))].filter((n) => n > 0));

// «Прочитано» серверу: в личной — галочки собеседнику и счётчик, в группе (с 1.1.35) — только счётчик
// непрочитанного у её строки в списке (group_reads на сервере). Общая комната не считается.
const reportsRead = type === 'dm' || (type === 'room' && /^group:\d+$/.test(String(id)));
function sendRead() {
  readReportedTs = maxKnownTs;
  sendPayload(type === 'dm' ? { type: 'read', peer: id, upTo: maxKnownTs } : { type: 'read', room: id, upTo: maxKnownTs });
}
function reportReadIfSeen() {
  if (!reportsRead || maxKnownTs <= readReportedTs) return;
  if (!userEngaged || !document.hasFocus() || document.visibilityState !== 'visible') return;
  sendRead();
}

function clearUnreadDivider() {
  if (!hasUnreadDivider) return;
  clearTimeout(unreadClearTimer);
  unreadClearTimer = null;
  document.getElementById('unreadDivider')?.remove();
  hasUnreadDivider = false;
  setLastSeenTs(maxKnownTs); // "прочитано" — запоминаем, переживёт закрытие окна
  // Тем же сигналом (клик/скролл, спустя те же 3 секунды) сообщаем серверу, что сообщения собеседника
  // до maxKnownTs прочитаны — см. markDmRead в server.js. Только для личных чатов: в общей комнате
  // "прочитано кем-то одним" не имеет смысла, галочек там нет (см. readTickHtml).
  if (reportsRead && maxKnownTs > readReportedTs) sendRead();
}
function scheduleUnreadClear() {
  if (!hasUnreadDivider) return;
  clearTimeout(unreadClearTimer);
  unreadClearTimer = setTimeout(clearUnreadDivider, 3000);
}
document.addEventListener('click', scheduleUnreadClear);
document.getElementById('messages').addEventListener('scroll', () => {
  if (programmaticScroll) { programmaticScroll = false; return; } // это мы сами долистали, не пользователь
  scheduleUnreadClear();
});
// Окно уже было открыто (в фоне/свёрнуто) и получило сообщение через свой WS — вернулись к нему
// Alt+Tab'ом или кликом по панели задач, вообще не кликая внутри самого чата. loadHistory() здесь
// не перезапускается (страница не перезагружается), поэтому без отдельного слушателя это тоже
// осталось бы непрочитанным до случайного клика.
window.addEventListener('focus', scheduleUnreadClear);
window.addEventListener('focus', () => reportReadIfSeen());

// В ленте окна — переписка за последние три дня (см. recent.js); вся остальная никуда не пропадает
// и доступна через кнопку "История".
function recentRange() { return Recent.range(new Date()); }

async function loadHistory() {
  ensureHistoryHint();
  const { since, until } = recentRange();
  const q = `since=${since}&until=${until}`;
  const items = type === 'room' ? await api(`/api/history/room/${id}?${q}`) : await api(`/api/history/dm/${id}?${q}`);
  items.forEach(addMessage);
  // Окно открыли — значит уже увидели непрочитанное (addMessage выше и так доскроллил до конца).
  // Раньше отметка "прочитано" уходила на сервер только по клику/скроллу внутри чата — а просто
  // открыть диалог и сразу закрыть клиент, ничего не кликнув, этого не считалось. Кружок непрочи-
  // танного и разделитель "Новые сообщения" в такой ситуации возвращались после перезапуска: сервер
  // корректно отвечал по своим данным — read_at так и не был проставлен, значит по его данным
  // сообщения и правда ещё не прочитаны. scheduleUnreadClear() — тот же путь, что у клика/скролла,
  // с той же трёхсекундной паузой (разделитель успевает мелькнуть, а не исчезает мгновенно).
  scheduleUnreadClear();
  reportReadIfSeen();
}

// Окно показывается, когда в нём уже всё на месте: переписка (или загрузить её не вышло) и, в личном
// чате, статус собеседника — первым приходит сервер со списком статусов. Раньше окно, открывшееся само
// по сообщению, на миг стояло пустым и «Не в сети», а сообщение и статус догоняли его (найдено на
// Win7-ВМ 2026-11-19). Ждёт главный процесс, и не дольше своего предела — см. createWindow в main.js.
let historyShown = false;
let presenceShown = type !== 'dm';
let contentReported = false;
function reportContentReady() {
  if (contentReported || !historyShown || !presenceShown) return;
  contentReported = true;
  desktop.contentReady();
}

let ws, wsReadyQueue = [];
let wsLostTimer = null; // см. showOfflineBar в ui-kit.js
let wsReconnectDelay = 2000; // экспоненциальный бэкофф между попытками (см. onclose ниже)
let wsEverOpened = false;    // первое подключение — не «восстановление»: дозагружать нечего

// Связь вернулась после обрыва: сервер пропущенное не досылает, поэтому перечитываем показанную
// переписку и дорисовываем то, чего в окне ещё нет (по id) — пришедшее за время обрыва.
async function resyncHistoryAfterReconnect() {
  try {
    const { since, until } = recentRange();
    const q = `since=${since}&until=${until}`;
    const items = type === 'room' ? await api(`/api/history/room/${id}?${q}`) : await api(`/api/history/dm/${id}?${q}`);
    const box = document.getElementById('messages');
    items.forEach((m) => { if (!box.querySelector(`.msg[data-id="${m.id}"]`)) addMessage(m); });
    scheduleUnreadClear();
  } catch { /* связь снова пропала — следующее восстановление попробует ещё раз */ }
}
function connectWs() {
  const wsUrl = serverUrl.replace(/^http/, 'ws');
  ws = new WebSocket(`${wsUrl}?token=${token}&host=${encodeURIComponent(desktop.hostname)}`
    // Версия и сборка — чтобы администратор в веб-панели видел, у кого что установлено, и
    // мог понять, до кого обновление ещё не доехало (см. /api/admin/clients в server.js).
    + `&ver=${encodeURIComponent(desktop.appVersion)}&track=${encodeURIComponent(desktop.buildTrack)}`
    // Есть ли у пользователя права поставить обновление — панель не шлёт «обновись» тем, у кого их нет.
    + `&adm=${desktop.canElevate === true ? 1 : desktop.canElevate === false ? 0 : ''}`
    // Статусы — полный список при подключении, дальше только изменившиеся (см. mergePresence в ui-kit.js).
    + '&presence=delta');
  // У этого окна своё отдельное подключение к серверу — если оно не будет сообщать свой статус,
  // сервер посчитает его вечно "активным" и это перекроет настоящий статус AFK от окна ростера
  // (баг, который был: "Отошёл" не появлялся, пока открыто хоть одно окно чата). Статус на момент
  // подключения берём реальный, а не всегда "в сети" — иначе на пару секунд перебивало настоящий
  // AFK, пока не придёт ближайший 15-секундный тик с исправлением.
  ws.onopen = async () => {
    clearTimeout(wsLostTimer);
    wsLostTimer = null;
    wsReconnectDelay = 2000;
    hideOfflineBar();
    const { state } = await desktop.getIdleState();
    ws.send(JSON.stringify({ type: 'status', state }));
    wsReadyQueue.forEach(fn => fn());
    wsReadyQueue = [];
    if (wsEverOpened) await resyncHistoryAfterReconnect();
    flushPendingSends(); // и при первом подключении: в окне могло остаться неотправленное с прошлого раза
    wsEverOpened = true;
  };
  ws.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.type === 'token' && data.token) { token = data.token; return; } // сервер продлил вход
    if (isPresenceMessage(data)) presenceAll = mergePresence(presenceAll, data);
    // queueMicrotask, а не setTimeout: в ещё не показанном окне Chromium придерживает таймеры.
    if (isPresenceMessage(data) && !presenceShown) queueMicrotask(() => { presenceShown = true; reportContentReady(); }); // после отрисовки статуса ниже
    if (isPresenceMessage(data) && groupId) paintGroupHeader();
    if (data.type === 'groups-changed' && groupId) loadGroup();
    // Частичная рассылка без собеседника — у него ничего не поменялось.
    if (isPresenceMessage(data) && type === 'dm' && (data.type === 'presence' || id in (data.users || {}))) {
      const p = presenceAll[id];
      const state = p ? p.state : 'offline';
      document.getElementById('statusDot').className = 'dot ' + state;
      document.getElementById('statusDot').title = statusTitle(state, p?.idleSince, p?.since);
      headerState = state; headerIdleSince = p?.idleSince || null; paintHeaderSub();
      updateComposerReachability(p?.hosts);
      lastPresence = p;
      if (presencePanel.classList.contains('open')) renderPresencePanel(); // если карточка уже открыта — обновляем вживую
    }
    // Собеседник (в этом окне — data.peer) прочитал мои сообщения по data.upTo включительно —
    // перекрашиваем галочки уже отрисованных своих сообщений из серых в синие, без перезагрузки.
    if (data.type === 'read-receipt' && type === 'dm' && data.peer === id) applyReadReceipt(data.upTo);
    if (data.type === 'typing') {
      const belongsTyping = type === 'room' ? data.room === id : data.from_id === id;
      if (belongsTyping) showTypingIndicator(data.from_user);
      return;
    }
    // Реакция добавлена/снята/заменена — сообщение может быть отрисовано и в основной ленте, и
    // в панели истории одновременно, поэтому обновляем везде, где сейчас есть карточка с этим id.
    if (data.type === 'reaction') {
      document.querySelectorAll(`[data-id="${data.messageId}"]`).forEach((el) => {
        applyReactions(el, data.messageId, data.reactions);
      });
      return;
    }
    if (data.type === 'message_edited') {
      document.querySelectorAll(`#messages [data-id="${data.id}"], #hpMessages [data-id="${data.id}"]`).forEach((el) => applyEdit(el, data.text, data.edited_at));
      return;
    }
    if (data.type === 'message_deleted') { applyDelete(data.id); return; }
    if (data.type !== 'message') return;
    const belongs = type === 'room' ? data.room === id : (data.from_id === id || data.to_id === id);
    if (belongs) {
      hideTypingIndicator(); // раз сообщение пришло — печатать закончил
      if (!userEngaged && data.from_id !== me.id) autoOpenMsgs.add(data.id);
      if (data.from_id === me.id) ackPendingSend(data); // эхо своего — «черновик» больше не нужен
      addMessage(data);
    }
  };
  ws.onclose = () => {
    if (window.appShuttingDown) return; // выключается ПК — не переподключаемся и не показываем «нет связи»
    if (!wsLostTimer) wsLostTimer = setTimeout(() => { wsLostTimer = null; showOfflineBar(); }, 3000);
    // Бэкофф: 2с → ×1.5 после каждой неудачи, потолок 10с (было 30 — «Нет связи» висело до полуминуты после возвращения сервера); при обрыве на часы
    // это фоновые редкие попытки, а не спам раз в 2 секунды. Успешное onopen сбрасывает задержку.
    setTimeout(connectWs, wsReconnectDelay);
    wsReconnectDelay = Math.min(wsReconnectDelay * 1.5, 10000);
  };
}

desktop.onIdleState(({ state }) => {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'status', state }));
});

// ---------- "Печатает..." — ничего не хранится на сервере, чистая ретрансляция (см. server.js).
// Отправляем не чаще раза в TYPING_THROTTLE_MS (иначе WS-событие на каждую нажатую клавишу), а у
// получателя индикатор гаснет сам через TYPING_TIMEOUT_MS без нового события — эквивалент явного
// "закончил печатать", которого сервер не шлёт.
const TYPING_THROTTLE_MS = 2500;
const TYPING_TIMEOUT_MS = 4000;
let lastTypingSentAt = 0;
function sendTyping() {
  if (!textEl.value.trim()) return; // стёр всё — не поддерживаем индикатор пустым полем
  const now = Date.now();
  if (now - lastTypingSentAt < TYPING_THROTTLE_MS) return;
  lastTypingSentAt = now;
  sendPayload(type === 'room' ? { type: 'typing', room: id } : { type: 'typing', to: id });
}
let typingHideTimer = null;
function showTypingIndicator(name) {
  const box = document.getElementById('messages');
  // Доскроллить вниз можно только если пользователь и так внизу: если он ушёл читать старую
  // переписку, дёргать его ленту из-за того, что кто-то начал печатать, нельзя.
  const follow = isNearBottom(box);
  let el = document.getElementById('typingBubble');
  if (!el) {
    el = document.createElement('div');
    el.id = 'typingBubble';
    el.className = 'msg typing-bubble';
    el.innerHTML = '<div class="who"></div><div class="tdots"><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span></div>';
    box.appendChild(el);
  } else if (el !== box.lastElementChild) {
    box.appendChild(el); // держим пузырь последним — после него могли добавиться сообщения
  }
  // Имя — только в комнате/группе, где печатать может кто угодно. В личном чате оно очевидно и
  // лишняя строка только растит пузырь.
  const who = el.querySelector('.who');
  who.textContent = type === 'room' ? shortFio(name) : '';
  who.title = type === 'room' ? name : '';
  who.style.display = type === 'room' ? '' : 'none';
  // С именем точкам нужен отступ сверху: «волна» поднимает их на 4px, и они врезались в фамилию.
  el.classList.toggle('with-name', type === 'room');
  if (follow) { programmaticScroll = true; box.scrollTop = box.scrollHeight; }
  clearTimeout(typingHideTimer);
  typingHideTimer = setTimeout(hideTypingIndicator, TYPING_TIMEOUT_MS);
}
function hideTypingIndicator() {
  clearTimeout(typingHideTimer);
  typingHideTimer = null;
  const el = document.getElementById('typingBubble');
  if (el) el.remove();
}

// ---------- Ответ на сообщение (reply) ----------
let replyingTo = null; // { id, from_user, text } | null
function paintReplyBanner() {
  const el = document.getElementById('replyBanner');
  if (!replyingTo) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  el.querySelector('.rb-name').textContent = replyingTo.from_user;
  el.querySelector('.rb-text').textContent = replyingTo.text;
}
function clearReplyingTo() { replyingTo = null; paintReplyBanner(); }

// ---------- Правка своего сообщения ----------
// Как в Telegram: текст сообщения переносится в поле ввода, над ним — полоска «Изменение
// сообщения» (та же, что у ответа). Enter — сохранить, Esc — отменить. Ответ и правка не
// совмещаются: начали одно — другое снимается.
let editingId = null;
function paintEditBanner(original) {
  const el = document.getElementById('replyBanner');
  el.classList.toggle('editing', !!editingId);
  if (!editingId) { paintReplyBanner(); return; }
  el.style.display = 'flex';
  el.querySelector('.rb-name').textContent = 'Изменение сообщения';
  el.querySelector('.rb-text').textContent = original;
}
function startEdit(mid) {
  const el = document.querySelector(`#messages .msg.own[data-id="${mid}"] .txt, #hpMessages .msg.own[data-id="${mid}"] .txt`);
  const original = el ? el.dataset.rawText || '' : '';
  if (!original) return;
  replyingTo = null;
  editingId = mid;
  paintEditBanner(original);
  textEl.value = original;
  textEl.style.height = 'auto';
  textEl.style.height = Math.min(textEl.scrollHeight, 120) + 'px';
  textEl.focus();
  textEl.setSelectionRange(original.length, original.length);
}
function cancelEdit() {
  if (!editingId) return;
  editingId = null;
  paintEditBanner();
  setComposerText(readDraft()); // был черновик до правки — возвращаем его
}
// ↑ в пустом поле — исправить своё последнее сообщение (как в Telegram).
function editLastOwn() {
  const own = [...document.querySelectorAll('#messages .msg.own[data-id]')].filter((el) => el.querySelector('.txt'));
  if (own.length) startEdit(Number(own[own.length - 1].dataset.id));
}
function startReplyTo(mid) {
  cancelEdit();
  const el = document.querySelector(`#messages [data-id="${mid}"], #hpMessages [data-id="${mid}"]`);
  if (!el) return;
  const whoEl = el.querySelector('.who');
  const from_user = (whoEl && (whoEl.title || whoEl.textContent)) || label; // полное ФИО — в подсказке
  const text = el.querySelector('.txt')?.dataset.rawText || (el.querySelector('.fn') ? '📎 ' + el.querySelector('.fn').textContent : '');
  replyingTo = { id: mid, from_user, text };
  paintReplyBanner();
  textEl.focus();
}
document.getElementById('rbClose').addEventListener('click', () => { if (editingId) cancelEdit(); else clearReplyingTo(); });

// ---------- Реакции ----------
function toggleReaction(mid, emoji) {
  sendPayload({ type: 'react', messageId: mid, emoji });
}
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🙏', '✅'];
let quickReactPopup = null;
function closeQuickReact() { quickReactPopup?.remove(); quickReactPopup = null; }
function openQuickReact(btn) {
  closeQuickReact();
  const mid = Number(btn.dataset.mid);
  const pop = document.createElement('div');
  pop.className = 'quick-react-popup';
  pop.innerHTML = QUICK_REACTIONS.map((e) => `<button type="button" data-emoji="${escapeAttr(e)}">${emojiHtml(e)}</button>`).join('');
  document.body.appendChild(pop); // сначала в DOM — иначе offsetWidth/offsetHeight ниже ещё не посчитаны
  const rect = btn.getBoundingClientRect();
  pop.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 4)) + 'px';
  pop.style.top = Math.max(4, rect.top - pop.offsetHeight - 4) + 'px';
  pop.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-emoji]');
    if (!b) return;
    toggleReaction(mid, b.dataset.emoji);
    closeQuickReact();
  });
  quickReactPopup = pop;
}
document.addEventListener('click', (e) => {
  if (quickReactPopup && !e.target.closest('.quick-react-popup') && !e.target.closest('.mt-react')) closeQuickReact();
});

// Клик по цитате (reply-quote) прокручивает к оригиналу, если он сейчас загружен в этом окне —
// текст цитаты в самой карточке (reply_snapshot с сервера) не зависит от того, найдётся ли оригинал.
function scrollToMessage(mid) {
  const el = document.querySelector(`#messages [data-id="${mid}"]`) || document.querySelector(`#hpMessages [data-id="${mid}"]`);
  if (!el) { chatToast('Исходное сообщение не загружено в этом окне'); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 900);
}

function wireMessageToolbar(container) {
  container.addEventListener('click', (e) => {
    const reactBtn = e.target.closest('.mt-react');
    if (reactBtn) { e.stopPropagation(); openQuickReact(reactBtn); return; }
    const replyBtn = e.target.closest('.mt-reply');
    if (replyBtn) { e.stopPropagation(); startReplyTo(Number(replyBtn.dataset.mid)); return; }
    const editBtn = e.target.closest('.mt-edit');
    if (editBtn) { e.stopPropagation(); startEdit(Number(editBtn.dataset.mid)); return; }
    const deleteBtn = e.target.closest('.mt-delete');
    if (deleteBtn) { e.stopPropagation(); confirmDelete(Number(deleteBtn.dataset.mid)); return; }
    const pill = e.target.closest('.reaction-pill');
    if (pill) { e.stopPropagation(); toggleReaction(Number(pill.dataset.mid), pill.dataset.emoji); return; }
    const quote = e.target.closest('.reply-quote');
    // К удалённому оригиналу прокручивать некуда.
    if (quote) { e.stopPropagation(); if (!quote.classList.contains('deleted')) scrollToMessage(Number(quote.dataset.replyId)); return; }
  });
}

// Номер отправки: по нему сервер возвращает эхо и не пишет повтор второй раз (см. 'send' в server.js).
function newCid() {
  try { return crypto.randomUUID().replace(/-/g, ''); } catch { return Date.now().toString(36) + Math.random().toString(36).slice(2, 14); }
}

function sendPayload(payload) {
  // Сообщение — всегда с подтверждением: оно в ленте «черновиком», пока сервер не вернёт эхо с его
  // номером. Раньше при открытом соединении оно уходило сразу и только: если соединение было уже
  // мёртвым (тихий обрыв сети — выдернули кабель, пропал Wi-Fi, а закрытия ещё нет), сообщение
  // пропадало молча — ни в ленте, ни на сервере (найдено 2026-10-26 на Win7-ВМ). Теперь нет эха за
  // ACK_TIMEOUT_MS — «Не отправлено», и оно уйдёт само, когда связь вернётся; дубля не будет.
  if (payload.type === 'send') {
    if (!payload.cid) payload.cid = newCid();
    transmitPending(addPendingSend(payload, { sending: true }));
    return;
  }
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  // Служебное (печатает, прочитано, реакции) без связи просто ждёт её.
  else if (payload.type === 'typing') return; // «печатает» без связи бессмыслен — не копим
  else wsReadyQueue.push(() => ws.send(JSON.stringify(payload)));
}

// Неотправленные сообщения этого окна: номер → { payload, el, at }. Копия лежит в localStorage
// (renderer/outbox.js): окно закрыли без связи — сообщение не пропадает, его отправит список
// сотрудников, когда связь появится, либо это же окно при следующем открытии.
let pendingSeq = 0;
const pendingSends = new Map();
const OUTBOX_KEY = Outbox.outboxKey(me.id, type, id);
const OUTBOX_OWNER_KEY = Outbox.ownerKey(me.id, type, id);
function saveOutbox() {
  Outbox.write(localStorage, OUTBOX_KEY, [...pendingSends.values()].map((p) => ({ payload: p.payload, at: p.at })));
}
// «Отметка хозяина»: пока окно открыто, неотправленное этого диалога отправляет только оно.
function beatOutboxOwner() { try { localStorage.setItem(OUTBOX_OWNER_KEY, String(Date.now())); } catch { /* не критично */ } }
beatOutboxOwner();
setInterval(beatOutboxOwner, Outbox.OWNER_BEAT_MS);
window.addEventListener('pagehide', () => { try { localStorage.removeItem(OUTBOX_OWNER_KEY); } catch { /* отметка протухнет сама */ } });

// Оставшееся с прошлого раза: показать в ленте. Свежее уйдёт само, как только есть связь; давнее
// (старше 12 часов) ждёт кнопки «Повторить» — отправлять его без спроса уже неуместно.
function restoreOutbox() {
  const now = Date.now();
  for (const item of Outbox.read(localStorage, OUTBOX_KEY)) {
    if (!item.payload.cid) item.payload.cid = newCid(); // записано версией до 1.1.33
    if (!Outbox.isFresh(item.at, now)) addPendingSend(item.payload, { at: item.at, stale: true });
    else transmitPending(addPendingSend(item.payload, { at: item.at }));
  }
  saveOutbox();
}

// Сколько ждать эха своего сообщения, прежде чем признать: не дошло.
const ACK_TIMEOUT_MS = 10000;
// Отправить «черновик» и ждать эха. Связи нет — так и пишем: уйдёт само при восстановлении.
function transmitPending(n) {
  const p = pendingSends.get(n);
  if (!p) return;
  clearTimeout(p.ackTimer);
  if (!(ws && ws.readyState === WebSocket.OPEN)) { markUnsent(p, 'Не отправлено — нет связи'); return; }
  ws.send(JSON.stringify(p.payload));
  p.el.classList.add('sending');
  p.el.querySelector('.pending-state').textContent = 'Отправляется…';
  p.ackTimer = setTimeout(() => { if (pendingSends.get(n) === p) markUnsent(p, 'Не отправлено — сервер не ответил'); }, ACK_TIMEOUT_MS);
}
function markUnsent(p, text) {
  p.el.classList.remove('sending', 'fresh');
  p.el.querySelector('.pending-state').textContent = text;
}
// Эхо своего сообщения от сервера: «черновик» убираем — настоящее сообщение встаёт в ленту как обычно.
// Сервер до 1.1.33 номера не возвращает — тогда узнаём по тексту.
function ackPendingSend(m) {
  for (const [n, p] of pendingSends) {
    const same = m.cid ? p.payload.cid === m.cid : !p.stale && (p.payload.text || '') === (m.text || '');
    if (!same) continue;
    clearTimeout(p.ackTimer);
    p.el.remove();
    pendingSends.delete(n);
    saveOutbox();
    return;
  }
}

function addPendingSend(payload, { at = Date.now(), stale = false, sending = false } = {}) {
  const n = ++pendingSeq;
  const el = document.createElement('div');
  // fresh — первые полторы секунды без строки состояния: при живой связи эхо приходит раньше, и
  // «Отправляется…» не мелькало бы под каждым сообщением.
  el.className = `msg own pending${sending ? ' sending fresh' : ''}`;
  if (sending) setTimeout(() => el.classList.remove('fresh'), 1500);
  el.dataset.pending = String(n);
  const files = payload.files || [];
  el.innerHTML = `${payload.text ? `<div class="pending-text">${escapeHtml(payload.text)}</div>` : ''}`
    + `${files.length ? `<div class="pending-text">📎 ${files.map((f) => escapeHtml(f.name)).join(', ')}</div>` : ''}`
    + '<div class="pending-bar"><span class="pending-state">Не отправлено — нет связи</span><button type="button" class="pending-retry">Повторить</button></div>';
  el.querySelector('.pending-retry').onclick = () => retryPendingSend(n);
  const box = document.getElementById('messages');
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  if (stale) {
    const when = new Date(at).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
    el.querySelector('.pending-state').textContent = `Не отправлено ${when}`;
  }
  pendingSends.set(n, { payload, el, at, stale });
  saveOutbox();
  return n;
}
// Есть связь — отправляем и ждём эха (transmitPending): «черновик» уберёт оно. Нет связи — так и
// пишем; уйдёт само при восстановлении (flushPendingSends).
function retryPendingSend(n) {
  const p = pendingSends.get(n);
  if (!p) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    p.stale = false;
    transmitPending(n);
  } else {
    p.stale = false; // человек сам нажал «Повторить» — теперь уйдёт при появлении связи
    p.el.classList.add('sending');
    p.el.querySelector('.pending-state').textContent = 'Связи пока нет — отправим, как только появится';
  }
}
// Само уходит только свежее; давнее (stale) ждёт нажатия «Повторить».
function flushPendingSends() { [...pendingSends.entries()].filter(([, p]) => !p.stale).forEach(([n]) => retryPendingSend(n)); }

// Тост должен появляться НАД строкой ввода, а не поверх неё — а высота composer не фиксирована
// (растёт с многострочным текстом), поэтому отступ считаем от его реальной высоты каждый раз.
function chatToast(message, opts = {}) {
  const composerHeight = document.getElementById('composer').offsetHeight;
  uiToast(message, { ...opts, bottomOffset: composerHeight + 12 });
}

function send() {
  if (!chatReachable) return;
  const input = document.getElementById('text');
  const text = input.value.trim();
  if (!text) return;
  if (editingId) {
    // Текст не поменяли — просто выходим из правки: «изменено» без изменений ни к чему.
    const el = document.querySelector(`#messages [data-id="${editingId}"] .txt, #hpMessages [data-id="${editingId}"] .txt`);
    if (!el || el.dataset.rawText !== text) sendPayload({ type: 'edit', id: editingId, text });
    cancelEdit();
    return;
  }
  const payload = type === 'room' ? { type: 'send', room: id, text } : { type: 'send', to: id, text };
  if (replyingTo) payload.replyTo = replyingTo.id;
  sendPayload(payload);
  clearReplyingTo();
  saveDraft('');
  input.value = '';
  input.style.height = 'auto'; // сброс авто-роста после отправки — снова однострочное поле
  lastTypingSentAt = 0; // следующее нажатие клавиши для НОВОГО сообщения не должно ждать throttle
}

// Enter — отправляет сообщение; Shift+Enter — переносит строку (для этого поле ввода и сделано
// textarea, а не обычным input, у которого многострочный текст в принципе невозможен).
const textEl = document.getElementById('text');
// Окно стало активным, а в нём ничего не выбрано — курсор в поле ввода: можно сразу печатать.
// Если человек уже стоит в другом поле (поиск в истории, подпись к файлу), не трогаем.
function focusComposer() {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) textEl.focus();
}
window.addEventListener('focus', focusComposer);
focusComposer();
// Начал печатать, а курсор не в поле ввода — буква уходит в поле (как в Telegram). Щелчок по ленте,
// по кнопке или по заголовку окна забирает фокус с поля, и раньше набранное пропадало, пока человек
// не щёлкнет в само поле (жалоба 2026-11-27). Фокус переводится в обработчике keydown — Chromium
// отдаёт этот же символ уже полю. Ctrl+V — так же: вставка текста попадёт в поле, файлы откроют
// окно отправки, как и раньше (обработчик paste ниже). Не трогаем: другое поле ввода (поиск,
// подпись к файлу), открытые окна поверх чата, панель истории, сочетания с Ctrl/Alt, пробел на
// кнопке (он её нажимает).
function isEditableEl(el) { return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)); }
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || textEl.disabled) return;
  const active = document.activeElement;
  if (active === textEl || isEditableEl(active)) return;
  const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  const paste = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyV';
  if (!printable && !paste) return;
  if (e.key === ' ' && active && active.closest && active.closest('button, a, [role="button"]')) return;
  if (document.querySelector('.ui-modal-overlay, .img-viewer, .quick-react-popup')) return;
  if (document.getElementById('historyPanel').classList.contains('visible')) return;
  textEl.focus();
});
textEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  if (e.key === 'Escape' && editingId) { e.preventDefault(); cancelEdit(); return; }
  if (e.key === 'Escape' && replyingTo) { e.preventDefault(); clearReplyingTo(); }
  if (e.key === 'ArrowUp' && !textEl.value && !editingId) { e.preventDefault(); editLastOwn(); }
});
textEl.addEventListener('input', () => {
  textEl.style.height = 'auto';
  textEl.style.height = Math.min(textEl.scrollHeight, 120) + 'px';
  if (!editingId) saveDraftSoon(); // текст правки — не черновик
  sendTyping();
});

// ---------- Черновик ----------
// Набранное, но не отправленное остаётся, если закрыть окно чата: при следующем открытии этого
// диалога оно снова в поле ввода (решение 2026-10-15). Хранится в localStorage окна — на этом ПК,
// отдельно для каждого сотрудника и диалога. Старше 30 дней — выбрасывается.
const DRAFT_KEY = `chatDraft:${me.id}:${type}:${id}`;
const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
function readDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (d && typeof d.text === 'string' && Date.now() - d.at < DRAFT_MAX_AGE_MS) return d.text;
  } catch { /* испорченная запись — как будто черновика нет */ }
  return '';
}
function saveDraft(text) {
  try {
    if (text && text.trim()) localStorage.setItem(DRAFT_KEY, JSON.stringify({ text, at: Date.now() }));
    else localStorage.removeItem(DRAFT_KEY);
  } catch { /* хранилище недоступно — черновик просто не сохранится */ }
}
let draftTimer = null;
function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraft(textEl.value), 400);
}
// Окно закрывают сразу после набора — дописываем то, что не успело уйти по таймеру.
window.addEventListener('pagehide', () => { if (!editingId && draftTimer) { clearTimeout(draftTimer); saveDraft(textEl.value); } });
function setComposerText(text) {
  textEl.value = text || '';
  textEl.style.height = 'auto';
  if (textEl.value) {
    textEl.style.height = Math.min(textEl.scrollHeight, 120) + 'px';
    textEl.setSelectionRange(textEl.value.length, textEl.value.length);
  }
}
setComposerText(readDraft());

// Базовый набор эмодзи (как в разделе "часто используемые" на iPhone) — не полный юникодный
// список, а компактная сетка самых ходовых смайликов/жестов для рабочей переписки.
const EMOJI_LIST = [
  '😀', '😂', '🤣', '😊', '😉', '😍', '😘', '🥰', '😎', '🤩',
  '🙂', '🙃', '😇', '🤔', '😐', '😴', '😪', '😭', '😢', '😡',
  '🤯', '😱', '🥳', '😅', '😬', '🤫', '🤐', '🙄', '😏', '😜',
  '👍', '👎', '👏', '🙏', '👌', '✌️', '🤝', '💪', '🤞', '👋',
  '❤️', '🔥', '🎉', '✅', '❌', '⭐', '💯', '⏰', '☕', '📎',
];
const emojiPanel = document.getElementById('emojiPanel');
const emojiBtn = document.getElementById('emojiBtn');
emojiBtn.innerHTML = uiIcon('emoji');
// data-emoji хранит исходный символ для вставки в textarea (см. клик ниже) — сама кнопка теперь
// содержит картинку (emojiHtml), а не текстовый символ, чтобы выглядеть так же, как в сообщениях.
emojiPanel.innerHTML = EMOJI_LIST.map((e) => `<button type="button" data-emoji="${escapeAttr(e)}">${emojiHtml(e)}</button>`).join('');

function closeEmojiPanel() {
  emojiPanel.classList.remove('open');
  emojiBtn.classList.remove('active');
}
function toggleEmojiPanel() {
  const opening = !emojiPanel.classList.contains('open');
  emojiPanel.classList.toggle('open', opening);
  emojiBtn.classList.toggle('active', opening);
}
emojiBtn.addEventListener('click', toggleEmojiPanel);
emojiPanel.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const emoji = btn.dataset.emoji;
  const start = textEl.selectionStart ?? textEl.value.length;
  const end = textEl.selectionEnd ?? textEl.value.length;
  textEl.value = textEl.value.slice(0, start) + emoji + textEl.value.slice(end);
  const caret = start + emoji.length;
  textEl.focus();
  textEl.setSelectionRange(caret, caret);
  textEl.dispatchEvent(new Event('input')); // пересчитать высоту textarea, если добавили несколько подряд
});
document.addEventListener('click', (e) => {
  if (emojiPanel.classList.contains('open') && !e.target.closest('#emojiBtn') && !e.target.closest('#emojiPanel')) closeEmojiPanel();
});

// ---------- Загрузка файлов: видно, что идёт и сколько осталось ----------
// Раньше файл грузился молча: пока он шёл на сервер (большой — минуту и дольше), в ленте не было
// ничего, и сообщение появлялось, только когда загрузка кончится (жалоба пользователя 2026-11-19).
// Теперь в конце ленты — своя карточка «Загружается…» с полосой, процентом и кнопкой «Отменить»;
// загрузилось — карточка уступает место обычному сообщению. Короткую загрузку (меньше
// UPLOAD_BUBBLE_DELAY_MS) не показываем вовсе: карточка только мелькнула бы.
// Ход загрузки умеет показать только XMLHttpRequest (upload.onprogress), у fetch его нет.
const UPLOAD_BUBBLE_DELAY_MS = 300;
const uploadBubbles = new Map(); // номер → { el | null, timer, last: [loaded, total] }
let uploadSeq = 0;

// files — [{ name, size }]; cancel — что сделать по «Отменить». Возвращает номер карточки.
function showUploadBubble(files, cancel) {
  const n = `up${++uploadSeq}`;
  const entry = { el: null, timer: null, last: null };
  entry.timer = setTimeout(() => {
    const el = document.createElement('div');
    el.className = 'msg own uploading';
    el.innerHTML = `<div class="up-files">${files.map((f) => `<div class="up-file"><span class="up-fi">${uiIcon('file')}</span><span class="up-fn">${escapeHtml(f.name || 'файл')}</span><span class="up-fs">${fmtSize(f.size)}</span></div>`).join('')}</div>`
      + '<div class="up-bar"><span class="up-fill"></span></div>'
      + '<div class="up-row"><span class="up-state">Загружается…</span><button type="button" class="up-cancel">Отменить</button></div>';
    el.querySelector('.up-cancel').onclick = () => cancel();
    const box = document.getElementById('messages');
    box.appendChild(el);
    programmaticScroll = true;
    box.scrollTop = box.scrollHeight;
    entry.el = el;
    if (entry.last) paintUploadBubble(entry);
  }, UPLOAD_BUBBLE_DELAY_MS);
  uploadBubbles.set(n, entry);
  return n;
}
function paintUploadBubble(entry) {
  if (!entry.el || !entry.last) return;
  const [loaded, total] = entry.last;
  const pct = total ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;
  entry.el.querySelector('.up-fill').style.width = `${pct}%`;
  // Всё ушло, а ответа ещё нет — сервер записывает файл на диск; у большого это заметные секунды.
  entry.el.querySelector('.up-state').textContent = total && loaded >= total
    ? 'Сохраняется на сервере…'
    : `Загрузка ${pct}% · ${sizeNumLike(loaded, total)} из ${fmtSize(total)}`;
}
// Сколько отправлено — числом в тех же единицах, что и весь размер: «0.4 из 120.5 МБ», а не «512 КБ из
// 120.5 МБ» (смена единиц меняла длину строки, и текст прыгал; жалоба 2026-12-01).
function sizeNumLike(bytes, total) {
  if (total >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1);
  if (total >= 1024) return String(Math.round(bytes / 1024));
  return String(bytes || 0);
}
function updateUploadBubble(n, loaded, total) {
  const entry = uploadBubbles.get(n);
  if (!entry) return;
  entry.last = [loaded, total];
  paintUploadBubble(entry);
}
function removeUploadBubble(n) {
  const entry = uploadBubbles.get(n);
  if (!entry) return;
  clearTimeout(entry.timer);
  if (entry.el) entry.el.remove();
  uploadBubbles.delete(n);
}

// Один файл на сервер. onProgress(отправлено байт); возвращает { promise, abort }.
function uploadFile(file, onProgress) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve, reject) => {
    xhr.open('POST', `${serverUrl}/api/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* не JSON — ниже ошибка с кодом */ }
      if (xhr.status >= 200 && xhr.status < 300 && data.url) { onProgress(file.size); resolve(data); } // { url, name, size }
      else reject(new Error(data.error || `Сервер ответил ошибкой (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Сервер недоступен — проверьте подключение и повторите попытку.'));
    xhr.onabort = () => reject(Object.assign(new Error('отменено'), { cancelled: true }));
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

// Несколько файлов + подпись (если есть) уходят ОДНИМ сообщением — сервер хранит произвольное
// число файлов в одной записи, поэтому в ленте это тоже один пузырь, а не россыпь отдельных.
async function sendFilesWithCaption(files, caption) {
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  const sent = files.map(() => 0);
  let jobs = [];
  const bubble = showUploadBubble(files, () => jobs.forEach((j) => j.abort()));
  jobs = files.map((f, i) => uploadFile(f, (loaded) => {
    sent[i] = loaded;
    updateUploadBubble(bubble, sent.reduce((s, x) => s + x, 0), total);
  }));
  let uploaded;
  try {
    uploaded = await Promise.all(jobs.map((j) => j.promise));
  } catch (e) {
    jobs.forEach((j) => j.abort()); // один не прошёл — остальные грузить незачем: сообщение уходит целиком
    removeUploadBubble(bubble);
    if (e.cancelled) return; // человек сам нажал «Отменить»
    uiAlert(e.message, files.length > 1 ? 'Не удалось отправить файлы' : 'Не удалось отправить файл');
    return;
  }
  removeUploadBubble(bubble);
  const base = type === 'room' ? { type: 'send', room: id, text: caption } : { type: 'send', to: id, text: caption };
  sendPayload({ ...base, files: uploaded });
}

// Правила загрузки с сервера (GET /api/upload-rules, сервер 1.1.37+): запрещённый тип и размер видно в окне
// «Отправить файл» сразу, до загрузки (renderer/upload-rules.js). Минуту помним; не ответил — проверит сервер.
let uploadRulesCache = null;
async function getUploadRules() {
  if (uploadRulesCache && Date.now() - uploadRulesCache.at < 60000) return uploadRulesCache.rules;
  let rules = null;
  try {
    const res = await fetch(`${serverUrl}/api/upload-rules`, { headers: { Authorization: 'Bearer ' + token } });
    if (res.ok) rules = await res.json();
  } catch { /* нет связи — решит сервер при загрузке */ }
  uploadRulesCache = { at: Date.now(), rules };
  return rules;
}

// ---------- Модалка выбора способа отправки: быстро или с подписью ----------
async function openSendFilesModal(allFiles) {
  const rules = await getUploadRules();
  const problems = allFiles.map((f) => UploadRules.problem(f, rules));
  const files = allFiles.filter((f, i) => !problems[i]); // что отправится
  const count = files.length;
  const title = count === 1 ? 'Отправить файл' : `Отправить файлы (${count})`;
  const noun = count === 1 ? 'файл' : 'файлы';
  // У картинок — превью (blob: из самого файла, на сервер ещё ничего не ушло); убирается вместе с окном.
  const thumbs = allFiles.map((f, i) => (!problems[i] && isImageName(f.name) && f.size <= IMAGE_PREVIEW_MAX_BYTES ? URL.createObjectURL(f) : null));
  const bad = problems.filter(Boolean).length;
  // Что-то не отправится — сказать сразу; не отправится ничего — окно только объясняет почему.
  const note = !bad ? ''
    : count ? `<div class="sfp-note">Отмеченные красным не отправятся — остальные уйдут как обычно.</div>`
      : `<div class="sfp-note">${allFiles.length === 1 ? 'Этот файл нельзя отправить' : 'Эти файлы нельзя отправить'}.</div>`;

  const overlay = document.createElement('div');
  overlay.className = 'ui-modal-overlay';
  const box = document.createElement('div');
  box.className = 'ui-modal-box sfp-box';
  box.innerHTML = `
    <div class="ui-modal-title">${uiIcon('file')} ${count ? title : (allFiles.length === 1 ? 'Файл не отправить' : 'Файлы не отправить')}</div>
    <div class="sfp-list">${allFiles.map((f, i) => `<div class="sfp-item${thumbs[i] ? ' has-thumb' : ''}${problems[i] ? ' sfp-bad' : ''}">${thumbs[i] ? `<img class="sfp-thumb" alt="" src="${thumbs[i]}">` : ''}<span class="sfp-fn">${escapeHtml(f.name)}${problems[i] ? `<span class="sfp-err">${escapeHtml(problems[i])}</span>` : ''}</span><span class="sfp-fs">${fmtSize(f.size)}</span></div>`).join('')}</div>
    ${note}
    <div class="sfp-split"${count ? '' : ' hidden'}>
      <button class="sfp-half sfp-quick" id="sfpQuick">
        <div class="sfp-half-t">${uiIcon('send')} Быстро</div>
        <div class="sfp-half-d">Отправить ${noun} сразу, без подписи</div>
      </button>
      <div class="sfp-half sfp-caption">
        <div class="sfp-half-t">С подписью</div>
        <input id="sfpCaptionInput" placeholder="Текст к ${noun}у...">
        <button id="sfpCaptionSend">Отправить</button>
      </div>
    </div>
    <div class="sfp-cancel-row"><button id="sfpCancel">${count ? 'Отмена' : 'Закрыть'}</button></div>
  `;
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  const close = () => { overlay.remove(); thumbs.forEach((u) => u && URL.revokeObjectURL(u)); };
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.getElementById('sfpCancel').onclick = close;
  document.getElementById('sfpQuick').onclick = () => { close(); sendFilesWithCaption(files, ''); };
  const captionInput = document.getElementById('sfpCaptionInput');
  const sendWithCaption = () => { const caption = captionInput.value.trim(); close(); sendFilesWithCaption(files, caption); };
  document.getElementById('sfpCaptionSend').onclick = sendWithCaption;
  captionInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendWithCaption(); });
  if (count) captionInput.focus(); else document.getElementById('sfpCancel').focus();
}

document.getElementById('attach').addEventListener('click', () => document.getElementById('fileInput').click());
document.getElementById('fileInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (files.length && chatReachable) openSendFilesModal(files);
});

// ---------- Drag-and-drop: перетащили файлы прямо из проводника в окно чата ----------
let dragCounter = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  dragCounter++;
  document.getElementById('dropOverlay').classList.add('active');
});
window.addEventListener('dragover', (e) => e.preventDefault()); // без этого drop не сработает
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) document.getElementById('dropOverlay').classList.remove('active');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragCounter = 0;
  document.getElementById('dropOverlay').classList.remove('active');
  if (!chatReachable) return;
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length) openSendFilesModal(files);
});

// Файлы, отправленные через правый клик по контакту в ростере (окно чата могло только что открыться) —
// приходят одним пакетом и уходят одним сообщением, как и любая другая множественная отправка.
// (Сам пункт меню в ростере уже не появится для недоступного контакта — здесь просто вторая линия защиты.)
desktop.onFilesToSend((files) => {
  if (!chatReachable) return;
  const base = type === 'room' ? { type: 'send', room: id, text: '' } : { type: 'send', to: id, text: '' };
  sendPayload({ ...base, files });
});
// Ход этой загрузки — от главного процесса, карточка та же, что у загрузки из самого окна.
const mainUploadBubbles = new Map(); // номер главного процесса → номер карточки
desktop.onUploadProgress(({ n, state, loaded, total, files }) => {
  if (state === 'start') mainUploadBubbles.set(n, showUploadBubble(files, () => desktop.cancelUpload(n)));
  const bubble = mainUploadBubbles.get(n);
  if (!bubble) return;
  if (state === 'end') { removeUploadBubble(bubble); mainUploadBubbles.delete(n); return; }
  updateUploadBubble(bubble, loaded, total);
});
desktop.onShowAlert(({ message, title }) => uiAlert(message, title));

// ---------- История: по дням и полнотекстовый поиск ----------
let daysCache = [];

function dayLabel(dayStr) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const [y, m, d] = dayStr.split('-').map(Number);
  const day = new Date(y, m - 1, d);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return 'Сегодня';
  if (diff === 1) return 'Вчера';
  return day.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }); // «4 октября», без нуля — как в макете
}
function dayRange(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const since = new Date(y, m - 1, d).getTime();
  return { since, until: since + 24 * 3600 * 1000 };
}
function monthLabel(key) { // key = 'YYYY-MM'
  const [y, m] = key.split('-').map(Number);
  const label = new Date(y, m - 1, 1).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
  // «октябрь 2026 г.» → «Октябрь 2026»: в узкой колонке «г.» только занимает место.
  return (label.charAt(0).toUpperCase() + label.slice(1)).replace(/\s*г\.$/, '');
}

// Сообщения и строка ввода плавно гаснут и сдвигаются вниз, пока не закончится transition — и только
// тогда по-настоящему убираются из раскладки (display:none), иначе остаются невидимыми, но
// занимающими место (тот же приём, что у списка контактов в ростере при открытой панели профиля).
function hideChatBodySmoothly() {
  const box = document.getElementById('messages');
  // display:none обнуляет scrollHeight/scrollTop элемента (и то и другое читается как 0, пока он
  // скрыт) — если что-то попытается прокрутить его в этот момент (например, addMessage при живом
  // сообщении, пришедшем пока открыта История) или браузер просто не идеально восстановит скролл
  // после возврата в раскладку, список чуть сдвигается от того места, где реально был. Поэтому сами
  // запоминаем позицию явно, а не полагаемся на то, что она переживёт display:none сама по себе.
  box.dataset.wasAtBottom = (box.scrollHeight - box.scrollTop - box.clientHeight < 4) ? '1' : '';
  box.dataset.savedScrollTop = box.scrollTop;
  document.getElementById('replyBanner').style.display = 'none'; // не участвует в fade — просто убираем, пока открыта История
  ['messages', 'composer'].forEach((id) => {
    const el = document.getElementById(id);
    if (el.classList.contains('chat-hidden')) return;
    el.classList.add('chat-hidden');
    setTimeout(() => { if (el.classList.contains('chat-hidden')) el.style.display = 'none'; }, 200);
  });
}
function showChatBodySmoothly() {
  ['messages', 'composer'].forEach((id) => {
    const el = document.getElementById(id);
    el.style.display = 'flex'; // оба flex по базовым стилям — сначала возвращаем в раскладку (ещё прозрачным)...
    void el.offsetHeight; // ...форсируем reflow, чтобы transition не схлопнулся...
    el.classList.remove('chat-hidden'); // ...и только теперь плавно проявляем
  });
  const box = document.getElementById('messages');
  // Если до открытия Истории список был прокручен в самый низ — возвращаем именно в (новый) низ,
  // а не на старую абсолютную позицию: пока История была открыта, могли прийти новые сообщения
  // (см. addMessage), и scrollHeight мог вырасти. Если же пользователь читал более старые сообщения
  // (не внизу) — просто восстанавливаем точную позицию, где он и был.
  programmaticScroll = true;
  box.scrollTop = box.dataset.wasAtBottom ? box.scrollHeight : Number(box.dataset.savedScrollTop || 0);
  paintReplyBanner(); // восстановит видимость, если ответ так и не был отправлен/отменён за время открытой Истории
}

async function openHistoryPanel() {
  hideChatBodySmoothly();
  document.getElementById('historyPanel').classList.add('visible'); // а сама панель проявляется плавно
  document.getElementById('historyBtn').classList.add('active');
  document.getElementById('historyBtn').title = 'Скрыть историю переписки';
  const row = document.getElementById('hpSearchRow');
  row.innerHTML = `<div class="hp-search">${uiIcon('search')}<input id="hpSearch" placeholder="Поиск по всей истории переписки…"><span id="hpCount"></span></div>`;
  document.getElementById('hpSearch').addEventListener('input', debounceSearch);
  await loadDays();
  if (daysCache.length) selectDay(daysCache[0].day);
  else document.getElementById('hpMessages').innerHTML = '<div id="hpEmpty">Переписки пока не было</div>';
}
function closeHistoryPanel() {
  document.getElementById('historyPanel').classList.remove('visible'); // сначала плавно скрываем панель...
  showChatBodySmoothly(); // ...и одновременно проявляем сообщения/строку ввода обратно
  document.getElementById('historyBtn').classList.remove('active');
  document.getElementById('historyBtn').title = 'Открыть историю переписки';
}
document.getElementById('historyBtn').addEventListener('click', () => {
  document.getElementById('historyPanel').classList.contains('visible') ? closeHistoryPanel() : openHistoryPanel();
});

// Список дней группируем по месяцам (свернуто, кроме самого свежего) — плоский список за год
// был бы неюзабельным. Быстрый переход к конкретной дате всё равно проще через поиск сверху.
async function loadDays() {
  // Смещение часового пояса ЭТОГО компьютера — чтобы дни группировались как на часах у
  // сотрудника, а не по часовому поясу сервера (getTimezoneOffset() у JS даёт минуты с обратным
  // знаком, поэтому переворачиваем: для UTC+3 получится +180).
  const offsetMinutes = -new Date().getTimezoneOffset();
  daysCache = type === 'room'
    ? await api(`/api/history/room/${id}/days?offsetMinutes=${offsetMinutes}`)
    : await api(`/api/history/dm/${id}/days?offsetMinutes=${offsetMinutes}`);
  const box = document.getElementById('hpDays');
  box.innerHTML = '';
  if (!daysCache.length) return;

  const months = new Map(); // 'YYYY-MM' -> [{day,count}, ...]
  daysCache.forEach(d => {
    const key = d.day.slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(d);
  });

  [...months.entries()].forEach(([key, days], idx) => {
    const collapsed = idx !== 0; // самый свежий месяц раскрыт сразу, остальные свёрнуты
    const total = days.reduce((s, d) => s + d.count, 0);

    const header = document.createElement('div');
    header.className = 'mheader' + (collapsed ? ' collapsed' : '');
    header.innerHTML = `<span class="chev">${uiIcon('chevron')}</span><span class="mtitle">${monthLabel(key)}</span><span class="mcount">${total}</span>`;

    const list = document.createElement('div');
    list.className = 'mdays' + (collapsed ? ' collapsed' : '');
    days.forEach(d => {
      const btn = document.createElement('div');
      btn.className = 'dbtn';
      btn.dataset.day = d.day;
      btn.innerHTML = `<span class="dl">${dayLabel(d.day)}</span><span class="cnt" title="Сообщений за день">${d.count}</span>`;
      btn.onclick = () => selectDay(d.day);
      list.appendChild(btn);
    });

    header.onclick = () => { header.classList.toggle('collapsed'); list.classList.toggle('collapsed'); };
    box.appendChild(header);
    box.appendChild(list);
  });
}

// Подгрузка более старых результатов поиска при прокрутке вверх (см. hpState/scroll ниже). День
// (selectDay) не листается постранично — сервер отдаёт день целиком без ограничения LIMIT, там
// нечего подгружать. А вот поиск (roomHistorySearch/dmHistorySearch в server.js) режется по
// HISTORY_PAGE_SIZE (200) — в старом активном диалоге по частому слову легко упереться в этот
// потолок и не увидеть более ранние совпадения без подгрузки.
let hpState = { query: null, oldestId: null, hasMore: false, loading: false };

async function selectDay(day) {
  document.getElementById('hpSearch').value = '';
  [...document.querySelectorAll('#hpDays .dbtn')].forEach(b => b.classList.toggle('active', b.dataset.day === day));
  hpState = { query: null, oldestId: null, hasMore: false, loading: false };
  const { since, until } = dayRange(day);
  const q = `since=${since}&until=${until}`;
  const items = type === 'room' ? await api(`/api/history/room/${id}?${q}`) : await api(`/api/history/dm/${id}?${q}`);
  paintSearchCount(null);
  renderHistoryMessages(items, false);
}
// «4 совпадения» справа в строке поиска. null — поиск не идёт, надпись убрать.
function paintSearchCount(n, more) {
  const el = document.getElementById('hpCount');
  if (!el) return;
  if (n == null) { el.textContent = ''; return; }
  const mod10 = n % 10, mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? 'совпадение' : (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? 'совпадения' : 'совпадений');
  el.textContent = n ? `${more ? 'более ' : ''}${n} ${word}` : 'нет совпадений';
}

let searchDebounce;
function debounceSearch(e) {
  clearTimeout(searchDebounce);
  const value = e.target.value.trim();
  if (!value) { if (daysCache.length) selectDay(document.querySelector('#hpDays .dbtn.active')?.dataset.day || daysCache[0].day); return; }
  searchDebounce = setTimeout(() => runSearch(value), 250);
}
async function runSearch(text) {
  [...document.querySelectorAll('#hpDays .dbtn')].forEach(b => b.classList.remove('active'));
  hpState = { query: text, oldestId: null, hasMore: false, loading: false };
  const items = type === 'room'
    ? await api(`/api/history/room/${id}?q=${encodeURIComponent(text)}`)
    : await api(`/api/history/dm/${id}?q=${encodeURIComponent(text)}`);
  applySearchPage(items);
  paintSearchCount(items.length, hpState.hasMore);
  renderHistoryMessages(items, true, text);
}
function applySearchPage(items) {
  hpState.hasMore = items.length === 200; // HISTORY_PAGE_SIZE на сервере — полная страница значит, скорее всего, есть ещё
  if (items.length) hpState.oldestId = items[0].id; // items уже в хронологическом порядке (самое старое — первое)
}

function renderHistoryMessages(items, withDate, query) {
  const box = document.getElementById('hpMessages');
  if (!items.length) { box.innerHTML = '<div id="hpEmpty">Ничего не найдено</div>'; return; }
  box.innerHTML = items.map(m => bubbleHtml(m, { withDate, query, card: true })).join('');
  box.scrollTop = box.scrollHeight; // сразу к самым свежим сообщениям за день, а не к началу
}

// Прокрутка почти до самого верха ленты поиска — подгружаем более старую страницу совпадений и
// вставляем её сверху, сохраняя видимую позицию (иначе вставка сверху дёргала бы ленту вниз).
document.getElementById('hpMessages').addEventListener('scroll', async (e) => {
  const box = e.target;
  if (box.scrollTop > 40 || !hpState.hasMore || hpState.loading || !hpState.query) return;
  const state = hpState; // снимок — если пока грузится страница, пользователь переключится на другой
  state.loading = true;  // день/поиск (selectDay/runSearch создают НОВЫЙ hpState), применяем результат
  const prevHeight = box.scrollHeight; // только к тому состоянию, для которого его реально запросили
  const items = type === 'room'
    ? await api(`/api/history/room/${id}?q=${encodeURIComponent(state.query)}&before=${state.oldestId}`)
    : await api(`/api/history/dm/${id}?q=${encodeURIComponent(state.query)}&before=${state.oldestId}`);
  if (state !== hpState) return; // состояние уже сменилось — эта страница больше не актуальна
  applySearchPage(items);
  if (items.length) {
    const frag = document.createElement('div');
    frag.innerHTML = items.map(m => bubbleHtml(m, { withDate: true, query: state.query, card: true })).join('');
    while (frag.firstChild) box.insertBefore(frag.firstChild, box.firstChild);
    box.scrollTop = box.scrollHeight - prevHeight + box.scrollTop;
  }
  state.loading = false;
});

// Клик по прикреплённому файлу — скачивание через главный процесс (webContents.downloadURL),
// а не обычная навигация по ссылке: раньше здесь стоял target="_blank", из-за чего Electron
// открывал вспомогательное пустое окно, которое не закрывалось после сохранения файла.
// Кольцо прогресса: circumference = 2πr, r=10 (совпадает с радиусом окружности в разметке выше)
const RING_CIRCUMFERENCE = 2 * Math.PI * 10;
const activeDownloads = new Map(); // downloadId -> элемент <a class="file">, который сейчас качается

function startDownloadUi(link) {
  const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  link.classList.remove('done');
  link.classList.add('downloading');
  const bar = link.querySelector('.ring-bar');
  const pct = link.querySelector('.fi-pct');
  if (bar) {
    bar.style.strokeDasharray = RING_CIRCUMFERENCE;
    bar.style.strokeDashoffset = RING_CIRCUMFERENCE; // старт с пустого кольца
    bar.classList.add('indeterminate'); // пока не пришёл первый процент — крутится неопределённо
  }
  if (pct) pct.textContent = '';
  activeDownloads.set(id, link);
  return id;
}

desktop.onDownloadProgress(({ id, state, percent }) => {
  const link = activeDownloads.get(id);
  if (!link) return;
  const bar = link.querySelector('.ring-bar');
  const pct = link.querySelector('.fi-pct');

  if (state === 'progressing') {
    if (percent == null) return; // сервер не прислал размер файла — оставляем неопределённое вращение
    if (bar) {
      bar.classList.remove('indeterminate');
      bar.style.strokeDashoffset = RING_CIRCUMFERENCE * (1 - percent / 100);
    }
    if (pct) pct.textContent = percent;
    return;
  }

  // Готово (успешно или с ошибкой) — показываем галочку на пару секунд и возвращаем обычную иконку
  activeDownloads.delete(id);
  link.classList.remove('downloading');
  if (state === 'completed') {
    link.classList.add('done');
    setTimeout(() => link.classList.remove('done'), 2500);
    chatToast('Файл успешно скачан');
  } else if (state === 'failed') {
    uiAlert('Не удалось скачать файл — проверьте подключение и повторите попытку.', 'Ошибка скачивания');
  }
});

desktop.onToast(({ message, error }) => chatToast(message, { error }));

// Короткоживущий (60с) токен на скачивание конкретного файла — запрашивается прямо перед тем, как
// он понадобится (клик/ПКМ), а не подставляется в ссылку заранее: карточка файла может пролежать
// в открытом окне часами, а токен в её href к этому моменту уже истёк бы (см. /api/download-token
// в server.js — там же объяснение, зачем это вообще нужно вместо основного сессионного токена).
async function getDownloadUrl(relUrl, name) {
  const { token: dlToken } = await api(`/api/download-token?path=${encodeURIComponent(relUrl)}`);
  return `${serverUrl}${relUrl}?token=${dlToken}&name=${encodeURIComponent(name || 'файл')}`;
}

function wireFileClicks(container) {
  container.addEventListener('click', async (e) => {
    const link = e.target.closest('a.file');
    if (!link) return;
    e.preventDefault();
    const id = startDownloadUi(link);
    try {
      const url = await getDownloadUrl(link.dataset.url, link.dataset.name);
      desktop.downloadFile(url, id);
    } catch {
      chatToast('Не удалось начать скачивание — проверьте подключение.', { error: true });
    }
  });
}
wireFileClicks(document.getElementById('messages'));
wireFileClicks(document.getElementById('hpMessages'));

// ---------- Картинки прямо в ленте ----------
// Просьба пользователя 2026-11-19: картинку видно сразу, а не файлом, который надо скачать и открыть.
// Сервер о картинках ничего нового не знает: это обычный файл сообщения (старые клиенты так его и
// показывают — карточкой). Окно само скачивает картинку по короткому токену, как при щелчке по
// файлу, и держит её в памяти (blob:): CSP окна берёт картинки только свои, data: и blob:, но не с
// адреса сервера. Качаем, только когда картинка показалась на экране (IntersectionObserver), —
// в ленте за три дня их может быть много. Очень большие (IMAGE_PREVIEW_MAX_BYTES) не тянем: они
// остаются обычной карточкой.
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'];
const IMAGE_PREVIEW_MAX_BYTES = 15 * 1024 * 1024;
function isImageName(name) { return IMAGE_EXTS.includes(String(name || '').split('.').pop().toLowerCase()); }
function isPreviewableImage(f) {
  return f.exists !== false && isImageName(f.name) && (!f.size || f.size <= IMAGE_PREVIEW_MAX_BYTES);
}
function imagePreviewHtml(f) {
  return `<button type="button" class="img-prev" data-url="${escapeAttr(f.url)}" data-name="${escapeAttr(f.name || 'картинка')}" title="${escapeAttr(f.name || '')}"><span class="img-ph">${uiIcon('file')}</span></button>`;
}

const imageBlobs = new Map(); // url → Promise<blob: url> — одна и та же картинка качается один раз
function imageBlobUrl(url, name) {
  if (!imageBlobs.has(url)) {
    const p = (async () => {
      const res = await fetch(await getDownloadUrl(url, name));
      if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
      return URL.createObjectURL(await res.blob());
    })();
    p.catch(() => imageBlobs.delete(url)); // не вышло — при следующем показе попробуем снова
    imageBlobs.set(url, p);
  }
  return imageBlobs.get(url);
}

// Лента была прокручена до конца — после подгрузки картинки (она выше заглушки) остаётся в конце.
function atBottom(box) { return box.scrollHeight - box.scrollTop - box.clientHeight < 40; }
async function loadImagePreview(el) {
  if (el.dataset.state === 'loading' || el.dataset.state === 'done') return;
  el.dataset.state = 'loading';
  el.classList.remove('img-failed');
  let src;
  try {
    src = await imageBlobUrl(el.dataset.url, el.dataset.name);
  } catch {
    el.dataset.state = 'error';
    el.classList.add('img-failed');
    el.title = 'Картинку не удалось загрузить — щёлкните, чтобы попробовать ещё раз';
    return;
  }
  const img = new Image();
  img.alt = el.dataset.name;
  img.onload = () => {
    const box = el.closest('#messages, #hpMessages');
    const stick = box && atBottom(box);
    el.textContent = '';
    el.appendChild(img);
    el.dataset.state = 'done';
    el.title = `${el.dataset.name} — щёлкните, чтобы открыть`;
    if (stick) { if (box.id === 'messages') programmaticScroll = true; box.scrollTop = box.scrollHeight; }
  };
  // Расширение картинки, а внутри не картинка (или формат, которого Chromium не знает) — убираем
  // заглушку: остаётся обычная карточка файла под ней.
  img.onerror = () => el.remove();
  img.src = src;
}

const imageObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    imageObserver.unobserve(e.target);
    loadImagePreview(e.target);
  }
}, { rootMargin: '200px' });
// Новые заглушки появляются из многих мест (лента, подгрузка истории, поиск) — следим за самими
// контейнерами, а не за каждым местом, где рисуется сообщение.
function watchImagePreviews(container) {
  const scan = () => container.querySelectorAll('.img-prev:not([data-state])').forEach((el) => {
    el.dataset.state = 'waiting';
    imageObserver.observe(el);
  });
  new MutationObserver(scan).observe(container, { childList: true, subtree: true });
  scan();
  container.addEventListener('click', (e) => {
    const el = e.target.closest('.img-prev');
    if (!el) return;
    e.preventDefault();
    if (el.dataset.state === 'error') { loadImagePreview(el); return; }
    if (el.dataset.state === 'done') openImageViewer(el.dataset.url, el.dataset.name);
  });
}
watchImagePreviews(document.getElementById('messages'));
watchImagePreviews(document.getElementById('hpMessages'));

// Просмотр во всё окно. Картинка сначала вписана в окно (маленькая — в своей величине). Увеличить:
// колесо мыши (к точке под курсором), щелчок по картинке (туда же; повторный — обратно вписать),
// кнопки «−» / «+», клавиши + / − / 0. Увеличенную двигают мышью. Раньше щелчок лишь переключал на
// натуральную величину: маленький снимок экрана при этом не увеличивался вовсе, а большой прыгал в
// левый верхний угол (жалоба пользователя 2026-12-01).
// «Сохранить как…» — тем же путём, что ПКМ по файлу. Закрыть — крестик, Esc, щелчок мимо картинки.
async function openImageViewer(url, name) {
  let src;
  try { src = await imageBlobUrl(url, name); } catch { return; }
  const overlay = document.createElement('div');
  overlay.className = 'img-viewer';
  overlay.innerHTML = `<div class="iv-bar"><span class="iv-name">${escapeHtml(name)}</span>`
    + `<button type="button" class="iv-btn iv-out" title="Уменьшить (−)">${uiIcon('minus')}</button>`
    + '<button type="button" class="iv-zoom" title="Вписать в окно (0)">100%</button>'
    + `<button type="button" class="iv-btn iv-in" title="Увеличить (+)">${uiIcon('plus')}</button>`
    + `<button type="button" class="iv-btn iv-save" title="Сохранить как…">${uiIcon('download')}</button>`
    + `<button type="button" class="iv-btn iv-close" title="Закрыть (Esc)">${uiIcon('close')}</button></div>`
    + `<div class="iv-stage"><img alt="${escapeAttr(name)}" src="${escapeAttr(src)}" draggable="false"></div>`;
  const stage = overlay.querySelector('.iv-stage');
  const img = stage.querySelector('img');
  const zoomLabel = overlay.querySelector('.iv-zoom');

  // Масштаб — к натуральной величине (1 = 100%); tx, ty — левый верхний угол картинки в окне просмотра.
  let scale = 1, tx = 0, ty = 0, fit = 1;
  const nat = () => ({ w: img.naturalWidth || 1, h: img.naturalHeight || 1 });
  const maxScale = () => Math.max(4, fit * 8);
  function clampPos() {
    const { w, h } = nat();
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const iw = w * scale, ih = h * scale;
    // Меньше окна — по центру; больше — край картинки не отходит от края окна.
    tx = iw <= sw ? (sw - iw) / 2 : Math.min(0, Math.max(sw - iw, tx));
    ty = ih <= sh ? (sh - ih) / 2 : Math.min(0, Math.max(sh - ih, ty));
  }
  function paint() {
    clampPos();
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    stage.classList.toggle('zoomed', scale > fit + 1e-6);
  }
  function computeFit() {
    const { w, h } = nat();
    fit = Math.min(stage.clientWidth / w, stage.clientHeight / h, 1);
  }
  function resetToFit() { computeFit(); scale = fit; paint(); }
  // Новый масштаб, точка (cx, cy) окна остаётся под курсором.
  function zoomAt(next, cx, cy) {
    next = Math.min(maxScale(), Math.max(fit, next));
    const px = (cx - tx) / scale, py = (cy - ty) / scale;
    scale = next;
    tx = cx - px * scale; ty = cy - py * scale;
    paint();
  }
  const center = () => [stage.clientWidth / 2, stage.clientHeight / 2];
  const local = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  // Колесо: шаг 20%.
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    stage.classList.add('instant');
    zoomAt(scale * (e.deltaY < 0 ? 1.2 : 1 / 1.2), ...local(e));
  }, { passive: false });

  // Перетаскивание увеличенной; щелчок без движения — увеличить в точку / вписать обратно.
  let drag = null;
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, tx, ty, moved: false, onImg: e.target === img };
    e.preventDefault();
  });
  const onMove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    if (scale <= fit + 1e-6) return; // вписанную двигать некуда
    stage.classList.add('instant', 'dragging');
    tx = drag.tx + dx; ty = drag.ty + dy;
    paint();
  };
  const onUp = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    stage.classList.remove('dragging');
    if (d.moved) return;
    stage.classList.remove('instant'); // щелчок — с плавным переходом
    if (!d.onImg) { close(); return; }
    if (scale > fit + 1e-6) resetToFit();
    else zoomAt(Math.max(fit * 2.5, 1), ...local(e));
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);

  const step = (k) => { stage.classList.remove('instant'); zoomAt(scale * k, ...center()); };
  overlay.querySelector('.iv-in').onclick = () => step(1.5);
  overlay.querySelector('.iv-out').onclick = () => step(1 / 1.5);
  zoomLabel.onclick = () => { stage.classList.remove('instant'); resetToFit(); };

  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (e.key === '+' || e.key === '=') { e.preventDefault(); step(1.5); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); step(1 / 1.5); }
    else if (e.key === '0') { e.preventDefault(); stage.classList.remove('instant'); resetToFit(); }
  };
  // Окно чата растянули — вписанная картинка вписывается заново, увеличенная остаётся как была.
  const onResize = () => { const wasFit = scale <= fit + 1e-6; computeFit(); if (wasFit) scale = fit; else scale = Math.max(scale, fit); stage.classList.add('instant'); paint(); };
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('resize', onResize);
  };
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  overlay.querySelector('.iv-close').onclick = close;
  overlay.querySelector('.iv-save').onclick = async () => {
    try { desktop.saveFileAs({ url: await getDownloadUrl(url, name), name }); }
    catch { chatToast('Не удалось подготовить файл — проверьте подключение.', { error: true }); }
  };
  document.body.appendChild(overlay);
  stage.classList.add('instant');
  if (img.complete && img.naturalWidth) resetToFit();
  else img.addEventListener('load', resetToFit, { once: true });
}

// Картинка из буфера обмена — Ctrl+V после «Print Screen» или «Ножниц» (и скопированные в Проводнике
// файлы): то же окно «Отправить файл», что при перетаскивании. Есть в буфере текст — это обычная
// вставка текста (из Word вместе с текстом копируется и картинка его фрагмента — её не берём).
// У картинки из буфера имени нет (Chromium называет её image.png) — даём понятное, с датой и временем.
function pastedFileName(file) {
  if (file.name && file.name !== 'image.png') return file;
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const name = `Снимок ${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.${ext}`;
  return new File([file], name, { type: file.type, lastModified: file.lastModified });
}
document.addEventListener('paste', (e) => {
  const cd = e.clipboardData;
  if (!cd || !cd.files || !cd.files.length || cd.getData('text/plain')) return;
  e.preventDefault();
  if (!chatReachable) return;
  openSendFilesModal(Array.from(cd.files).map(pastedFileName));
});

// ПКМ по сообщению: на файле — "Сохранить как...", на тексте — "Копировать текст". Меню —
// в оформлении клиента (uiContextMenu); буфер обмена и диалог "Сохранить как" — в главном процессе.
function wireMessageContextMenu(container) {
  container.addEventListener('contextmenu', (e) => {
    const fileLink = e.target.closest('a.file');
    if (fileLink) {
      e.preventDefault();
      const name = fileLink.dataset.name;
      uiContextMenu(e.clientX, e.clientY, [{
        label: `Сохранить «${name}» как…`, icon: 'download',
        onClick: async () => {
          try { desktop.saveFileAs({ url: await getDownloadUrl(fileLink.dataset.url, name), name }); }
          catch { chatToast('Не удалось подготовить файл — проверьте подключение.', { error: true }); }
        },
      }]);
      return;
    }
    const txtEl = e.target.closest('.txt');
    if (txtEl) {
      e.preventDefault();
      const items = [{ label: 'Копировать текст', icon: 'copy', onClick: () => desktop.copyText(txtEl.dataset.rawText || '') }];
      const ownMsg = txtEl.closest('.msg.own[data-id]');
      if (ownMsg) items.push({ label: 'Изменить', icon: 'pencil', onClick: () => startEdit(Number(ownMsg.dataset.id)) });
      if (ownMsg) items.push({ label: 'Удалить', icon: 'trash', onClick: () => confirmDelete(Number(ownMsg.dataset.id)) });
      uiContextMenu(e.clientX, e.clientY, items);
    }
  });
}
wireMessageContextMenu(document.getElementById('messages'));
wireMessageContextMenu(document.getElementById('hpMessages'));
wireMessageToolbar(document.getElementById('messages'));
wireMessageToolbar(document.getElementById('hpMessages'));

// Неотправленное с прошлого раза показываем сразу, не дожидаясь истории: без связи она не загрузится
// вовсе, а человек открыл чат как раз посмотреть, что с его сообщением. В конце ленты оно остаётся
// благодаря addMessage — тот держит неотправленное последним.
restoreOutbox();
loadHistory().catch(() => {}).finally(() => { historyShown = true; reportContentReady(); });
connectWs();

// Обработчики, которые раньше стояли прямо в разметке (onclick=/onsubmit=): CSP окна запрещает
// встроенный код целиком, поэтому они назначаются отсюда.
document.getElementById('send').addEventListener('click', () => send());
