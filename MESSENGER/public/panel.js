// Веб-панель «Искры»: скрипт. Подключается из index.html относительным адресом — так панель
// работает и напрямую, и через платформу (/modules/messenger/).
/* --- Выпадающий список ---
   Системный <select> оформить нельзя: стрелку рисует браузер, она прижата к
   краю, а раскрытый перечень берёт вид от системы и в палитру не попадает.
   Настоящий select остаётся в разметке скрытым — весь код, который читает и
   пишет .value, работает как раньше, — а видимую часть рисуем сами.
   Тот же приём, что и в панели платформы; общей сборки у сервисов нет,
   поэтому код продублирован сознательно. */
(function () {
  var CHEVRON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>';

  function enhance(sel) {
    if (sel.dataset.enhanced) return;
    sel.dataset.enhanced = '1';
    var wrap = document.createElement('div');
    wrap.className = 'select-wrap';
    if (sel.style.width) wrap.style.width = sel.style.width;
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'select-btn';
    btn.innerHTML = '<span class="select-value"></span><span class="select-chevron">' + CHEVRON + '</span>';
    wrap.appendChild(btn);

    var menu = document.createElement('div');
    menu.className = 'select-menu';
    menu.hidden = true;
    wrap.appendChild(menu);

    var label = btn.querySelector('.select-value');
    function syncLabel() {
      var opt = sel.options[sel.selectedIndex];
      label.textContent = opt ? opt.textContent : '';
    }
    function close() { wrap.classList.remove('open'); menu.hidden = true; }
    function open() {
      menu.innerHTML = '';
      Array.prototype.forEach.call(sel.options, function (opt, i) {
        if (opt.hidden) return; // скрытый пункт (например, «Общая комната» без сообщений) — не показываем
        var row = document.createElement('div');
        row.className = 'select-option' + (i === sel.selectedIndex ? ' selected' : '');
        row.textContent = opt.textContent;
        row.onclick = function () {
          sel.selectedIndex = i;
          syncLabel();
          close();
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        };
        menu.appendChild(row);
      });
      wrap.classList.add('open');
      menu.hidden = false;
    }
    wrap._close = close;
    btn.onclick = function () { menu.hidden ? open() : close(); };
    sel.addEventListener('change', syncLabel);
    syncLabel();
  }

  function enhanceAll() {
    document.querySelectorAll('select:not([data-enhanced])').forEach(enhance);
  }
  // Щелчок мимо закрывает открытые списки — один обработчик на страницу, в фазе перехвата: так его не
  // гасит ничей stopPropagation, и, открыв второй список, первый больше не остаётся висеть открытым.
  document.addEventListener('pointerdown', function (e) {
    document.querySelectorAll('.select-wrap.open').forEach(function (w) { if (!w.contains(e.target) && w._close) w._close(); });
  }, true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enhanceAll);
  else enhanceAll();
  // Экраны перерисовываются, поэтому следим за появлением новых select.
  new MutationObserver(enhanceAll).observe(document.documentElement, { childList: true, subtree: true });
})();

/* --- Выбор файла ---
   Кнопку голого <input type="file"> («Выберите файл») рисует браузер, и в палитру она не
   попадает. В разметке input лежит внутри <label class="file-pick"> невидимым, рядом —
   своя кнопка и имя выбранного файла (стили — .file-pick в panel.css). Здесь только имя.
   Код панели сбрасывает выбор присваиванием input.value = '' (после выкладки версии или
   загрузки сертификата), а события change при этом нет — поэтому у каждого такого input
   перехвачено присваивание value: после него подпись тоже обновляется. */
(function () {
  const valueProp = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const plural = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'файл'
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'файла' : 'файлов');

  function sync(input) {
    const pick = input.closest('.file-pick');
    const label = pick && pick.querySelector('.file-pick-name');
    if (!label) return;
    const names = Array.from(input.files || []).map((f) => f.name);
    pick.classList.toggle('has-file', names.length > 0);
    label.textContent = !names.length ? (label.dataset.empty || 'Файл не выбран')
      : names.length === 1 ? names[0]
      : `${names.length} ${plural(names.length)}: ${names.join(', ')}`;
    label.title = names.join('\n');
  }

  document.querySelectorAll('.file-pick input[type="file"]').forEach((input) => {
    input.addEventListener('change', () => sync(input));
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() { return valueProp.get.call(this); },
      set(v) { valueProp.set.call(this, v); sync(this); },
    });
    sync(input);
  });
})();

let token = localStorage.getItem('admin_token');
let me = JSON.parse(localStorage.getItem('admin_me') || 'null');
let usersCache = [], deptsCache = [];
// path/oldestId/hasMore — курсор постраничной подгрузки (см. loadMoreHistory): admin/history/*
// в server.js режет ответ по HISTORY_PAGE_SIZE (200) — в старом активном диалоге этого может не
// хватить, дальше 200 сообщений назад без подгрузки было не прокрутить.
let lastHistory = { type: 'room', path: null, items: [], oldestId: null, hasMore: false };

async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opts?.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}

// Окна и уведомления — свои (ui-dialog.js), не браузерные alert/confirm/prompt. Правило одно на всю
// панель: что не получилось или что нужно обязательно прочесть — окном с кнопкой «Понятно»
// (uiAlert); «готово, отправлено» — коротким уведомлением внизу, которое исчезает само (uiToast).
function showError(e) {
  return uiAlert(e instanceof Error ? e.message : String(e), { title: 'Не получилось' });
}

async function doLogin() {
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  const errEl = document.getElementById('authErr');
  errEl.textContent = '';
  try {
    const res = await fetch('api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || 'Ошибка входа'; return; }
    if (!data.user.can_admin) { errEl.textContent = 'Эта панель только для администраторов. Используйте приложение для Windows.'; return; }
    token = data.token; me = data.user;
    localStorage.setItem('admin_token', token);
    localStorage.setItem('admin_me', JSON.stringify(me));
    startDash();
  } catch { errEl.textContent = 'Сервер недоступен'; }
}

function logout() {
  localStorage.removeItem('admin_token');
  localStorage.removeItem('admin_me');
  tellPlatform({ type: 'auth', loggedIn: false });
  location.reload();
}

// ---------- Панель внутри «Центра» ----------
// Платформа показывает панель во фрейме со своего же адреса (/modules/messenger/).
// Тогда разделы переключаются из меню платформы: свои вкладки панель прячет, а
// платформе сообщает о входе и выходе — по входу пункт «Искра» в меню становится
// группой с разделами. Раздел приходит сообщением {type:'open'} или якорем при
// загрузке (#users). Сообщения — только с этого же адреса и только от родителя.
const EMBEDDED = (() => {
  try { return window.parent !== window && window.parent.location.origin === location.origin; } catch { return false; }
})();
if (EMBEDDED) document.documentElement.classList.add('embedded');

function tellPlatform(msg) {
  if (EMBEDDED) window.parent.postMessage({ from: 'module', ...msg }, location.origin);
}

const VIEW_NAMES = [...document.querySelectorAll('.nav-item')].map((i) => i.dataset.view);
let pendingView = null;
// «Нагрузка» и «Логи» были отдельными разделами — теперь вкладки «Обзора». Старое имя раздела
// (из закладки #logs или из меню «Центра» прежней версии) открывает «Обзор» на нужной вкладке.
let overviewTab = (() => { try { return localStorage.getItem('overviewTab') === 'logs' ? 'logs' : 'load'; } catch { return 'load'; } })();
// «Рассылка» — вкладка раздела «Переписки» (решение пользователя 2026-10-15).
let historyTab = (() => { try { return localStorage.getItem('historyTab') === 'broadcast' ? 'broadcast' : 'chats'; } catch { return 'chats'; } })();
function aliasView(v) {
  if (v === 'load' || v === 'logs') { overviewTab = v; return 'overview'; }
  if (v === 'broadcast') { historyTab = 'broadcast'; return 'history'; }
  return v;
}
function viewFromHash() {
  const v = aliasView(decodeURIComponent(location.hash.replace(/^#/, '')));
  return VIEW_NAMES.includes(v) ? v : null;
}

window.addEventListener('message', (e) => {
  if (!EMBEDDED || e.origin !== location.origin || e.source !== window.parent || !e.data || e.data.to !== 'module') return;
  const view = e.data.type === 'open' ? aliasView(e.data.view) : null;
  if (view && VIEW_NAMES.includes(view)) {
    // До входа раздел запоминаем — откроется сразу после него.
    if (document.getElementById('dash').classList.contains('active')) activateView(view);
    else pendingView = view;
  }
});

// Открытие раздела. Вынесено из обработчика клика, потому что раздел
// открывается не только кликом: он же активен при первой загрузке панели.
// Пока это жило внутри onclick, опрос присутствия при загрузке не запускался
// вовсе — статусы появлялись, только если уйти на другую вкладку и вернуться.
function activateView(name) {
  name = aliasView(name);
  tellPlatform({ type: 'view', view: name });
  document.querySelectorAll('.nav-item').forEach(i => i.classList.toggle('active', i.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));

  // Список подключённых меняется постоянно — перечитываем при каждом заходе в раздел, а не
  // показываем то, что было на момент входа в панель.
  if (name === 'updates') loadClients();
  if (name === 'tls') loadTls();
  // Статусы в списке пользователей обновляем, только пока раздел открыт:
  // держать опрос постоянно незачем.
  if (name === 'users') startPresencePolling();
  else stopPresencePolling();
  // «Обзор»: открытая вкладка — «Нагрузка» (обновляется сама, пока на виду) или «Логи».
  if (name === 'overview') showOverviewTab(overviewTab);
  else stopLoadPolling();
  if (name === 'history') showHistoryTab(historyTab);
}

// Вкладка раздела «Переписки»: сами переписки или рассылка всем. Выбор запоминается.
function showHistoryTab(tab) {
  historyTab = tab === 'broadcast' ? 'broadcast' : 'chats';
  try { localStorage.setItem('historyTab', historyTab); } catch { /* не запомнится — не беда */ }
  document.querySelectorAll('.hist-tab').forEach((b) => b.classList.toggle('on', b.dataset.ht === historyTab));
  document.querySelectorAll('.hist-pane').forEach((p) => p.classList.toggle('on', p.id === 'ht-' + historyTab));
  if (historyTab === 'broadcast') broadcastEditor();
  else loadAdminGroups();
}

// Вкладка «Обзора». Выбор запоминается в этом браузере.
function showOverviewTab(tab) {
  overviewTab = tab === 'logs' ? 'logs' : 'load';
  try { localStorage.setItem('overviewTab', overviewTab); } catch { /* не запомнится — не беда */ }
  document.querySelectorAll('.ov-tab[data-ov]').forEach((b) => b.classList.toggle('on', b.dataset.ov === overviewTab));
  document.querySelectorAll('.ov-pane').forEach((p) => p.classList.toggle('on', p.id === 'ov-' + overviewTab));
  if (overviewTab === 'load') startLoadPolling();
  else { stopLoadPolling(); loadLogs(); }
}

document.querySelectorAll('.nav-item').forEach(item => {
  item.onclick = () => activateView(item.dataset.view);
});

function fmtUptime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return `Работает без перезапуска: ${h} ч ${m} мин`;
}

async function loadStats() {
  const s = await api('api/admin/stats');
  document.getElementById('statUsers').textContent = s.usersTotal;
  document.getElementById('statOnline').textContent = s.onlineNow;
  document.getElementById('statDepts').textContent = s.departmentsTotal;
  document.getElementById('statMsgs').textContent = s.messagesTotal;
  document.getElementById('statUptime').textContent = fmtUptime(s.uptimeSeconds);
}

// Присутствие: кто в сети и с каких машин. Берём по HTTP, а не только из
// WebSocket, потому что панель открывают и через прокси платформы, где апгрейд
// до WS не пробрасывается, — статус должен показываться в любом случае.
let presenceCache = {};
let presenceTimer = null;

let presenceConnections = null;   // сколько сокетов видит сервер; null — ещё не спрашивали

async function loadPresence() {
  try {
    const { users, connections } = await api('api/admin/presence');
    presenceCache = users || {};
    presenceConnections = typeof connections === 'number' ? connections : null;
    renderUsers();
  } catch { /* не критично: список пользователей покажется без статусов */ }
}

// Опрос идёт, только пока вкладка открыта: держать его постоянно незачем.
function startPresencePolling() {
  stopPresencePolling();
  loadPresence();
  presenceTimer = setInterval(loadPresence, 15000);
}
function stopPresencePolling() {
  if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
}

const PRESENCE_LABEL = { active: 'в сети', idle: 'отошёл', offline: 'не в сети' };

function sinceText(ts) {
  if (!ts) return '';
  const min = Math.floor((Date.now() - ts) / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч`;
  return `${Math.floor(h / 24)} дн`;
}

function renderUsers() {
  const list = document.getElementById('usersList');
  if (!list) return;
  const q = (document.getElementById('userSearch')?.value || '').trim().toLowerCase();
  const matches = (u) => {
    if (!q) return true;
    const hosts = (presenceCache[u.id]?.hosts || []).join(' ').toLowerCase();
    return u.username.toLowerCase().includes(q)
      || (u.display_name || '').toLowerCase().includes(q)
      || hosts.includes(q);   // искать по имени ПК — привычнее, когда звонит «человек с PC-209»
  };
  const filtered = usersCache.filter(matches);

  const count = document.getElementById('usersCount');
  if (count) {
    const online = usersCache.filter(u => (presenceCache[u.id]?.state || 'offline') !== 'offline').length;
    let text = `${filtered.length} из ${usersCache.length}, в сети ${online}`;
    // Когда в сети никого, а соединений ноль — это не поломка панели, а
    // отсутствие подключённых клиентов. Разница важная: в первом случае чинят
    // панель, во втором — смотрят, почему клиенты не доходят до сервера.
    if (!online && presenceConnections === 0) text += ' · сервер не видит ни одного подключения';
    count.textContent = text;
  }

  if (!filtered.length) {
    list.innerHTML = '<div style="color:var(--muted); text-align:center; padding:22px;">Никого не найдено</div>';
    return;
  }

  // Порядок блоков — тот же, что у отделов на вкладке выше: его задаёт
  // администратор перетаскиванием, и список пользователей обязан ему следовать,
  // иначе порядок отделов означал бы что-то только в одном месте панели.
  const byName = (a, b) =>
    (a.display_name || a.username).localeCompare(b.display_name || b.username, 'ru');

  const blocks = deptsCache.map(d => ({
    name: d.name,
    users: filtered.filter(u => (u.departments || []).some(x => x.id === d.id)).sort(byName),
  }));
  // «Без отдела» всегда последним: это не отдел, а остаток.
  const orphans = filtered.filter(u => !(u.departments || []).length).sort(byName);
  if (orphans.length) blocks.push({ name: 'Без отдела', users: orphans, orphan: true });

  // Пустые отделы показываем только когда не ищем. При поиске они были бы
  // шумом: человек ищет конкретного сотрудника, а не изучает состав отделов.
  const visible = blocks.filter(b => b.users.length || !q);

  list.innerHTML = visible.map(b => `
    <div class="dept-block">
      <div class="dept-head${b.users.length ? '' : ' empty'}">
        <span class="name">${escapeHtml(b.name)}</span>
        <span class="count">${b.users.length ? `${b.users.length} чел.` : 'никого'}</span>
      </div>
      ${b.users.length
        ? b.users.map(u => userRowHtml(u, b.name)).join('')
        : '<div class="dept-empty">В этом отделе пока никого нет.</div>'}
    </div>`).join('');
}

// Строка одного человека. Вынесена из renderUsers отдельно, потому что теперь
// вызывается из каждого блока отдела, а не один раз по плоскому списку.
//
// blockName — отдел, в блоке которого строка сейчас рисуется. Нужен, чтобы
// подпись «ещё в» перечисляла ОСТАЛЬНЫЕ отделы человека: сотрудник в двух
// отделах встречается в списке дважды, и без этой подписи непонятно, почему.
function userRowHtml(u, blockName) {
  const p = presenceCache[u.id] || { state: 'offline', hosts: [], since: null };
  const other = (u.departments || []).map(d => d.name).filter(n => n && n !== blockName);
  // Машин может быть несколько — человек сидит и за своим ПК, и за чужим;
  // показываем все, иначе непонятно, откуда он на самом деле.
  const hosts = (p.hosts || []).length ? p.hosts.map(escapeHtml).join(', ') : '—';
  const caps = [];
  if (u.can_admin) caps.push('админка');
  if (u.can_broadcast) caps.push('рассылки');
  return `<div class="user-row">
    <div class="user-id">
      <span class="user-dot ${p.state}" title="${PRESENCE_LABEL[p.state]}"></span>
      <div style="min-width:0;">
        <div class="user-login">${escapeHtml(u.display_name || u.username)}</div>
        <div class="user-sub" title="Логин — что сотрудник вводит при входе в клиент">логин: ${escapeHtml(u.username)}</div>
      </div>
    </div>
    <div class="user-cell">${PRESENCE_LABEL[p.state]}${p.since ? ` · ${sinceText(p.since)}` : ''}</div>
    <div class="user-cell user-hosts" title="${escapeHtml((p.hosts || []).join(', '))}">${hosts}</div>
    <div class="user-cell">
      ${caps.length ? `<div class="user-caps">${caps.map(c => `<span class="cap-chip">${c}</span>`).join('')}</div>` : ''}
      ${other.length ? `<div style="margin-top:${caps.length ? 4 : 0}px;">ещё в: ${escapeHtml(other.join(', '))}</div>` : ''}
    </div>
      <button class="user-menu-btn${menuOpenFor === u.id ? ' open' : ''}" type="button"
        title="Действия: права, отделы, пароль, удаление" aria-label="Действия с пользователем ${escapeHtml(u.username)}"
        aria-haspopup="menu" aria-expanded="${menuOpenFor === u.id}" onclick="openUserMenu(${u.id}, this)">${MENU_DOTS}</button>
    </div>`;
}

// Три крупные точки рисунком, а не символами «···»: текстовые точки были мелкими и серыми,
// и кнопку меню в строке почти не замечали.
const MENU_DOTS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
  + '<circle cx="5" cy="12" r="2.1"/><circle cx="12" cy="12" r="2.1"/><circle cx="19" cy="12" r="2.1"/></svg>';
// Для кого открыто меню: строки перерисовываются каждые 15 секунд (опрос присутствия), и
// подсветка кнопки открытого меню иначе пропадала бы при каждой перерисовке.
let menuOpenFor = null;

function markMenuButtons() {
  document.querySelectorAll('.user-menu-btn').forEach((b) => {
    const open = menuOpenFor !== null && b.getAttribute('onclick') === `openUserMenu(${menuOpenFor}, this)`;
    b.classList.toggle('open', open);
    b.setAttribute('aria-expanded', String(open));
  });
}

function closeUserMenu() {
  const m = document.getElementById('userMenu');
  if (m) m.remove();
  menuOpenFor = null;
  markMenuButtons();
}
document.addEventListener('click', (e) => {
  const m = document.getElementById('userMenu');
  if (m && !m.contains(e.target) && !e.target.closest('.user-menu-btn')) closeUserMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.getElementById('userMenu')) closeUserMenu(); });

// Всё, что можно сделать с человеком, — здесь. В строке этих действий больше
// нет: они занимали пять колонок и мешали читать сам список.
function openUserMenu(id, anchor) {
  const existed = document.getElementById('userMenu');
  closeUserMenu();
  if (existed && existed.dataset.forUser === String(id)) return; // повторный клик закрывает
  const u = usersCache.find(x => x.id === id);
  if (!u) return;

  const menu = document.createElement('div');
  menu.id = 'userMenu';
  menu.dataset.forUser = String(id);
  menu.innerHTML = `
    <button data-act="rename-name">Изменить имя<span class="menu-state">как видят коллеги</span></button>
    <button data-act="rename-login">Изменить логин<span class="menu-state">для входа</span></button>
    <button data-act="depts">Отделы<span class="menu-state">${escapeHtml((u.departments || []).map(d => d.name).join(', ') || 'нет')}</span></button>
    <div class="menu-sep"></div>
    <button data-act="broadcast">Рассылки<span class="menu-state">${u.can_broadcast ? 'включены' : 'выключены'}</span></button>
    <button data-act="admin">Админка<span class="menu-state">${u.can_admin ? 'включена' : 'выключена'}</span></button>
    <div class="menu-sep"></div>
    <button data-act="password">Сбросить пароль</button>
    <button data-act="delete" class="danger">Удалить</button>`;
  document.body.appendChild(menu);
  menuOpenFor = id;
  markMenuButtons();

  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8) + 'px';
  menu.style.top = (r.bottom + menu.offsetHeight + 8 < window.innerHeight
    ? r.bottom + 4
    : Math.max(8, r.top - menu.offsetHeight - 4)) + 'px';

  menu.querySelectorAll('button').forEach(b => {
    b.onclick = async () => {
      const act = b.dataset.act;
      if (act === 'depts') { pickUserDepartments(id, anchor); closeUserMenu(); return; }
      closeUserMenu();
      if (act === 'rename-name') return renameUserName(id);
      if (act === 'rename-login') return renameUserLogin(id);
      if (act === 'broadcast') return toggleUserCap(id, 'can_broadcast', !u.can_broadcast);
      if (act === 'admin') return toggleUserCap(id, 'can_admin', !u.can_admin);
      if (act === 'password') return resetPassword(id);
      if (act === 'delete') return deleteUser(id);
    };
  });
}

function userVersion(id) { return usersCache.find(u => u.id === id)?.version; }
function applyUserVersion(id, version) { const u = usersCache.find(x => x.id === id); if (u && version !== undefined) u.version = version; }

// Имя и логин меняются раздельно (решение пользователя 2026-10-08). Сотрудников переносили из старого
// мессенджера — там логином было ФИО, иногда с приписками («Казарина Светлана Васильевна - 421к»):
// логин удобнее сократить, а имя в списке оставить как есть — или наоборот. Сервер давно принимает поля по
// отдельности (PATCH /api/admin/users/:id: display_name, username) и сам не пускает занятый логин.
// Сотрудника, уже вошедшего в клиент, смена логина не выкидывает: вход хранит id, а не логин.
async function renameUserName(id) {
  const u = usersCache.find(x => x.id === id);
  if (!u) return;
  const entered = await uiPrompt('Имя — так сотрудника видят коллеги в списке и в переписке. Логин для входа не меняется.',
    u.display_name || u.username, { title: 'Изменить имя', ok: 'Сохранить', validate: (v) => (v.trim() ? '' : 'Введите имя') });
  const name = (entered || '').trim();
  if (!name || name === u.display_name) return;
  try {
    await api(`api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ display_name: name, version: userVersion(id) }) });
    uiToast('Имя изменено');
    refreshAll();
  } catch (e) { await showError(e); refreshAll(); }
}
async function renameUserLogin(id) {
  const u = usersCache.find(x => x.id === id);
  if (!u) return;
  const entered = await uiPrompt('Логин — то, что сотрудник вводит при входе в клиент. Если он уже вошёл, его не выкинет: '
    + 'новый логин понадобится при следующем входе. Имя в списке не меняется.',
    u.username, { title: 'Изменить логин', ok: 'Сохранить', validate: (v) => (v.trim() ? '' : 'Введите логин') });
  const login = (entered || '').trim();
  if (!login || login === u.username) return;
  try {
    await api(`api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ username: login, version: userVersion(id) }) });
    uiToast(`Логин изменён: ${login}`);
    refreshAll();
  } catch (e) { await showError(e); refreshAll(); }
}

async function toggleUserCap(id, cap, checked) {
  try {
    const r = await api(`api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ [cap]: checked, version: userVersion(id) }) });
    applyUserVersion(id, r.version);
    // Право видно в строке значком, поэтому список надо перерисовать: раньше
    // состояние держала галочка, и обновлять было нечего.
    const u = usersCache.find(x => x.id === id);
    if (u) u[cap] = checked;
    renderUsers();
  } catch (e) { await showError(e); refreshAll(); }
}

// Порядок отделов задаётся перетаскиванием строк. Раньше здесь были стрелки
// ↑↓: чтобы поднять отдел на пять позиций, приходилось нажать пять раз и пять
// раз дождаться перезагрузки списка с сервера.
//
// Мышь — не единственный способ: сама «ручка» это кнопка, и со стрелками на
// клавиатуре она двигает строку так же. Перетаскивание с клавиатуры не
// работает нигде, и молча оставить панель без клавиатуры было бы потерей, а не
// упрощением.
function renderDepts() {
  const body = document.getElementById('deptsBody');
  body.innerHTML = '';
  deptsCache.forEach((d, i) => {
    const tr = document.createElement('tr');
    tr.className = 'dept-row';
    tr.draggable = true;
    tr.dataset.index = String(i);
    tr.innerHTML = `<td>
        <button class="drag-handle" title="Перетащите, чтобы изменить порядок (или стрелки ↑↓ с клавиатуры)"
                aria-label="Переместить отдел ${escapeHtml(d.name)}">⠿</button>
      </td>
      <td>${escapeHtml(d.name)}</td>
      <td class="dept-actions">
        <button class="action ghost" onclick="renameDept(${d.id})">Переименовать</button>
        <button class="action danger" onclick="deleteDept(${d.id})">Удалить</button>
      </td>`;
    body.appendChild(tr);
  });
  wireDeptDrag(body);
  renderNewUserDepartments(); // кнопка выбора отделов у формы "новый пользователь" — см. ниже
}

function wireDeptDrag(body) {
  let fromIndex = null;

  const clearMarks = () => body.querySelectorAll('.dept-row')
    .forEach(r => r.classList.remove('drop-before', 'drop-after', 'dragging'));

  body.querySelectorAll('.dept-row').forEach(row => {
    row.addEventListener('dragstart', (e) => {
      fromIndex = Number(row.dataset.index);
      row.classList.add('dragging');
      // Firefox не начинает перетаскивание без данных в буфере; значение
      // неважно, важен сам факт, что они заданы.
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(fromIndex)); } catch { /* не все браузеры дают писать сюда */ }
    });

    row.addEventListener('dragover', (e) => {
      if (fromIndex === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // Куда встанет строка — выше или ниже той, над которой курсор. Считаем по
      // середине строки, иначе на границе указатель дрожит между вариантами.
      const r = row.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      row.classList.toggle('drop-after', after);
      row.classList.toggle('drop-before', !after);
    });

    row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));

    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (fromIndex === null) return;
      const over = Number(row.dataset.index);
      const r = row.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      let to = after ? over + 1 : over;
      // Удаление исходной строки сдвигает всё, что было ниже, на одну позицию.
      if (fromIndex < to) to -= 1;
      clearMarks();
      const moved = fromIndex;
      fromIndex = null;
      if (to !== moved) applyDeptOrder(moved, to);
    });

    row.addEventListener('dragend', () => { fromIndex = null; clearMarks(); });

    // Клавиатура: та же ручка, стрелки вверх/вниз.
    row.querySelector('.drag-handle').addEventListener('keydown', (e) => {
      const i = Number(row.dataset.index);
      if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); applyDeptOrder(i, i - 1, true); }
      if (e.key === 'ArrowDown' && i < deptsCache.length - 1) { e.preventDefault(); applyDeptOrder(i, i + 1, true); }
    });
  });
}

/**
 * Переставить отдел и сохранить порядок.
 *
 * Список перерисовывается СРАЗУ, не дожидаясь сервера: при перетаскивании
 * строка обязана оказаться там, куда её отпустили, иначе движение выглядит
 * незасчитанным. Если сервер откажет — возвращаем прежний порядок и говорим об
 * этом, а не оставляем расхождение молча.
 */
async function applyDeptOrder(from, to, keepFocus) {
  const previous = deptsCache.slice();
  const [moved] = deptsCache.splice(from, 1);
  deptsCache.splice(to, 0, moved);
  renderDepts();
  renderUsers();   // блоки пользователей идут в том же порядке
  if (keepFocus) {
    const row = document.querySelector(`.dept-row[data-index="${to}"] .drag-handle`);
    if (row) row.focus();
  }

  try {
    await api('api/admin/departments/reorder', {
      method: 'POST',
      body: JSON.stringify({ order: deptsCache.map(d => d.id) }),
    });
  } catch (e) {
    deptsCache = previous;
    renderDepts();
    renderUsers();
    showError('Не удалось сохранить порядок отделов: ' + e.message);
  }
}
// Текущее имя берём из кэша по id, а не подставляем строкой в сам onclick: подстановка ломалась
// на любой кавычке в названии отдела (и открывала бы вставку разметки, если бы имя туда попало).
async function renameDept(id) {
  const currentName = deptsCache.find(d => d.id === id)?.name || '';
  const name = await uiPrompt('Новое название отдела:', currentName, {
    title: 'Переименовать отдел', ok: 'Переименовать',
    validate: (v) => (v.trim() ? '' : 'Введите название'),
  });
  if (!name || !name.trim() || name.trim() === currentName) return;
  try { await api(`api/admin/departments/${id}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) }); refreshAll(); } catch (e) { showError(e); }
}
async function loadRegistration() {
  try {
    const { open } = await api('api/admin/registration');
    document.getElementById('regOpen').checked = open;
  } catch { /* не критично: остальная панель работает и без этого переключателя */ }
}
async function saveRegistration(open) {
  const msg = document.getElementById('regMsg');
  try {
    await api('api/admin/registration', { method: 'PATCH', body: JSON.stringify({ open }) });
    msg.textContent = open ? 'Регистрация разрешена' : 'Регистрация выключена';
    setTimeout(() => { msg.textContent = ''; }, 2500);
  } catch (e) { msg.textContent = 'Ошибка: ' + e.message; loadRegistration(); }
}

async function refreshAll() {
  usersCache = await api('api/admin/users');
  deptsCache = await api('api/departments');
  renderUsers();
  renderDepts();
  const opts = usersCache.map(u => `<option value="${u.id}">${escapeHtml(u.display_name)}</option>`).join('');
  // Список перечитывается раз в 30 секунд: выбранных сотрудников сохраняем (раньше выбор
  // сбрасывался на первого в списке), а событие change обновляет видимую подпись списка —
  // без него «Выпадающий список» показывал пустые поля.
  ['histUser1', 'histUser2'].forEach((elId, i) => {
    const sel = document.getElementById(elId);
    const keep = sel.value;
    sel.innerHTML = opts;
    if (keep && usersCache.some(u => String(u.id) === keep)) sel.value = keep;
    else if (i === 1 && sel.options.length > 1) sel.selectedIndex = 1; // второй — не тот же человек
    sel.dispatchEvent(new Event('change'));
  });
  loadStats();
  loadRegistration();
}

async function createUser() {
  const username = document.getElementById('newUsername').value.trim();
  const password = document.getElementById('newPassword').value;
  const department_ids = [...newUserDepartments];
  const can_broadcast = document.getElementById('newUserBroadcast').checked;
  const can_admin = document.getElementById('newUserAdmin').checked;
  if (!username || !password) return uiAlert('Укажите логин и пароль');
  try {
    await api('api/admin/users', { method: 'POST', body: JSON.stringify({ username, password, department_ids, can_broadcast, can_admin }) });
    document.getElementById('newUsername').value = '';
    document.getElementById('newPassword').value = '';
    newUserDepartments = [];
    renderNewUserDepartments();
    document.getElementById('newUserBroadcast').checked = false;
    document.getElementById('newUserAdmin').checked = false;
    refreshAll();
  } catch (e) { showError(e); }
}
// ---------- Выбор отделов ----------
// Один всплывающий список на всю страницу, а не свой у каждой строки: строк может быть двести.
let newUserDepartments = []; // отделы, выбранные в форме "новый пользователь", до её отправки

function closeDeptPicker() {
  const el = document.getElementById('deptPicker');
  if (el) el.remove();
}
document.addEventListener('mousedown', (e) => {
  const picker = document.getElementById('deptPicker');
  if (picker && !picker.contains(e.target) && !e.target.classList.contains('dept-btn')) closeDeptPicker();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDeptPicker(); });

function openDeptPicker(anchor, selectedIds, onToggle) {
  closeDeptPicker();
  const picker = document.createElement('div');
  picker.id = 'deptPicker';
  if (!deptsCache.length) {
    picker.innerHTML = '<div class="empty">Отделов пока нет — создайте их выше</div>';
  } else {
    picker.innerHTML = deptsCache.map(d =>
      `<label><input type="checkbox" value="${d.id}" ${selectedIds.includes(d.id) ? 'checked' : ''}>${escapeHtml(d.name)}</label>`
    ).join('');
  }
  document.body.appendChild(picker);
  const rect = anchor.getBoundingClientRect();
  // Ниже кнопки, а если там не помещается (нижние строки длинной таблицы) — выше неё.
  const height = picker.offsetHeight;
  picker.style.left = Math.min(rect.left, window.innerWidth - picker.offsetWidth - 8) + 'px';
  picker.style.top = (rect.bottom + height + 8 < window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - height - 4)) + 'px';
  picker.querySelectorAll('input[type=checkbox]').forEach(cb => {
    cb.onchange = () => {
      const ids = [...picker.querySelectorAll('input[type=checkbox]')].filter(x => x.checked).map(x => Number(x.value));
      onToggle(ids);
    };
  });
}

function pickUserDepartments(id, anchor) {
  const user = usersCache.find(u => u.id === id);
  if (!user) return;
  openDeptPicker(anchor, (user.departments || []).map(d => d.id), async (ids) => {
    try {
      const r = await api(`api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ department_ids: ids, version: userVersion(id) }) });
      applyUserVersion(id, r.version);
      // Обновляем кэш и кнопку на месте: перерисовка всей таблицы закрыла бы список галочек,
      // а отделов обычно отмечают сразу несколько.
      user.departments = ids.map(i => deptsCache.find(d => d.id === i)).filter(Boolean).map(d => ({ id: d.id, name: d.name }));
      const names = user.departments.map(d => d.name).join(', ');
      // Список открыт из меню «три точки» — его кнопку не переписываем (раньше на ней
      // вместо точек появлялись названия отделов), а перерисовываем строки: человек
      // переезжает в блок своего отдела. Сам список галочек при этом остаётся открытым.
      if (anchor.classList.contains('dept-btn')) {
        anchor.textContent = names || 'Без отдела';
        anchor.title = names || 'Без отдела';
        anchor.classList.toggle('empty', !names);
      } else renderUsers();
    } catch (e) { await showError(e); refreshAll(); }
  });
}

function renderNewUserDepartments() {
  const btn = document.getElementById('newDept');
  if (!btn) return;
  newUserDepartments = newUserDepartments.filter(id => deptsCache.some(d => d.id === id)); // отдел могли удалить
  const names = newUserDepartments.map(id => deptsCache.find(d => d.id === id)?.name).filter(Boolean).join(', ');
  btn.textContent = names || 'Без отдела';
  btn.title = names || 'Без отдела';
  btn.classList.toggle('empty', !names);
}

function pickNewUserDepartments(anchor) {
  openDeptPicker(anchor, newUserDepartments, (ids) => {
    newUserDepartments = ids;
    renderNewUserDepartments();
  });
}
async function resetPassword(id) {
  const u = usersCache.find(x => x.id === id);
  // Поле — для пароля (точками): браузерный prompt() показывал набранное открытым текстом.
  // Короткий пароль окно не пропускает и пишет почему, не закрываясь.
  const val = await uiPrompt(`Новый пароль для ${u ? u.username : 'пользователя'} (минимум 4 символа):`, '', {
    title: 'Сбросить пароль', ok: 'Сменить пароль', password: true,
    validate: (v) => (!v ? 'Введите новый пароль' : v.length < 4 ? 'Пароль короче четырёх символов сервер не примет' : ''),
  });
  if (!val) return;
  if (val.length < 4) return;
  try { await api(`api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ password: val, version: userVersion(id) }) }); uiToast('Пароль обновлён'); refreshAll(); } catch (e) { await showError(e); refreshAll(); }
}
async function deleteUser(id) {
  const u = usersCache.find(x => x.id === id);
  const who = u ? ` «${u.display_name || u.username}»` : '';
  if (!(await uiConfirm(`Удалить пользователя${who} без возможности восстановления?`, { title: 'Удалить пользователя', ok: 'Удалить', danger: true }))) return;
  try { await api(`api/admin/users/${id}`, { method: 'DELETE' }); refreshAll(); } catch (e) { showError(e); }
}
async function createDept() {
  const name = document.getElementById('newDeptName').value.trim();
  if (!name) return;
  try { await api('api/admin/departments', { method: 'POST', body: JSON.stringify({ name }) }); document.getElementById('newDeptName').value = ''; refreshAll(); } catch (e) { showError(e); }
}
async function deleteDept(id) {
  const d = deptsCache.find(x => x.id === id);
  const what = d ? ` «${d.name}»` : '';
  if (!(await uiConfirm(`Удалить отдел${what}? Сотрудники останутся без отдела.`, { title: 'Удалить отдел', ok: 'Удалить', danger: true }))) return;
  try { await api(`api/admin/departments/${id}`, { method: 'DELETE' }); refreshAll(); } catch (e) { showError(e); }
}

document.getElementById('histType').onchange = (e) => {
  const isDm = e.target.value === 'dm';
  document.getElementById('histDm').hidden = !isDm;
  document.getElementById('histGroup').hidden = e.target.value !== 'group';
};

// Список групп для «Переписок»: все группы организации — администратор смотрит любую. Старая
// «Общая комната» видна в списке, только если в ней остались сообщения.
async function loadAdminGroups() {
  try {
    const r = await api('api/admin/groups');
    const sel = document.getElementById('histGroupId');
    const keep = sel.value;
    sel.innerHTML = r.groups.length
      ? r.groups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)} · ${g.member_count} чел., сообщений: ${g.messages}</option>`).join('')
      : '<option value="">Групп пока нет</option>';
    if (keep && r.groups.some((g) => String(g.id) === keep)) sel.value = keep;
    const general = document.querySelector('#histType option[value="room"]');
    general.hidden = !r.generalMessages;
    general.textContent = `Общая комната (старая) · сообщений: ${r.generalMessages}`;
    sel.dispatchEvent(new Event('change')); // подпись видимого списка — по выбранному пункту
  } catch { /* список не загрузился — останется прежний */ }
}

// Экранируем И кавычки тоже: без них значение, попавшее в атрибут (например value="..." в списке
// сотрудников), закрывало атрибут своей кавычкой и дальше писало уже разметку — то есть обычного
// экранирования "<" и ">" для атрибутов недостаточно. String() — потому что сюда попадают и
// значения из логов, где на месте строки может оказаться число или null, а у них нет .replace.
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderHistoryBox(items) {
  document.getElementById('histMessages').innerHTML = items.map(m => {
    const time = new Date(m.created_at).toLocaleString('ru-RU');
    const files = (m.files || []).map(f => ` 📎 ${escapeHtml(f.name)}${f.exists === false ? ' (удалён с диска)' : ''}`).join('');
    // from_user — это отображаемое имя, которое сотрудник задаёт себе сам в клиенте. Без
    // экранирования имя вида "<img src=x onerror=...>" выполнялось бы прямо здесь, в открытой
    // сессии администратора, — то есть любой сотрудник мог получить доступ к панели, просто
    // переименовавшись и дождавшись, когда админ откроет переписку.
    // place — где написано (только в ленте всех сообщений): «лично → Иванов», «группа «…»».
    const place = m.place ? `<span class="p">${escapeHtml(m.place)}</span>` : '';
    // Удалённое отправителем (deleted_at): участникам его больше не видно, администратору — с пометкой
    // «удалено» и временем удаления (решение пользователя 2026-10-22).
    const deleted = m.deleted_at ? `<span class="del" title="Удалено отправителем ${escapeHtml(new Date(m.deleted_at).toLocaleString('ru-RU'))}">удалено</span>` : '';
    return `<div class="m${m.deleted_at ? ' deleted' : ''}">${place}<b>${escapeHtml(m.from_user)}:</b> ${escapeHtml(m.text)}${files}${deleted}<span class="t">${time}</span></div>`;
  }).join('') || 'Сообщений пока нет';
}

async function loadHistory() {
  const type = document.getElementById('histType').value;
  const box = document.getElementById('histMessages');
  box.innerHTML = 'Загрузка...';
  document.getElementById('histMoreRow').style.display = 'none';
  try {
    let path;
    if (type === 'room') {
      path = 'api/admin/history/room/general';
    } else if (type === 'group') {
      const gid = document.getElementById('histGroupId').value;
      if (!gid) { box.innerHTML = 'Выберите группу'; return; }
      path = `api/admin/history/room/${encodeURIComponent('group:' + gid)}`;
    } else {
      const u1 = document.getElementById('histUser1').value, u2 = document.getElementById('histUser2').value;
      if (!u1 || !u2 || u1 === u2) { box.innerHTML = 'Выберите двух разных сотрудников'; return; }
      path = `api/admin/history/dm/${u1}/${u2}`;
    }
    const items = await api(path);
    lastHistory = { type, path, items, oldestId: items.length ? items[0].id : null, hasMore: items.length === 200 };
    renderHistoryBox(items);
    document.getElementById('histMoreRow').style.display = lastHistory.hasMore ? 'flex' : 'none';
  } catch (e) { box.innerHTML = 'Ошибка: ' + e.message; }
}

// Скрытая кнопка «⋯» в «Переписках»: все последние сообщения всех сотрудников одной лентой — личные,
// группы и общая комната. Дальше листается той же кнопкой «Показать более ранние» и выгружается тем
// же «Экспорт в .txt». Сервер пишет каждое открытие ленты в журнал.
async function loadAllHistory() {
  const box = document.getElementById('histMessages');
  box.innerHTML = 'Загрузка...';
  document.getElementById('histMoreRow').style.display = 'none';
  try {
    const path = 'api/admin/history/all';
    const items = await api(path);
    lastHistory = { type: 'all', path, items, oldestId: items.length ? items[0].id : null, hasMore: items.length === 200 };
    renderHistoryBox(items);
    box.scrollTop = box.scrollHeight; // новые — внизу
    document.getElementById('histMoreRow').style.display = lastHistory.hasMore ? 'flex' : 'none';
  } catch (e) { box.innerHTML = 'Ошибка: ' + escapeHtml(e.message); }
}

async function loadMoreHistory() {
  if (!lastHistory.hasMore || !lastHistory.path) return;
  const btn = document.getElementById('histMoreBtn');
  const box = document.getElementById('histMessages');
  btn.disabled = true;
  btn.textContent = 'Загрузка...';
  try {
    const items = await api(`${lastHistory.path}?before=${lastHistory.oldestId}`);
    lastHistory.hasMore = items.length === 200;
    if (items.length) {
      lastHistory.oldestId = items[0].id;
      lastHistory.items = [...items, ...lastHistory.items];
      const prevHeight = box.scrollHeight, prevTop = box.scrollTop;
      renderHistoryBox(lastHistory.items);
      box.scrollTop = box.scrollHeight - prevHeight + prevTop; // не сбрасываем позицию просмотра вставкой сверху
    }
    document.getElementById('histMoreRow').style.display = lastHistory.hasMore ? 'flex' : 'none';
  } catch (e) { showError(e); } finally {
    btn.disabled = false;
    btn.textContent = 'Показать более ранние';
  }
}

function exportHistory() {
  if (!lastHistory.items.length) { uiAlert('Сначала откройте переписку'); return; }
  const lines = lastHistory.items.map(m => `[${new Date(m.created_at).toLocaleString('ru-RU')}] ${m.place ? `(${m.place}) ` : ''}${m.from_user}: ${m.text}${m.deleted_at ? ` [удалено ${new Date(m.deleted_at).toLocaleString('ru-RU')}]` : ''}`);
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `history-${lastHistory.type}-${Date.now()}.txt`;
  a.click();
}

function fmtSize(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' КБ';
  return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
}

async function loadUploadSettings() {
  try {
    const s = await api('api/admin/upload-settings');
    document.getElementById('uploadExtMode').value = s.mode;
    document.getElementById('uploadExtList').value = s.extensions.join(', ');
    document.getElementById('uploadMaxMb').value = s.maxMb;
    document.getElementById('uploadMaxMb').max = s.hardCeilingMb;
  } catch (e) { document.getElementById('uploadSettingsMsg').textContent = 'Ошибка: ' + e.message; }
}
async function saveUploadSettings() {
  const msg = document.getElementById('uploadSettingsMsg');
  msg.textContent = 'Сохранение...';
  try {
    await api('api/admin/upload-settings', { method: 'PATCH', body: JSON.stringify({
      mode: document.getElementById('uploadExtMode').value,
      extensions: document.getElementById('uploadExtList').value,
      maxMb: document.getElementById('uploadMaxMb').value,
    }) });
    msg.textContent = 'Сохранено';
    setTimeout(() => { if (msg.textContent === 'Сохранено') msg.textContent = ''; }, 2500);
    loadUploadSettings();
  } catch (e) { msg.textContent = 'Ошибка: ' + e.message; }
}

async function loadFiles() {
  const body = document.getElementById('filesBody');
  body.innerHTML = '<tr><td colspan="6">Загрузка...</td></tr>';
  try {
    const files = await api('api/admin/files');
    const totalSize = files.reduce((s, f) => s + f.size, 0);
    const orphaned = files.filter(f => f.orphaned).length;
    document.getElementById('filesSummary').textContent =
      `Всего: ${files.length} · Занято места: ${fmtSize(totalSize)}` + (orphaned ? ` · Без ссылок в переписке: ${orphaned}` : '');
    body.innerHTML = files.map(f => `<tr>
        <td>${escapeHtml(f.originalName)}${f.orphaned ? ' <span style="color:var(--warn)">(без сообщения)</span>' : ''}</td>
        <td>${f.context ? escapeHtml(f.context) : '—'}</td>
        <td>${f.from ? escapeHtml(f.from) : '—'}</td>
        <td>${new Date(f.created_at).toLocaleString('ru-RU')}</td>
        <td>${fmtSize(f.size)}</td>
        <td><button class="action danger" data-disk="${escapeHtml(f.diskName)}" onclick="deleteFile(this.dataset.disk)">Удалить</button></td>
      </tr>`).join('') || '<tr><td colspan="6" style="color:var(--muted)">Файлов пока нет</td></tr>';
  } catch (e) { body.innerHTML = `<tr><td colspan="6">Ошибка: ${escapeHtml(e.message)}</td></tr>`; }
}
async function deleteFile(diskName) {
  if (!(await uiConfirm('Удалить файл с сервера без возможности восстановления?', { title: 'Удалить файл', ok: 'Удалить', danger: true }))) return;
  try { await api(`api/admin/files/${encodeURIComponent(diskName)}`, { method: 'DELETE' }); loadFiles(); } catch (e) { showError(e); }
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const LEVEL_COLOR = { INFO: 'var(--muted)', WARN: 'var(--warn)', ERROR: 'var(--danger)' };
// ---------- Сертификат сервера ----------
// Раздел нужен не для красоты: сертификат домена выдаётся на два года, корневой — на десять.
// Оба когда-нибудь придётся заменить, и делать это правкой переменных окружения на сервере
// неудобно ровно в тот момент, когда это срочно.
const TLS_SOURCE_LABEL = {
  store: 'загружен через эту панель',
  'env-pfx': 'задан переменной TLS_PFX при запуске сервера',
  'env-pem': 'задан переменными TLS_CERT/TLS_KEY при запуске сервера',
};
// То же самое, но так, чтобы вставало в предложение «сертификат задан ещё и ...».
const TLS_SOURCE_SHORT = {
  store: 'в хранилище панели',
  'env-pfx': 'переменной окружения TLS_PFX',
  'env-pem': 'переменными окружения TLS_CERT/TLS_KEY',
};

function tlsCertRows(cert) {
  if (!cert) return '';
  if (cert.error) return `<div style="color:var(--danger)">Файл не читается: ${escapeHtml(cert.error)}</div>`;
  // Срок показываем цветом, а не только числом: "осталось 20 дней" в общем списке цифр
  // проскакивают мимо глаз, а красная строка — нет.
  const days = cert.daysLeft;
  const dayColor = days === null ? 'var(--muted)' : days <= 0 ? 'var(--danger)' : days <= 30 ? 'var(--warn)' : 'var(--muted)';
  const dayText = days === null ? '' : days <= 0 ? ' — срок истёк' : ` — осталось ${days} дн.`;
  const row = (k, v, color) => `<tr><td style="color:var(--muted); width:190px;">${k}</td><td${color ? ` style="color:${color}"` : ''}>${v}</td></tr>`;
  return `<table style="margin-top:10px;">
    ${row('Кому выдан', escapeHtml(cert.subject || '—'))}
    ${row('Имена (SAN)', escapeHtml(cert.san || '—'))}
    ${row('Кем выдан', escapeHtml(cert.issuer || '—'))}
    ${row('Действует до', escapeHtml(cert.validTo || '—') + dayText, dayColor)}
    ${row('Сертификатов в цепочке', String(cert.certificates))}
    ${row('Отпечаток', `<code style="font-size:11px;">${escapeHtml(cert.fingerprint || '—')}</code>`)}
  </table>`;
}

function tlsWarnBox(text) {
  return `<div class="warn-box">${text}</div>`;
}

// Значки строки состояния — рисунком (цвет берут от строки), а не эмодзи 🔒 и ⚠: те
// система рисует своими цветами, и в палитру панели они не попадали.
const TLS_ICON_ON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const TLS_ICON_OFF = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

async function loadTls() {
  const box = document.getElementById('tlsState');
  box.innerHTML = 'Загрузка…';
  try {
    const s = await api('api/admin/tls');
    document.getElementById('tlsInsecureWarn').style.display = s.requestSecure ? 'none' : '';

    let html = s.enabled
      ? `<div class="tls-status on">${TLS_ICON_ON}Шифрование включено — соединения идут по https</div>`
      : `<div class="tls-status off">${TLS_ICON_OFF}Шифрования нет — всё идёт открытым текстом</div>`;
    if (s.source) html += `<div style="color:var(--muted); font-size:12px; margin-top:4px;">Сертификат ${escapeHtml(TLS_SOURCE_LABEL[s.source] || s.source)}</div>`;

    html += tlsCertRows(s.certificate);

    // Двойная настройка: файл в хранилище и переменная окружения одновременно. Пока файл есть,
    // действует он, а переменная стоит в тени — и обнаруживается ровно тогда, когда файл удаляют
    // и с удивлением видят, что сервер всё так же на https. Показываем это заранее.
    if (s.envAlsoSet) {
      html += tlsWarnBox('Сертификат задан <b>дважды</b>: файлом в хранилище (действует он) и '
        + escapeHtml(TLS_SOURCE_SHORT[s.envAlsoSet] || s.envAlsoSet)
        + ' в скрипте запуска. Пока обе настройки на месте, кнопка «Удалить из хранилища» шифрование не выключит — '
        + 'сервер просто возьмёт сертификат из переменной. Уберите переменную из скрипта запуска (или из настроек службы), '
        + 'чтобы сертификатом управляла только эта панель.');
    }

    // Файл в хранилище есть, а действует не он — так бывает ровно в одном случае: сертификат
    // загрузили на сервер, работавший по http. Молчать об этом нельзя, иначе администратор
    // уверен, что всё включилось.
    if (s.restartRequired) {
      html += tlsWarnBox('Сертификат загружен, но ещё не действует: включить шифрование на работающем http-сервере нельзя. <b>Перезапустите сервер.</b>')
           + `<div style="margin-top:10px; color:var(--muted); font-size:12px;">Что лежит в хранилище и заработает после перезапуска:</div>`
           + tlsCertRows(s.stored);
    }
    if (s.certificate && s.certificate.chainComplete === false) {
      html += tlsWarnBox('Сервер отдаёт не всю цепочку — в ней нет промежуточных удостоверяющих центров. Браузеры это иногда прощают, а автообновление клиента — нет: обновления будут молча не идти. Экспортируйте сертификат заново, вместе со всеми сертификатами пути.');
    }
    if (s.rootMatchesClient === false) {
      html += tlsWarnBox('Сервер подписан <b>не тем</b> корневым центром, который вшит в сборку клиента. Клиенты перестанут доверять серверу. Замените <code>desktop-client/rosstat-root-ca.crt</code> новым корневым сертификатом и пересоберите установщики.');
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = `<span style="color:var(--danger)">Ошибка: ${escapeHtml(e.message)}</span>`;
  }
}

async function uploadTls() {
  const input = document.getElementById('tlsFile');
  const result = document.getElementById('tlsUploadResult');
  const file = input.files && input.files[0];
  if (!file) { result.innerHTML = '<span style="color:var(--warn)">Выберите файл</span>'; return; }
  if (file.size > 200 * 1024) { result.innerHTML = '<span style="color:var(--danger)">Это слишком большой файл для сертификата — похоже, выбран не тот</span>'; return; }
  if (!(await uiConfirm(`Заменить действующий сертификат на «${file.name}»?`, { title: 'Заменить сертификат', ok: 'Заменить' }))) return;

  result.textContent = 'Проверяем файл…';
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const data = await api('api/admin/tls', {
      method: 'POST',
      body: JSON.stringify({ pfx: btoa(bin), password: document.getElementById('tlsPassword').value }),
    });
    document.getElementById('tlsPassword').value = ''; // пароль от закрытого ключа не оставляем в поле
    input.value = '';
    result.innerHTML = data.applied
      ? '<span style="color:var(--online)">Сертификат заменён и уже действует. Перезапуск не нужен: новые соединения идут с новым сертификатом.</span>'
      : '<span style="color:var(--warn)">Файл принят и сохранён, но чтобы шифрование включилось, сервер нужно перезапустить.</span>';
    loadTls();
  } catch (e) {
    result.innerHTML = `<span style="color:var(--danger)">${escapeHtml(e.message)}</span>`;
  }
}

async function removeTls() {
  if (!(await uiConfirm('Удалить сертификат из хранилища сервера?', { title: 'Удалить сертификат', ok: 'Удалить', danger: true }))) return;
  try {
    const r = await api('api/admin/tls', { method: 'DELETE' });
    // Сказать "удалено" мало: если сертификат задан ещё и переменной окружения, после перезапуска
    // сервер поднимется по https с тем же сертификатом — и выглядит это так, будто удаление не
    // сработало. Сервер сразу считает, что реально будет дальше, а мы это показываем.
    // Окном, а не исчезающим уведомлением: это надо дочитать. Раздел под окном уже обновляется.
    if (r.nextSource) {
      uiAlert('Файл из хранилища удалён, но шифрование НЕ отключится: сертификат задан ещё и '
        + (TLS_SOURCE_SHORT[r.nextSource] || r.nextSource)
        + '. После перезапуска сервер возьмёт его оттуда — ' + (r.nextWhere || '')
        + '.\n\nЧтобы сервер работал без шифрования, уберите эту переменную из скрипта запуска (службы) и перезапустите его.',
        { title: 'Шифрование не отключится' });
    } else {
      uiAlert('После перезапуска сервер будет работать без шифрования — трафик пойдёт открытым текстом.', { title: 'Сертификат удалён' });
    }
    loadTls();
  } catch (e) { showError(e); }
}

async function loadLogs() {
  const day = document.getElementById('logsDay').value || todayStr();
  document.getElementById('logsDay').value = day;
  const type = document.getElementById('logsType').value;
  const level = document.getElementById('logsLevel').value;
  const body = document.getElementById('logsBody');
  body.innerHTML = '<tr><td colspan="5">Загрузка...</td></tr>';
  try {
    const { entries, truncated, total } = await api(`api/admin/logs?day=${day}&type=${type}&level=${level}`);
    document.getElementById('logsSummary').textContent = `Записей: ${total}` + (truncated ? ' (показаны последние ' + entries.length + ')' : '');
    body.innerHTML = entries.map(e => {
      const time = new Date(e.ts).toLocaleTimeString('ru-RU');
      const color = LEVEL_COLOR[e.level] || 'var(--muted)';
      // meta уже структура, а не строка — просто аккуратно раскладываем в "ключ: значение" построчно
      const details = Object.entries(e.meta || {}).map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(String(v))}`).join(' · ');
      return `<tr>
          <td style="color:var(--muted); font-variant-numeric:tabular-nums;">${time}</td>
          <td style="color:${color}; font-weight:700;">${e.level}</td>
          <td style="color:var(--muted);">${e.source === 'client' ? 'клиент' : 'сервер'}</td>
          <td>${escapeHtml(e.event)}</td>
          <td style="color:var(--muted); font-size:12px;">${details}</td>
        </tr>`;
    }).join('') || '<tr><td colspan="5" style="color:var(--muted)">За этот день записей нет</td></tr>';
  } catch (e) { body.innerHTML = `<tr><td colspan="5">Ошибка: ${escapeHtml(e.message)}</td></tr>`; }
}

// ---------- Клиенты и обновления ----------
let publishedCache = {};

async function loadPublishedVersions() {
  const box = document.getElementById('publishedVersions');
  try {
    publishedCache = await api('api/admin/update-published');
    const cell = (track, label) => {
      const p = publishedCache[track];
      return `<div><div style="color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.4px;">${label}</div>`
        + (p ? `<div style="font-size:18px; font-weight:700;">${escapeHtml(p.version)}</div>`
             + `<div style="color:var(--muted); font-size:11px;">${escapeHtml(p.file || '')}</div>`
             : `<div style="font-size:14px; color:var(--warn)">не выложено</div>`)
        + `</div>`;
    };
    box.innerHTML = cell('win7', 'Windows 7 / 8.1') + cell('win10', 'Windows 10+') + cell('linux', 'Astra Linux');
  } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${escapeHtml(e.message)}</span>`; }
  await loadReleases();
}

// ---------- Версии клиента: список, скачивание, откат, удаление, выкладка (lib/releases.js) ----------
const TRACK_LABEL = { win7: 'Windows 7 / 8.1', win10: 'Windows 10+', linux: 'Astra Linux' };

// Версий со временем набирается много, а смотрят обычно на текущую. Поэтому у каждой сборки видна
// строка текущей версии, а остальные свёрнуты под кнопкой «Показать прежние версии». Если текущей у
// сборки нет (ничего не выложено как текущее) — её версии видны все.
let releasesExpanded = false;
let lastReleasesData = null;
function toggleOldReleases() {
  releasesExpanded = !releasesExpanded;
  if (lastReleasesData) renderReleases(lastReleasesData);
}

function renderReleases(data) {
  lastReleasesData = data;
  const rows = [];
  let hiddenCount = 0;
  for (const track of ['win10', 'win7', 'linux']) {
    const versions = (data[track] && data[track].versions) || [];
    const hasCurrent = versions.some((x) => x.current);
    for (const v of versions) {
      const old = hasCurrent && !v.current;
      if (old) hiddenCount += 1;
      const badge = v.current
        ? ' <span style="color:var(--online, #2e7d32); font-weight:600;">текущая</span>'
        : '';
      const noMap = v.hasBlockmap || track === 'linux' ? '' : ' <span style="color:var(--warn)" title="Нет файла .blockmap: с этой версии клиенты скачают следующую целиком">без карты блоков</span>';
      rows.push(`<tr${old ? ` class="release-old${releasesExpanded ? '' : ' collapsed'}"` : ''}>
        <td style="color:var(--muted)">${TRACK_LABEL[track]}</td>
        <td><b>${escapeHtml(v.version)}</b>${badge}${noMap}</td>
        <td>${fmtSize(v.size)}</td>
        <td style="color:var(--muted)">${new Date(v.modified).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</td>
        <td class="row-flex">
          <button class="action ghost" data-track="${track}" data-file="${escapeHtml(v.file)}" onclick="downloadRelease(this.dataset.track, this.dataset.file)">Скачать</button>
          ${v.current ? '' : `<button class="action ghost" data-track="${track}" data-version="${escapeHtml(v.version)}" onclick="makeReleaseCurrent(this.dataset.track, this.dataset.version)"${v.canMakeCurrent ? '' : ' disabled title="У этой версии нет своего latest.yml — вернуться к ней нельзя"'}>Сделать текущей</button>
          <button class="action danger" data-track="${track}" data-version="${escapeHtml(v.version)}" onclick="deleteRelease(this.dataset.track, this.dataset.version)">Удалить</button>`}
        </td>
      </tr>`);
    }
  }
  if (hiddenCount) {
    rows.push(`<tr class="release-toggle"><td colspan="5">
      <button class="action ghost" onclick="toggleOldReleases()">${releasesExpanded ? 'Свернуть прежние версии' : `Показать прежние версии (${hiddenCount})`}</button>
    </td></tr>`);
  }
  document.getElementById('releasesBody').innerHTML = rows.join('')
    || '<tr><td colspan="5" style="color:var(--muted)">Версий на сервере пока нет</td></tr>';
  renderReadyRelease(data);
}

// Версия, собранная на самом сервере скриптом deploy\build-iskra-client.cmd: файлы уже лежат на
// месте, остаётся подтвердить выкладку паролем. Показываем самую новую; сборки — какие есть.
function renderReadyRelease(data) {
  const box = document.getElementById('releaseReady');
  if (!box) return;
  const byVersion = new Map();
  for (const track of ['win10', 'win7', 'linux']) {
    for (const r of (data[track] && data[track].ready) || []) {
      if (!byVersion.has(r.version)) byVersion.set(r.version, []);
      byVersion.get(r.version).push({ track, ...r });
    }
  }
  const versions = [...byVersion.keys()].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!versions.length) { box.innerHTML = ''; return; }
  const version = versions[0];
  const builds = byVersion.get(version);
  const built = new Date(builds[0].built).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  const missing = ['win10', 'win7'].filter((t) => !builds.some((b) => b.track === t));
  box.innerHTML = `
    <div class="ready-release">
      <div><b>Собрана на сервере версия ${escapeHtml(version)}</b> <span style="color:var(--muted)">· ${built}</span></div>
      <div style="font-size:12.5px; margin:4px 0 10px;">${builds.map((b) => `${TRACK_LABEL[b.track]} ✓ ${fmtSize(b.size)}`).join(' &nbsp;·&nbsp; ')}
        ${missing.length ? `<span style="color:var(--warn)"> · нет сборки ${missing.map((t) => TRACK_LABEL[t]).join(', ')}</span>` : ''}</div>
      <div class="row-flex" style="align-items:center;">
        <input type="password" id="readyPassword" placeholder="Ваш пароль" autocomplete="current-password" style="max-width:220px;">
        <button class="action" data-version="${escapeHtml(version)}" onclick="publishReadyRelease(this)">Выложить ${escapeHtml(version)}</button>
        <span id="readyProgress" style="color:var(--muted); font-size:12px;"></span>
      </div>
    </div>`;
}

async function publishReadyRelease(btn) {
  const version = btn.dataset.version;
  const pw = document.getElementById('readyPassword');
  const progress = document.getElementById('readyProgress');
  if (!pw.value) { pw.focus(); uiAlert('Введите свой пароль — выкладка подтверждается им'); return; }
  if (!(await uiConfirm(`Выложить версию ${version}? Клиенты начнут обновляться сами: при следующем запуске и по «Проверить сейчас».`, { title: 'Выложить обновление', ok: 'Выложить' }))) return;
  btn.disabled = true;
  progress.textContent = 'Сервер проверяет контрольные суммы и выкладывает…';
  try {
    await api('api/admin/releases/publish-ready', { method: 'POST', body: JSON.stringify({ version, password: pw.value }) });
    pw.value = '';
    progress.textContent = '';
    await loadPublishedVersions();
    await loadClients();
  } catch (e) {
    progress.textContent = '';
    btn.disabled = false;
    showError(e);
    await loadReleases();
  }
}

// Установщик отдаётся без входа (клиентам при обновлении нечем предъявить токен) — обычная ссылка.
// Путь относительный: панель открывают и напрямую, и через «Центр» (/modules/messenger/).
function downloadRelease(track, file) {
  const a = document.createElement('a');
  a.href = `updates/${track}/${encodeURIComponent(file)}`;
  a.download = file;
  document.body.appendChild(a); a.click(); a.remove();
}

async function loadReleases() {
  try { renderReleases(await api('api/admin/releases')); }
  catch (e) { document.getElementById('releasesBody').innerHTML = `<tr><td colspan="5">Ошибка: ${escapeHtml(e.message)}</td></tr>`; }
}

// Пароль спрашиваем полем, а не prompt(): prompt показывает набранное открытым текстом.
function releasePassword() {
  const el = document.getElementById('releasePassword');
  if (!el.value) { el.focus(); throw new Error('Введите свой пароль в поле «Ваш пароль» ниже — действие подтверждается им'); }
  return el.value;
}

async function makeReleaseCurrent(track, version) {
  let password;
  try { password = releasePassword(); } catch (e) { uiAlert(e.message); return; } // пусто — подсказка, а не «ошибка»
  try {
    if (!(await uiConfirm(`Сделать ${version} текущей версией для ${TRACK_LABEL[track]}? Клиентам, которые ещё не обновились, будет предлагаться она.`, { title: 'Сменить текущую версию', ok: 'Сделать текущей' }))) return;
    await api(`api/admin/releases/${track}/current`, { method: 'POST', body: JSON.stringify({ version, password }) });
    await loadPublishedVersions();
  } catch (e) { showError(e); }
}

async function deleteRelease(track, version) {
  if (!(await uiConfirm(`Удалить с сервера версию ${version} (${TRACK_LABEL[track]})? Клиенты, у которых стоит она, следующую версию скачают целиком.`, { title: 'Удалить версию', ok: 'Удалить', danger: true }))) return;
  try {
    await api(`api/admin/releases/${track}/${encodeURIComponent(version)}`, { method: 'DELETE' });
    await loadReleases();
  } catch (e) { showError(e); }
}

// Что выбрано для выкладки: по latest-….yml (сборку и версию берём из его содержимого, а не из
// имени файла) находим среди выбранных установщик и карту блоков.
let releasePlan = [];

async function planRelease() {
  const files = [...document.getElementById('releaseFiles').files];
  const byName = new Map(files.map((f) => [f.name, f]));
  releasePlan = [];
  const notes = [];
  for (const f of files.filter((x) => /\.ya?ml$/i.test(x.name))) {
    const yml = await f.text();
    const p = (/^path:\s*'?([^'\r\n]+)'?\s*$/m.exec(yml) || [])[1];
    // Windows: iskra-setup-<сборка>-<версия>.exe + карта блоков; Astra Linux: iskra-desktop_<версия>_amd64.deb
    // (карты блоков у .deb нет).
    const mw = /^iskra-setup-(win7|win10)-(\d+\.\d+\.\d+)\.exe$/.exec(p || '');
    const ml = /^iskra-desktop_(\d+\.\d+\.\d+)_amd64\.deb$/.exec(p || '');
    const m = mw || (ml && [ml[0], 'linux', ml[1]]);
    if (!m) { notes.push(`<div style="color:var(--danger)">${escapeHtml(f.name)}: это не latest.yml сборки клиента</div>`); continue; }
    const isLinux = m[1] === 'linux';
    const exe = byName.get(p); const map = isLinux ? null : byName.get(p + '.blockmap');
    const ok = exe && (map || isLinux);
    notes.push(`<div>${TRACK_LABEL[m[1]]}, версия <b>${m[2]}</b>: `
      + `установщик ${exe ? '✓ ' + fmtSize(exe.size) : '<span style="color:var(--danger)">не выбран (' + escapeHtml(p) + ')</span>'}`
      + (isLinux ? '</div>' : `, карта блоков ${map ? '✓' : '<span style="color:var(--danger)">не выбрана</span>'}</div>`));
    if (ok) releasePlan.push({ track: m[1], version: m[2], yml, exe, map });
  }
  if (!files.length) notes.length = 0;
  else if (!files.some((x) => /\.ya?ml$/i.test(x.name))) notes.push('<div style="color:var(--danger)">Не выбран latest-….yml — без него сервер не сможет проверить установщик</div>');
  document.getElementById('releasePlan').innerHTML = notes.join('');
  document.getElementById('releasePublishBtn').disabled = !releasePlan.length;
}

// Загрузка с ходом выполнения: у fetch его нет, а установщик — сотни мегабайт.
function uploadReleaseFile(track, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `api/admin/releases/${track}/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* не JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data); else reject(new Error(data.error || `Ошибка загрузки (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Связь с сервером прервалась во время загрузки'));
    xhr.send(file);
  });
}

async function publishRelease() {
  const btn = document.getElementById('releasePublishBtn');
  const progress = document.getElementById('releaseProgress');
  let password;
  try { password = releasePassword(); } catch (e) { uiAlert(e.message); return; }
  const what = releasePlan.map((r) => `${TRACK_LABEL[r.track]} ${r.version}`).join(', ');
  if (!(await uiConfirm(`Выложить ${what}? Клиенты начнут обновляться сами: при следующем запуске и по «Проверить сейчас».`, { title: 'Выложить обновление', ok: 'Выложить' }))) return;
  btn.disabled = true;
  try {
    // Пароль — до загрузки: опечатка не должна стоить сотен мегабайт трафика.
    progress.textContent = 'Проверка пароля…';
    await api('api/admin/releases/confirm', { method: 'POST', body: JSON.stringify({ password }) });
    for (const r of releasePlan) {
      const label = `${TRACK_LABEL[r.track]} ${r.version}`;
      await uploadReleaseFile(r.track, r.exe, (p) => { progress.textContent = `${label}: загрузка установщика ${Math.round(p * 100)}%`; });
      if (r.map) {
        progress.textContent = `${label}: карта блоков…`;
        await uploadReleaseFile(r.track, r.map, () => {});
      }
      progress.textContent = `${label}: сервер проверяет контрольную сумму…`;
      await api(`api/admin/releases/${r.track}/publish`, { method: 'POST', body: JSON.stringify({ yml: r.yml, password }) });
    }
    progress.textContent = `Выложено: ${what}`;
    document.getElementById('releaseFiles').value = '';
    document.getElementById('releasePassword').value = '';
    releasePlan = [];
    document.getElementById('releasePlan').innerHTML = '';
    await loadClients();
  } catch (e) {
    progress.textContent = '';
    showError(e);
    btn.disabled = !releasePlan.length;
    await loadReleases();
  }
}

// Колонка «Обновление»: как машина получает новую версию и что последнее сделало задание
// обновления (клиент 1.0.30+ сообщает это сам, см. updater-status.js в клиенте).
const UPDATE_PLAN_LABEL = {
  self: 'ставит сам (есть права администратора)',
  task: 'заданием системы (8:30 и 13:00)',
  none: 'только при перезагрузке ПК (задания нет)',
};
// «1.0.29» < «1.0.30»: сравниваем числами, не строками.
function versionAtLeast(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return true;
}
// installed — какая версия стоит на машине сейчас (клиент сообщает её при подключении).
function updaterCell(u, installed) {
  if (!u) return '<span style="color:var(--muted)">—</span>';
  const plan = UPDATE_PLAN_LABEL[u.plan] || '';
  const l = u.last;
  // Задание пишет только своё. Версию могли поставить и мимо него — сценарий политики при
  // перезагрузке или сам клиент. Тогда его последняя запись («скачано 1.0.29, не поставлено») —
  // пройденная история, а не проблема: на машине уже та же версия или новее (жалоба 2026-10-15 —
  // жёлтое «не поставлено» у машины с актуальной 1.0.30).
  // То же для «проверено — актуальная 1.0.29» на машине, где уже 1.0.30.
  const settled = l && l.version && installed && versionAtLeast(installed, l.version)
    && (l.state === 'downloaded' || l.state === 'install-failed' || (l.state === 'current' && installed !== l.version));
  if (settled) {
    const when = l.at ? new Date(l.at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const was = { downloaded: `скачало ${escapeHtml(l.version)}`, 'install-failed': `не смогло поставить ${escapeHtml(l.version)}`, current: `проверило: была актуальной ${escapeHtml(l.version)}` }[l.state];
    return `<div style="font-size:12.5px">актуальная — поставлена при перезагрузке или самим клиентом</div>`
      + `<div style="color:var(--muted); font-size:11px;">задание ранее ${was}${when ? ` · ${escapeHtml(when)}` : ''}${plan ? ` · ${escapeHtml(plan)}` : ''}</div>`;
  }
  const when = l && l.at ? new Date(l.at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  let what = '<span style="color:var(--muted)">задание ещё не запускалось</span>';
  if (l) {
    const v = escapeHtml(l.version || '');
    what = {
      installed: `<span style="color:var(--online)">поставлено ${v}</span>`,
      current: `проверено — актуальная ${v}`,
      downloaded: `<span style="color:var(--warn)">скачано ${v}, не поставлено</span>`,
      'install-failed': `<span style="color:var(--danger)">установка ${v} не прошла: ${escapeHtml(l.detail || '')}</span>`,
      error: `<span style="color:var(--danger)">ошибка: ${escapeHtml(l.detail || '')}</span>`,
    }[l.state] || escapeHtml(l.state || '');
  }
  return `<div style="font-size:12.5px">${what}${when ? ` <span style="color:var(--muted)">· ${escapeHtml(when)}</span>` : ''}</div>`
    + (plan ? `<div style="color:var(--muted); font-size:11px;">${escapeHtml(plan)}</div>` : '');
}

// Сортировка «Клиентов» по щелчку на заголовке «Сотрудник» или «Компьютер»; повторный щелчок — в
// обратном порядке. Выбор запоминается в этом браузере. Имена ПК сравниваются с учётом чисел:
// P48-209 раньше P48-1000.
let clientsSort = { key: 'user', dir: 1 };
try { const saved = JSON.parse(localStorage.getItem('clientsSort') || 'null'); if (saved && ['user', 'hostname'].includes(saved.key)) clientsSort = { key: saved.key, dir: saved.dir === -1 ? -1 : 1 }; } catch { /* нет — по сотруднику */ }
function sortClientsBy(key) {
  clientsSort = clientsSort.key === key ? { key, dir: -clientsSort.dir } : { key, dir: 1 };
  try { localStorage.setItem('clientsSort', JSON.stringify(clientsSort)); } catch { /* не запомнится — не беда */ }
  loadClients();
}
function paintClientsSort() {
  document.querySelectorAll('#view-updates .sort-th').forEach((th) => {
    const on = th.dataset.sort === clientsSort.key;
    th.classList.toggle('sorted', on);
    th.querySelector('.sort-mark').textContent = on ? (clientsSort.dir === 1 ? ' ↑' : ' ↓') : '';
  });
}

async function loadClients() {
  const body = document.getElementById('clientsBody');
  body.innerHTML = '<tr><td colspan="6">Загрузка...</td></tr>';
  try {
    await loadPublishedVersions();
    const clients = await api('api/admin/clients');
    // Устаревшей считаем только тогда, когда есть с чем сравнивать: и версия клиента известна,
    // и на сервере что-то выложено для его трека.
    const publishedFor = (c) => (c.track && publishedCache[c.track] ? publishedCache[c.track].version : null);
    const isOutdated = (c) => { const pub = publishedFor(c); return !!(pub && c.version && pub !== c.version); };
    const behind = clients.filter(isOutdated);
    // Обновить всех можно тех, про кого известно, что права есть (canElevate === true).
    const canUpdateNow = behind.filter(c => c.canElevate === true).length;
    document.getElementById('clientsSummary').textContent = clients.length
      ? `Машин на связи: ${clients.length}` + (behind.length ? ` · отстают: ${behind.length}, из них обновятся по команде: ${canUpdateNow}` : ' · все на выложенной версии')
      : '';
    const allBtn = document.getElementById('forceUpdateAllBtn');
    allBtn.disabled = !canUpdateNow;
    allBtn.title = canUpdateNow ? '' : (behind.length ? 'Среди отстающих нет машин, где обновление можно поставить по команде' : 'Отстающих нет');
    const onlyBehind = document.getElementById('clientsOnlyBehind').checked;
    const k = clientsSort.key;
    clients.sort((a, b) => clientsSort.dir * String(a[k] || '').localeCompare(String(b[k] || ''), 'ru', { numeric: true, sensitivity: 'base' })
      || String(a.user).localeCompare(String(b.user), 'ru'));
    paintClientsSort();
    body.innerHTML = clients.filter((c) => !onlyBehind || isOutdated(c)).map(c => {
      const pub = publishedFor(c);
      const outdated = isOutdated(c);
      // Права на установку сообщает сам клиент (с версии 1.0.26): нет прав — команду не шлём.
      const noRights = c.canElevate === false;
      const rightsNote = !outdated ? ''
        : noRights ? '<div style="color:var(--muted); font-size:11px;">нет прав администратора — обновится при перезагрузке ПК</div>'
        : c.canElevate == null ? '<div style="color:var(--muted); font-size:11px;">права неизвестны (старый клиент) — только по одной</div>'
        : '';
      const verCell = c.version
        ? `${escapeHtml(c.version)}${outdated ? ` <span style="color:var(--warn)">→ ${escapeHtml(pub)}</span>` : ''}${rightsNote}`
        : '<span style="color:var(--muted)">—</span>';
      const trackLabel = { win7: 'Windows 7 / 8.1', win10: 'Windows 10+', linux: 'Astra Linux', dev: 'из исходников' }[c.track] || '—';
      const updateOff = !outdated ? ' disabled title="Версия уже актуальна"'
        : noRights ? ' disabled title="Нет прав администратора: установщик не запустится, а приложение закроется"' : '';
      return `<tr>
        <td>${escapeHtml(c.user)}</td>
        <td>${escapeHtml(c.hostname)}</td>
        <td>${verCell}</td>
        <td>${updaterCell(c.updater, c.version)}</td>
        <td style="color:var(--muted)">${escapeHtml(trackLabel)}</td>
        <td class="row-flex">
          <button class="action" data-uid="${c.userId}" data-host="${escapeHtml(c.hostname)}"
            onclick="forceUpdate(this.dataset.uid, this.dataset.host)"${updateOff}>Обновить</button>
          <button class="action ghost" data-uid="${c.userId}" data-host="${escapeHtml(c.hostname)}"
            onclick="requestClientLog(this.dataset.uid, this.dataset.host)">Журнал</button>
        </td>
      </tr>`;
    }).join('') || `<tr><td colspan="6" style="color:var(--muted)">${onlyBehind && clients.length ? 'Отстающих нет' : 'Сейчас никто не подключён'}</td></tr>`;
  } catch (e) { body.innerHTML = `<tr><td colspan="6">Ошибка: ${escapeHtml(e.message)}</td></tr>`; }
}

async function forceUpdate(userId, host) {
  if (!(await uiConfirm(`Запустить обновление на «${host}»? Приложение у сотрудника перезапустится через 15 секунд после загрузки.`, { title: 'Обновить клиент', ok: 'Обновить' }))) return;
  try {
    await api('api/admin/force-update', { method: 'POST', body: JSON.stringify({ userId: Number(userId), host }) });
    uiToast('Команда отправлена. Обновление займёт некоторое время — список можно обновить позже.', { duration: 5000 });
  } catch (e) { showError(e); }
}

// Все отстающие разом. Сервер сам решает, кому отправить: только тем, у кого есть права поставить
// обновление, — остальных называет в ответе.
async function forceUpdateAll() {
  const ok = await uiConfirm(
    'Запустить обновление на всех отстающих машинах? Приложение у этих сотрудников перезапустится через 15 секунд после загрузки. '
    + 'Команду получат только те, у кого есть права администратора на своём компьютере.',
    { title: 'Обновить всех отстающих', ok: 'Обновить всех' });
  if (!ok) return;
  try {
    const r = await api('api/admin/force-update-all', { method: 'POST', body: '{}' });
    const parts = [`Команда отправлена: ${r.sent}`];
    if (r.noRights) parts.push(`без прав администратора (обновятся при перезагрузке ПК): ${r.noRights}`);
    if (r.unknown) parts.push(`старый клиент, права неизвестны (обновите по одной): ${r.unknown}`);
    uiToast(parts.join(' · '), { duration: 9000 });
  } catch (e) { showError(e); }
}

async function requestClientLog(userId, host) {
  const panel = document.getElementById('clientLogPanel');
  const text = document.getElementById('clientLogText');
  document.getElementById('clientLogTitle').textContent = `Журнал с машины «${host}»`;
  panel.style.display = '';
  text.textContent = 'Запрашиваем журнал у клиента…';
  try {
    await api('api/admin/request-log', { method: 'POST', body: JSON.stringify({ userId: Number(userId), host }) });
  } catch (e) { text.textContent = 'Ошибка: ' + e.message; return; }
  // Клиент отвечает не мгновенно — журнал приходит на сервер отдельным запросом. Опрашиваем
  // несколько раз, а не ждём один раз наугад.
  for (let i = 0; i < 10; i++) {
    await new Promise(r => setTimeout(r, 700));
    try {
      const dump = await api(`api/admin/client-log?userId=${encodeURIComponent(userId)}&host=${encodeURIComponent(host)}`);
      if (Date.now() - dump.at < 60000) {
        text.textContent = dump.text || '(журнал пуст)';
        return;
      }
    } catch { /* ещё не пришёл — ждём дальше */ }
  }
  text.textContent = 'Клиент не прислал журнал. Возможно, он только что отключился.';
}

async function loadBroadcastFeed() {
  broadcastEditor();
  // all=1 — панель показывает и объявления всей организации, и сообщения отдельным отделам:
  // сотрудник видит только свои, администратор по своей задаче видит всё.
  const items = await api('api/broadcasts?all=1');
  document.getElementById('bcFeed').innerHTML = items.map(b => {
    const time = new Date(b.created_at).toLocaleString('ru-RU');
    const dept = b.department ? `<span class="time">отдел: ${escapeHtml(b.department)}</span>` : '';
    // С оформлением — очищенный HTML (richtext.js; сервер уже очистил, здесь — ещё раз), иначе текст.
    const body = b.html ? `<div class="txt rich">${IskraRich.clean(b.html)}</div>` : `<div class="txt">${escapeHtml(b.text)}</div>`;
    const files = (b.files || []).length ? `<span class="time">📎 ${(b.files || []).length}</span>` : '';
    // «От имени отдела» — сотрудники видят подписью отдел; панель показывает и настоящего автора.
    const asDept = b.as_department ? `<span class="time">от имени отдела «${escapeHtml(b.as_department)}»</span>` : '';
    return `<div class="bc-item"><div class="bc-head"><span class="who">${escapeHtml(b.from_user)}</span><span class="time">${time}</span>${asDept}${dept}${files}`
      + `<button class="action danger bc-del" data-id="${Number(b.id)}" title="Удалить объявление у всех">Удалить</button></div>${body}</div>`;
  }).join('') || '<div style="color:var(--muted)">Рассылок пока не было</div>';
  // Панель живёт в iframe «Центра»: ссылка из объявления открывается в новой вкладке, а не вместо панели.
  document.querySelectorAll('#bcFeed .txt.rich a').forEach((link) => { link.target = '_blank'; link.rel = 'noopener noreferrer'; });
  document.querySelectorAll('#bcFeed .bc-del').forEach((btn) => { btn.onclick = () => deleteBroadcast(Number(btn.dataset.id)); });
}

// Удалить неактуальное объявление: пропадает у всех — в окнах объявлений и в строке «Объявления».
async function deleteBroadcast(id) {
  const ok = await uiConfirm('Объявление пропадёт у всех сотрудников. Прикреплённые к нему файлы тоже удалятся, если их нет в других сообщениях. Восстановить будет нельзя.',
    { title: 'Удалить объявление', ok: 'Удалить', danger: true });
  if (!ok) return;
  try {
    await api(`api/admin/broadcasts/${id}`, { method: 'DELETE' });
    uiToast('Объявление удалено');
    loadBroadcastFeed();
    loadFiles();
  } catch (e) { showError(e); }
}
// Редактор с оформлением — тот же, что в окне объявлений клиента (richtext.js). Создаётся при первом
// обращении: раздел «Рассылка» открывают не всегда.
let bcEditor = null;
function broadcastEditor() {
  if (!bcEditor) {
    bcEditor = IskraRich.editor(document.getElementById('bcText'), {
      placeholder: 'Текст рассылки...',
      askLink: () => uiPrompt('Адрес ссылки (https://… или mailto:…)', 'https://'),
      onError: (message) => uiToast(message, { error: true }),
      onEnterCtrl: () => sendBroadcast(),
    });
  }
  return bcEditor;
}
async function sendBroadcast() {
  const ed = broadcastEditor();
  if (ed.isEmpty()) return;
  try {
    await api('api/broadcast', { method: 'POST', body: JSON.stringify({ text: ed.text(), html: ed.html() }) });
    ed.clear();
    loadBroadcastFeed();
  } catch (e) { showError(e); }
}

// Отметка присутствия по HTTP — чтобы администратор, сидящий в панели, числился в сети и у
// сотрудников в клиенте. Одного WebSocket ниже для этого мало: панель открывают через прокси
// платформы, где апгрейд до WS не пробрасывается, и тогда сокет не поднимается вовсе, а панель
// продолжает работать. Отметка живёт на сервере минуту и гаснет сама, если вкладку закрыли.
const PRESENCE_HEARTBEAT_MS = 20000;
async function sendPresenceHeartbeat() {
  try { await api('api/presence/heartbeat', { method: 'POST', body: JSON.stringify({}) }); }
  catch { /* сервер недоступен — следующий тик попробует снова, специально ничего не показываем */ }
}
function startPresenceHeartbeat() {
  sendPresenceHeartbeat();
  setInterval(sendPresenceHeartbeat, PRESENCE_HEARTBEAT_MS);
}

function connectPresenceWs() {
  // Через «Центр» (/modules/messenger/) WebSocket «Искры» не проксируется: соединение шло на
  // сам «Центр», не открывалось и повторялось каждые 3 секунды, пока открыта панель. Присутствие
  // и так держит сердцебиение по HTTP (startPresenceHeartbeat), а «Сейчас в сети» обновляет
  // refreshAll раз в 30 секунд — без сокета панель теряет только мгновенность этой цифры.
  if (location.pathname.startsWith('/modules/')) return;
  const wsUrl = location.origin.replace(/^http/, 'ws');
  // presence=delta: полный список статусов при подключении, дальше только изменившиеся.
  const ws = new WebSocket(`${wsUrl}?token=${token}&host=${encodeURIComponent('Веб-панель администратора')}&presence=delta`);
  let users = {};
  ws.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.type === 'presence' || data.type === 'presence-delta') {
      if (data.type === 'presence') users = data.users || {};
      else for (const [k, v] of Object.entries(data.users || {})) { if (v) users[k] = v; else delete users[k]; }
      const online = new Set(Object.entries(users).filter(([, v]) => v.state !== 'offline').map(([k]) => k));
      document.getElementById('statOnline').textContent = online.size;
    }
  };
  ws.onclose = () => setTimeout(connectPresenceWs, 3000);
}

async function startDash() {
  // Право могло измениться (лично или через отдел) с прошлого захода — перепроверяем перед показом панели
  let fresh;
  try { fresh = await api('api/me'); } catch { logout(); return; }
  if (!fresh.can_admin) { logout(); return; }
  me = fresh;
  localStorage.setItem('admin_me', JSON.stringify(me));

  document.getElementById('authScreen').style.display = 'none';
  document.getElementById('dash').classList.add('active');
  document.getElementById('whoName').textContent = me.display_name || me.username;
  await refreshAll();
  document.getElementById('whoRole').textContent = (me.departments || []).map(d => d.name).join(', ');
  await loadHistory();
  await loadBroadcastFeed();
  await loadFiles();
  await loadUploadSettings();
  document.getElementById('logsDay').value = todayStr();
  await loadLogs();
  await loadClients();
  connectPresenceWs();
  startPresenceHeartbeat();
  // Открываем раздел, отмеченный активным в разметке, через ту же функцию, что
  // и клик. Иначе всё, что раздел включает при открытии (опрос присутствия),
  // при загрузке панели не запускается.
  tellPlatform({ type: 'auth', loggedIn: true });
  activateView(pendingView || viewFromHash() || document.querySelector('.nav-item.active')?.dataset.view || 'overview');
  setInterval(refreshAll, 30000);
}

if (token && me) startDash();
else tellPlatform({ type: 'auth', loggedIn: false });

// ---------- «Нагрузка» ----------
// Что и сколько проходит через сервер (GET api/admin/load, см. lib/metrics.js). Графики — простой
// SVG своими руками: библиотеку графиков на закрытый контур не подтянуть, а здесь нужны только линии.
let loadTimer = null;
function startLoadPolling() {
  loadLoad();
  clearInterval(loadTimer);
  loadTimer = setInterval(loadLoad, 15000);
}
function stopLoadPolling() { clearInterval(loadTimer); loadTimer = null; }
document.getElementById('loadRange').addEventListener('change', loadLoad);

function fmtBytes(n) {
  if (!n) return '0';
  if (n < 1024) return n + ' Б';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' КБ';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' МБ';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' ГБ';
}
function fmtNum(n) { return Number(n || 0).toLocaleString('ru-RU'); }

// Линии по минутам. series — [{t, …}], keys — [{key, cls}]; scale — во что переводить значение.
// Пустые минуты (сервер в это время не работал) — разрыв линии, а не ноль.
function drawChart(boxId, series, keys, { scale = (v) => v, warnAt = null, unit = '' } = {}) {
  const box = document.getElementById(boxId);
  if (!box) return;
  const W = Math.max(200, box.clientWidth || 600), H = Math.max(80, box.clientHeight || 120);
  const padL = 44, padB = 18, padT = 6, padR = 6;
  const vals = [];
  for (const p of series) for (const k of keys) if (p[k.key] != null) vals.push(scale(p[k.key]));
  let max = Math.max(1, ...vals, warnAt || 0);
  const mag = Math.pow(10, Math.floor(Math.log10(max)));
  max = Math.ceil(max / mag) * mag; // круглая верхняя граница
  const x = (i) => padL + (series.length <= 1 ? 0 : (i / (series.length - 1)) * (W - padL - padR));
  const y = (v) => padT + (1 - v / max) * (H - padT - padB);
  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`;
  for (const v of [0, max / 2, max]) {
    svg += `<line class="axis" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>`;
    svg += `<text class="lbl" x="${padL - 6}" y="${y(v) + 3}" text-anchor="end">${escapeHtml(fmtNum(Math.round(v)))}${unit}</text>`;
  }
  if (warnAt != null && warnAt <= max) svg += `<line class="warn-line" x1="${padL}" x2="${W - padR}" y1="${y(warnAt)}" y2="${y(warnAt)}"/>`;
  for (const k of keys) {
    let d = '';
    let pen = false;
    series.forEach((p, i) => {
      if (p[k.key] == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(scale(p[k.key])).toFixed(1)} `;
      pen = true;
    });
    if (d) svg += `<path class="ln ${k.cls}" d="${d}"/>`;
  }
  // Подписи времени: начало, середина, конец.
  const tl = (p) => new Date(p.t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (series.length) {
    const mid = Math.floor((series.length - 1) / 2);
    svg += `<text class="lbl" x="${padL}" y="${H - 4}">${tl(series[0])}</text>`;
    svg += `<text class="lbl" x="${x(mid)}" y="${H - 4}" text-anchor="middle">${tl(series[mid])}</text>`;
    svg += `<text class="lbl" x="${W - padR}" y="${H - 4}" text-anchor="end">${tl(series[series.length - 1])}</text>`;
  }
  box.innerHTML = svg + '</svg>';
}

async function loadLoad() {
  const minutes = document.getElementById('loadRange').value;
  let d;
  try { d = await api(`api/admin/load?minutes=${minutes}`); }
  catch (e) { document.getElementById('loadStamp').textContent = 'Ошибка: ' + e.message; return; }
  const t = d.totals;
  const period = { 60: 'за час', 360: 'за 6 часов', 1440: 'за сутки' }[minutes] || '';
  const card = (v, l, bad) => `<div class="card"><div class="v${bad ? ' bad' : ''}">${escapeHtml(String(v))}</div><div class="l">${escapeHtml(l)}</div></div>`;
  document.getElementById('loadCards').innerHTML = [
    card(fmtNum(d.now.connections), `подключений сейчас (людей: ${fmtNum(d.now.users)})`),
    card(fmtNum(t.requests), `запросов ${period}, в среднем ${d.avgMs} мс`),
    card(fmtBytes(t.bytesIn + t.wsBytesIn), `к серверу ${period}`),
    card(fmtBytes(t.bytesOut + t.wsBytesOut), `от сервера ${period}`),
    card(fmtNum(t.wsIn + t.wsOut), `сообщений по линиям ${period}`),
    card(fmtNum(t.drops), `обрывов связи ${period}`, t.drops > 0),
    card(fmtNum(t.err5), `ошибок сервера (5xx) ${period}`, t.err5 > 0),
    card(`${d.now.rssMb} МБ`, `память процесса (пик ${t.maxRssMb} МБ)`),
    card(`${t.maxLagMs} мс`, `наибольшая задержка ${period}`, t.maxLagMs > 2000),
  ].join('');

  drawChart('loadChartTraffic', d.series, [{ key: 'bytesIn', cls: 'in' }, { key: 'bytesOut', cls: 'out' }], { scale: (v) => v / 1024 });
  drawChart('loadChartRequests', d.series, [{ key: 'requests', cls: 'one' }]);
  drawChart('loadChartConnections', d.series, [{ key: 'connections', cls: 'one' }]);
  drawChart('loadChartLag', d.series, [{ key: 'lagMaxMs', cls: 'one' }], { warnAt: 2000 });
  drawChart('loadChartCpu', d.series, [{ key: 'cpuPct', cls: 'one' }], { unit: '%' });

  document.getElementById('loadGroups').innerHTML = d.groups.map((g) => `<tr>
      <td>${escapeHtml(g.name)}</td><td>${fmtNum(g.count)}</td><td>${fmtBytes(g.bytesIn)}</td><td>${fmtBytes(g.bytesOut)}</td>
      <td>${fmtNum(g.avgMs)}</td><td>${fmtNum(Math.round(g.msMax))}</td>
      <td${g.err ? ' style="color:var(--danger)"' : ''}>${fmtNum(g.err)}</td></tr>`).join('')
    || '<tr><td colspan="7" style="color:var(--muted)">Запросов не было</td></tr>';
  const dirLabel = { in: 'от клиентов', out: 'клиентам' };
  document.getElementById('loadWs').innerHTML = d.wsTypes.map((w) => `<tr>
      <td>${escapeHtml(dirLabel[w.dir] || w.dir)}</td><td>${escapeHtml(w.type)}</td><td>${fmtNum(w.count)}</td><td>${fmtBytes(w.bytes)}</td></tr>`).join('')
    || '<tr><td colspan="4" style="color:var(--muted)">Сообщений не было</td></tr>';
  document.getElementById('loadClients').innerHTML = d.clients.map((c) => `<tr>
      <td>${escapeHtml(c.name)}</td><td>${fmtBytes(c.bytesIn + c.bytesOut)}</td><td>${fmtNum(c.requests)}</td><td>${fmtNum(c.wsMessages)}</td></tr>`).join('')
    || '<tr><td colspan="4" style="color:var(--muted)">Пока никого</td></tr>';
  document.getElementById('loadStamp').textContent = `обновлено ${new Date().toLocaleTimeString('ru-RU')} · ${fmtUptime(d.now.uptimeSec).toLowerCase()}`;
}
