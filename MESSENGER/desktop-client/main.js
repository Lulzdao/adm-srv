// Главный процесс Electron — окна, трей, уведомления, настройки, отправка и скачивание файлов
const { TRAY_SIZES, accentColor, starPng } = require('./tray-icon');
const { parseUpdaterLog } = require('./updater-status');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, powerMonitor, dialog, session, clipboard, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const tls = require('tls');
const { diagnoseServer } = require('./diagnose');
const { ROOT_STORE_COMMAND, pemsFromStoreOutput } = require('./root-store');
const { isChainTrusted, chainFromElectron, splitPemBundle } = require('./linux-trust');
const UploadRules = require('./renderer/upload-rules'); // проверка файла до отправки — та же, что в окне чата
const linuxTunnel = require('./linux-tunnel'); // подключение к ПК с Astra: шифрованный туннель до привратника
const { parseMachinePolicy } = require('./policy');
const { detectCanElevate, updatePlan, canUpdateOnCommand } = require('./elevation');
const { isRemoteHost, viewerArgs, linuxViewerArgs, viewerCandidates, launchViewer, defaultVncUser, credentialArgs, parsePing } = require('./remote');
const { cascadePosition, centerIn } = require('./window-place');
const { SERVER_URL, VNC_VIEWER_PATHS, VNC_PORT, VNC_VIEWER_ARGS } = require('./config');
const { autoUpdater } = require('electron-updater');

// ---------- Одна копия клиента ----------
// Клиент сидит в трее, и окна у него в этот момент нет. Двойной щелчок по ярлыку раньше запускал
// ВТОРУЮ копию: два значка в трее, два подключения под одним сотрудником, уведомления дважды.
// Теперь повторный запуск ничего не создаёт, а первая копия показывает свой список. Замок — на папку
// данных, поэтому тестовый экземпляр с --user-data-dir по-прежнему запускается рядом.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) app.exit(0);
else {
  app.on('second-instance', () => {
    if (!rosterWin || rosterWin.isDestroyed()) return;
    if (rosterWin.isMinimized()) rosterWin.restore();
    rosterWin.show();
    rosterWin.focus();
  });
}

// ---------- Доверие к корневому удостоверяющему центру организации ----------
// Внутри клиента два независимых сетевых стека, и это ключевой момент. Окна (чат, ростер,
// объявления) ходят через Chromium — он читает хранилище сертификатов Windows, куда корневой
// сертификат домена уже попал через групповые политики, там делать нечего. А ГЛАВНЫЙ процесс
// (автообновление через electron-updater и отправка файлов правым кликом через httpPostFile)
// работает через Node, и вот он хранилище Windows НЕ читает — групповые политики на него не
// действуют вовсе. Без этой правки после перехода сервера на https получилась бы крайне
// запутанная картина: переписка работает, а обновления и отправка файлов молча отваливаются
// с UNABLE_TO_VERIFY_LEAF_SIGNATURE.
//
// В rosstat-root-ca.crt лежит ПУБЛИЧНЫЙ корневой сертификат домена (rosstat-CA-SRV-CA01-CA):
// приватного ключа в нём нет, это просто якорь доверия, который и так роздан на все машины.
// Поэтому его безопасно держать в репозитории и вшивать в сборку.
//
// Важно, что здесь именно ДОБАВЛЯЕТСЯ доверие к одному конкретному УЦ, а не отключается
// проверка: 144 публичных корня остаются на месте, а сертификат с чужим именем по-прежнему
// отвергается. Соблазнительный "быстрый" вариант — обработчик certificate-error с игнорированием
// ошибки — уничтожил бы защиту полностью: соединение осталось бы шифрованным, но подменить
// сервер смог бы любой в сети, и выглядело бы всё исправно.
//
// Используется только публичный API (options.ca + tls.rootCertificates), без внутреннего
// context.context.addCACert: сборка win7 работает на Node 16 внутри Electron 22, win10 — на
// заметно более новом, и полагаться на внутренности там нельзя.
//
// ГЛАВНЫЙ источник доверия — хранилище сертификатов Windows, а НЕ вшитый файл. Это принципиально
// для бесперебойности: когда домен меняет корневой УЦ, новый корень приезжает на все машины
// групповыми политиками сам (иначе в домене отвалилось бы всё сразу — Kerberos, LDAPS, шары).
// Клиент, читающий хранилище, подхватывает смену без пересборки и без обхода сотни рабочих мест.
// Вшитый rosstat-root-ca.crt остаётся запасным вариантом на случай, если хранилище прочитать не
// удалось (нет PowerShell, урезаны права, машина вне домена).
//
// Почему через PowerShell, а не флагом: --use-system-ca появился только в Node 22, а сборка под
// Windows 7 живёт на Node 16 внутри Electron 22 — там его нет. Один способ на обе сборки надёжнее
// двух разных. Нативные модули не годятся по той же причине (две разные версии Electron).
const ORG_CA_PATH = path.join(__dirname, 'rosstat-root-ca.crt');
const EXTRA_CA_DIR = path.join(__dirname, 'ca'); // сюда можно доложить .crt на время смены УЦ

// Корни из хранилища Windows (LocalMachine\Root — именно туда групповые политики кладут корневые
// сертификаты домена). Синхронно и один раз при старте: список нужен до первого сетевого запроса.
// Команда и разбор — в root-store.js (там же — почему на Windows 7 хранилище раньше не читалось).
// На Linux (Astra) — системное хранилище Debian: один файл со всеми корнями, его собирает
// update-ca-certificates (туда же postinst пакета кладёт корень организации).
const LINUX_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
function readWindowsRootStore() {
  if (process.platform === 'linux') {
    try { return splitPemBundle(fs.readFileSync(LINUX_CA_BUNDLE, 'utf8')); } catch (err) {
      logLocal('linux_ca_store_unreadable', { message: String((err && err.message) || err) });
      return [];
    }
  }
  if (process.platform !== 'win32') return [];
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', ROOT_STORE_COMMAND],
      // Таймаут обязателен: заблокированный политиками или зависший PowerShell не должен
      // задерживать запуск приложения дольше, чем на несколько секунд.
      { timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );
    return pemsFromStoreOutput(out);
  } catch (err) {
    logLocal('win_ca_store_unreadable', { message: String((err && err.message) || err) });
    return [];
  }
}

function readCaFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

// Корни, которые видит САМА Windows (без вшитого файла и без папки ca/). Нужны диагностике:
// по ним отличается «сервер недоступен» от «сервер жив, но корневого сертификата нет в системе» —
// а это принципиально разные поручения администратору. Заполняется в collectTrustAnchors ниже.
let windowsStoreAnchors = [];

function collectTrustAnchors() {
  const anchors = [];

  const fromStore = readWindowsRootStore();
  windowsStoreAnchors = fromStore;
  anchors.push(...fromStore);

  // Вшитый корень — запасной вариант и страховка на время, пока новый корень ещё не доехал
  // по политикам. Лишним он не бывает: доверие только ДОБАВЛЯЕТСЯ.
  const baked = readCaFile(ORG_CA_PATH);
  if (baked) anchors.push(baked);

  // Папка ca/ рядом с приложением — чтобы доложить корень руками, не пересобирая .exe.
  try {
    for (const name of fs.readdirSync(EXTRA_CA_DIR)) {
      if (!/\.(crt|cer|pem)$/i.test(name)) continue;
      const pem = readCaFile(path.join(EXTRA_CA_DIR, name));
      if (pem) anchors.push(pem);
    }
  } catch { /* папки нет — обычное дело */ }

  // Корни из машинной политики (см. readMachinePolicy ниже): их раздают groupwise через GPO,
  // это рычаг на случай, когда всё остальное уже не работает.
  for (const pem of machinePolicy.extraCa) anchors.push(pem);

  logLocal('ca_anchors_loaded', { fromWindowsStore: fromStore.length, total: anchors.length }, 'INFO');
  trustAnchorsPem = anchors;
  return anchors;
}
// Все наши корни — для проверки цепочки в окнах на Linux (см. trustOrganizationCaInWindows).
let trustAnchorsPem = [];

// Окна на Linux: Chromium там смотрит в свою базу NSS, а не в системное хранилище, и корень
// организации не видит. Цепочку, отвергнутую ТОЛЬКО из-за неизвестного корня, досматриваем сами
// (linux-trust.js): сходится к нашему корню, имя и сроки годны — принимаем. Любую другую ошибку
// решает Chromium. На Windows окна и так берут хранилище Windows — там ничего не меняем.
function trustOrganizationCaInWindows() {
  if (process.platform !== 'linux') return;
  session.defaultSession.setCertificateVerifyProc((req, callback) => {
    if (req.errorCode === 0) return callback(0);
    if (req.verificationResult === 'net::ERR_CERT_AUTHORITY_INVALID'
      && isChainTrusted(chainFromElectron(req.certificate), req.hostname, trustAnchorsPem)) {
      return callback(0);
    }
    if (req.verificationResult !== 'net::OK') {
      logLocal('window_cert_rejected', { host: req.hostname, result: req.verificationResult }, 'WARN');
    }
    callback(-3); // решение Chromium как есть
  });
}

function trustOrganizationCa() {
  const anchors = collectTrustAnchors();
  if (!anchors.length) return; // ничего не набралось — оставляем поведение Node как есть

  const createSecureContext = tls.createSecureContext;
  tls.createSecureContext = (options = {}) => {
    // Если вызывающий явно передал свой список УЦ — не вмешиваемся, иначе сломаем чужую
    // осознанную настройку.
    if (!options.ca) options = { ...options, ca: [...tls.rootCertificates, ...anchors] };
    return createSecureContext(options);
  };
}
// Иконка окна/панели задач — в собранном .exe она и так встроена (см. build.win.icon в
// package.json), но при разработке через `npm start` (без сборки) без этого показывался бы
// стандартный логотип Electron вместо своего.
// На Linux .ico не читается — там PNG (попадает в сборку через build-config/linux.js).
const APP_ICON_PATH = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

// Какой сборкой пользуется человек — под Windows 7/8.1 или под Windows 10+. Метку проставляет
// electron-builder на этапе сборки (extraMetadata в build-config/win7.js и win10.js), поэтому в
// собранном приложении она есть всегда, а при запуске из исходников (npm start) её нет — тогда
// 'dev'. Нужна поддержке: обе сборки внешне одинаковы, и без этой строки узнать, какая именно
// стоит у сотрудника, можно только по версии Electron в диспетчере задач.
const BUILD_TRACK = require('./package.json').buildTrack || 'dev';

// ---------- Окна показывают только свои страницы ----------
// В окнах есть мост в главный процесс (preload.js → window.desktop): смена адреса сервера, скачивание,
// журнал. Любая страница, оказавшаяся в окне, получила бы его целиком. Поэтому окно не может уйти со
// своих страниц renderer/ (переход по ссылке, location = ...), открыть новое окно (window.open,
// target=_blank) или встроить <webview>. Ссылки из объявлений окно отдаёт браузеру само (open-link), а запрет здесь —
// вторая линия на случай, если однажды где-то ошибутся.
const RENDERER_URL_PREFIX = require('url').pathToFileURL(path.join(__dirname, 'renderer') + path.sep).href;
app.on('web-contents-created', (event, contents) => {
  contents.on('will-navigate', (e, url) => {
    if (!String(url).startsWith(RENDERER_URL_PREFIX)) {
      e.preventDefault();
      logLocal('navigation_blocked', { url: String(url).slice(0, 200) }, 'WARN');
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    logLocal('window_open_blocked', { url: String(url).slice(0, 200) }, 'WARN');
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

// Что окнам нужно знать о себе синхронно, в момент открытия соединения (см. preload.js): имя ПК,
// версия, трек сборки. Раньше preload читал это сам через require('os') и package.json — из-за
// этого окна работали без песочницы (sandbox: false). Теперь отвечает главный процесс.
// Сможет ли клиент сам поставить обновление: установщик требует прав администратора (см.
// elevation.js). Узнаём один раз при запуске — состав групп пользователя за сеанс не меняется.
// true — права есть, false — нет, null — узнать не удалось (тогда ведём себя как раньше).
// whoami — полным путём: по одному имени может найтись чужой (например, из набора Git).
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
// На Linux сам клиент обновление не ставит никогда (пакет ставит root — служба iskra-update, см.
// linux/ в сборке): права текущего пользователя для этого не важны, считаем как «прав нет».
const IS_ADMIN = process.platform === 'linux' ? false : detectCanElevate(process.platform, () => require('child_process').execFileSync(
  path.join(SYSTEM32, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { timeout: 10000, windowsHide: true, encoding: 'latin1' }));

// Без прав администратора обновление ставит задание планировщика от имени системы — его заводит
// установщик (updater/register-tasks.ps1, что оно делает — в updater.js). Есть ли оно на этом ПК,
// спрашиваем только тогда, когда прав нет: администратору оно не нужно.
const UPDATE_TASK = 'Iskra\\Update';
// Linux: служба systemd iskra-update от root (пакет, linux/). Запустить её сейчас клиент без прав
// может одним способом — записать метку в /run/iskra/update-request (его отслеживает iskra-update.path).
const LINUX_UPDATE_REQUEST = '/run/iskra/update-request';
function systemUpdaterInstalled() {
  if (process.platform === 'linux') {
    try { fs.accessSync(LINUX_UPDATE_REQUEST, fs.constants.W_OK); return true; } catch { return false; }
  }
  try {
    require('child_process').execFileSync(path.join(SYSTEM32, 'schtasks.exe'), ['/Query', '/TN', UPDATE_TASK],
      { timeout: 10000, windowsHide: true, stdio: 'ignore' });
    return true;
  } catch { return false; }
}
const UPDATE_PLAN = updatePlan(IS_ADMIN, IS_ADMIN === false ? systemUpdaterInstalled() : false);
// Что уходит серверу (adm=1|0): может ли эта машина обновиться по команде — сама или заданием.
const CAN_ELEVATE = canUpdateOnCommand(IS_ADMIN, UPDATE_PLAN === 'task');

// Просит Windows выполнить задание обновления сейчас. Оно проверит версию на сервере, поставит
// новую и само откроет «Искру» обратно; если версия уже свежая — ничего не произойдёт.
function runSystemUpdater() {
  return new Promise((resolve) => {
    if (process.platform === 'linux') {
      fs.writeFile(LINUX_UPDATE_REQUEST, `${Date.now()}\n`, (err) => resolve(!err));
      return;
    }
    require('child_process').execFile(path.join(SYSTEM32, 'schtasks.exe'), ['/Run', '/TN', UPDATE_TASK],
      { timeout: 20000, windowsHide: true }, (err) => resolve(!err));
  });
}

ipcMain.on('get-static-info', (event) => {
  event.returnValue = { hostname: require('os').hostname(), appVersion: app.getVersion(), buildTrack: BUILD_TRACK, canElevate: CAN_ELEVATE };
});

// GPU/аппаратное ускорение Chromium на Windows 7 нестабильно (устаревшие/неполные драйверы DirectX,
// не рассчитанные на современный Chromium) и регулярно приводит к падениям с "unknown software
// exception (0x80000003)" — особенно на выключении/перезагрузке ПК, когда драйвер экрана начинает
// завершаться прямо посреди работы GPU-процесса. Более ранняя попытка (перехват WM_QUERYENDSESSION,
// см. createRoster ниже) решала только одну из возможных причин этого краша — сам краш у части
// пользователей остался, так что отключаем GPU-ускорение вовсе, но ТОЛЬКО на Windows 7 (ядро "6.1" —
// см. таблицу версий https://learn.microsoft.com/windows/win32/sysinfo/operating-system-version):
// на более новых Windows графика стабильна, отключать её там смысла нет, только потеряем плавность
// CSS-анимаций. Обязательно ДО app.whenReady()/создания любого окна — иначе не подействует.
if (process.platform === 'win32' && require('os').release().startsWith('6.1')) {
  app.disableHardwareAcceleration();
}

// ---------- Экономный режим ----------
// Часть машин заметно слабее прочих, и на них клиент временами ощутимо грузит
// систему. Режим включается машинной политикой (lowResourceMode в
// C:\ProgramData\Iskra\config.json) — то есть централизованно, на конкретные
// ПК, — и делает три вещи: снимает аппаратное ускорение (на слабой графике оно
// стоит дороже, чем даёт), отдаёт фоновым окнам меньше времени и разрежает
// собственные таймеры клиента.
//
// Читаем ДО app.whenReady(): переключатели Chromium после старта не действуют.
// Файл политики разбирается ниже, а здесь нужен только один флаг, поэтому
// достаём его отдельным дешёвым чтением — дублирование мелкое и сознательное.
function readLowResourceFlag() {
  const file = process.platform === 'win32'
    ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'Iskra', 'config.json')
    : '/etc/iskra/config.json';
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).lowResourceMode === true; }
  catch { return false; }
}
const LOW_RESOURCE = readLowResourceFlag();
if (LOW_RESOURCE) {
  app.disableHardwareAcceleration();
  // Фоновым окнам — меньше процессорного времени. Оба переключателя штатные
  // для Chromium и на переднем плане ничего не замедляют.
  app.commandLine.appendSwitch('enable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('renderer-process-limit', '2');
}

// ---------- Локальный лог клиента ----------
// Ошибки ВНУТРИ окон (JS-исключения, unhandledrejection) рендереры сами отправляют на сервер
// (см. installErrorReporting в ui-kit.js/preload.js) — так их видно централизованно, не выезжая к
// сотруднику. Но если упал сам рендерер целиком ('render-process-gone' ниже) или неперехваченное
// исключение случилось в ГЛАВНОМ процессе — слать уже некому и нечем, единственное, что остаётся —
// записать на диск самого пользователя, чтобы при разборе инцидента можно было попросить этот файл.
const LOG_PATH = path.join(app.getPath('userData'), 'client.log');
// level — насколько это серьёзно. По умолчанию ERROR, потому что подавляющее большинство вызовов
// здесь — про настоящие сбои. Но не всё: «на сервере ещё нет файлов обновления» — обычное состояние
// до первого выпуска, и помечать это ошибкой значит каждый день засыпать журнал одинаковыми
// красными строками с каждой машины (проверка идёт при каждом запуске приложения).
function logLocal(event, meta = {}, level = 'ERROR') {
  fs.appendFile(LOG_PATH, `${new Date().toISOString()} [${level}] [${event}] ${JSON.stringify(meta)}\n`, () => {});
  // ...и заодно на сервер, чтобы это было видно в разделе "Логи" веб-панели. Раньше события
  // главного процесса (сбои обновления, падения окон) оставались только здесь, на машине
  // сотрудника, — добраться до них можно было, лишь придя к человеку за компьютер.
  // Отправляет ростер: токен для обращения к серверу есть только у него. Через try, потому что
  // logLocal вызывается в том числе из обработчика неперехваченных исключений — он может
  // сработать раньше, чем появится само окно ростера.
  try { sendToWindow(rosterWin, 'report-to-server', { kind: event, meta, level }); } catch { /* окна ещё/уже нет */ }
}
process.on('uncaughtException', (err) => {
  logLocal('main_uncaught_exception', { message: err.message, stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  logLocal('main_unhandled_rejection', { reason: reason instanceof Error ? reason.stack : String(reason) });
});

// ---------- Машинная политика (рычаг администратора на все ПК разом) ----------
// Файл C:\ProgramData\Iskra\config.json раздаётся групповыми политиками так же, как всё остальное
// в домене, — то есть НЕ через наш сервер. Это принципиально: если сервер недоступен или его
// сертификат перестал приниматься, обычные каналы (автообновление, панель) не работают, а этот
// продолжает. Одним действием в GPO можно перевести все машины на другой адрес, доложить корневой
// сертификат или, в крайнем случае, разрешить работу без шифрования.
//
// Политика ПЕРЕКРЫВАЕТ пользовательские настройки (settings.json) — в этом и смысл политики:
// сотрудник не должен иметь возможности отменить её локально, а администратор не должен обходить
// сто рабочих мест.
//
// ДВЕ ПОДСЕТИ, ОДИН АДРЕС. Домена два — rosstat.local (10.148.12.0/22) и in.local
// (192.168.254.0/23), — но сервер один и имя у него одно: p48-srv-adm01.rosstat.local. В in.local
// заведена запись на этот же адрес и маршрут через шлюз, который его знает, поэтому клиенты обеих
// подсетей ходят по одному имени, а сертификат и удостоверяющий центр у нас одни. Корень УЦ
// раздаётся групповыми политиками в оба домена и берётся из хранилища Windows, так что serverUrl
// в этой политике нужен не для «своего имени домена», а как обычный рычаг: сменить адрес сервера
// на всех машинах разом, не пересобирая .exe.
//
// Права на папку: в самой ProgramData обычные пользователи могут СОЗДАВАТЬ файлы, и до 1.1.33 папка
// Iskra это наследовала — свой config.json мог положить кто угодно (найдено 2026-10-26). Теперь
// установщик закрывает папку (только система и администраторы, пользователям — чтение), а сценарии с
// правами администратора (iskra-update.ps1, install-uvnc.ps1) не верят файлу, владелец которого — не
// система и не администраторы, и откладывают его в сторону.
const MACHINE_POLICY_PATH = process.platform === 'win32'
  ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'Iskra', 'config.json')
  : '/etc/iskra/config.json';

// Разбор — в policy.js (там же про метку BOM, из-за которой политика раньше молча не действовала).
// Файл есть, но прочитать нельзя — пишем в журнал: иначе администратор видел бы только, что
// клиенты «почему-то» идут на адрес из сборки.
function readMachinePolicy() {
  let raw = null;
  try { raw = fs.readFileSync(MACHINE_POLICY_PATH, 'utf8'); } catch { /* файла нет — обычное дело */ }
  const { policy, error } = parseMachinePolicy(raw, (f) => fs.readFileSync(f, 'utf8'), MACHINE_POLICY_PATH);
  if (error) logLocal('machine_policy_invalid', { file: MACHINE_POLICY_PATH, error }, 'WARN');
  return policy;
}

const machinePolicy = readMachinePolicy();

// Доверие настраиваем здесь, а не выше по файлу: нужны и logLocal, и уже прочитанная политика.
trustOrganizationCa();

if (machinePolicy.serverUrl) {
  logLocal('machine_policy_server_url', { url: machinePolicy.serverUrl, from: machinePolicy.source }, 'INFO');
}

const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');

const DEFAULT_SETTINGS = {
  notifications: true,       // всплывающие уведомления Windows о сообщениях и объявлениях (выкл. — только мигание кнопки и счётчик)
  // Значения по умолчанию — то, что сотрудник видит при первой установке. Уже сохранённые
  // настройки они не меняют: settings.json хранит все значения целиком.
  openChatOnMessage: true,   // открывать окно чата при новом сообщении (вместо/вместе с уведомлением)
  rememberWindowSize: true,  // запоминать размер окон между запусками
  alwaysOnTop: false,        // держать окна поверх остальных (при установке выключено)
  hideNameInMessages: true,  // не повторять имя собеседника в каждом сообщении личного чата (по умолчанию включено)
  theme: 'light',            // 'dark' | 'light'
  accent: 'azure',           // цвет кнопок, отметок и герба: 'ember' | 'garnet' | 'pink' | 'gold' | 'jade' | 'azure' | 'violet'
  downloadPath: null,        // папка для сохранения файлов по умолчанию (null = каждый раз спрашивать)
  idleThresholdMinutes: 15,  // сколько минут без активности мыши/клавиатуры -> статус "Отошёл"
  uiScale: 1,                // масштаб всего интерфейса (1 = 100%, текущий размер как есть) — см. applyUiScale
  rosterSize: null,
  chatSize: null,
  broadcastSize: null,
  serverUrlOverride: null,   // переопределяет SERVER_URL из config.js без пересборки — см. Ctrl+S на экране входа
  autoUpdate: true,          // сама качать вышедшие обновления (ставятся при выходе) — см. setupUpdater
  autoStart: true,           // запускаться при входе в Windows — см. applyAutoStart
  startMinimized: true,      // запущенная сама (вход в Windows, после обновления) — сразу в трей, без окна; см. LAUNCHED_AUTOMATICALLY
  singleOpenDept: true,      // в списке все отделы свёрнуты, открыт только один — см. renderer/depts.js.
                             // Включено по умолчанию; ключ новый, поэтому включится и у тех, кто уже пользуется клиентом
  lastSeenVersion: null,     // версия на предыдущем запуске — чтобы показать "обновлено до X" один раз после установки
};

// Приложение раньше называлось mini-messenger-desktop, и папка с настройками была своя на это имя.
// После переименования в «Искру» Electron стал класть данные в другую папку — переносим настройки
// один раз, чтобы у людей не сбросился, в частности, адрес сервера, заданный вручную по Ctrl+S.
// Токен входа сюда не попадает (он в localStorage окна, а его так просто не перенести) — один раз
// придётся войти заново, это ожидаемо и происходит однократно.
const LEGACY_APP_DIR = 'mini-messenger-desktop';
function migrateLegacySettings() {
  if (fs.existsSync(SETTINGS_PATH)) return;
  const legacy = path.join(app.getPath('appData'), LEGACY_APP_DIR, 'settings.json');
  try {
    if (!fs.existsSync(legacy)) return;
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.copyFileSync(legacy, SETTINGS_PATH);
  } catch { /* не перенеслось — приложение просто запустится с настройками по умолчанию */ }
}

function loadSettings() {
  migrateLegacySettings();
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) }; }
  catch { return { ...DEFAULT_SETTINGS }; }
}
function saveSettings() {
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings)); } catch { /* не критично */ }
}
let settings = loadSettings();

// ---------- Запуск при входе в Windows ----------
// Запись в автозагрузке — у каждого пользователя своя (HKCU\...\Run), хотя приложение стоит одно на
// весь компьютер: за ним работают сменами, и настройка «запускать или нет» у каждого должна быть
// своей. По умолчанию включено, поэтому запись появляется при первом же запуске под этой учёткой.
// Выставляем при каждом старте, а не только при смене настройки: у тех, кто поставил «Искру» до
// появления настройки, записи ещё нет, а в settings.json нет и ключа — значит, действует умолчание.
// Только в собранном приложении: при запуске из исходников в автозагрузку попал бы голый electron.exe.
// --hidden — «запущена сама, а не человеком»: так её запускают автозагрузка Windows (args ниже) и
// задание IskraRelaunch после обновления. С включённой настройкой «Запускать свёрнутой» окно со
// списком тогда не открывается: «Искра» ждёт в трее, а сообщения и объявления приходят как обычно —
// уведомлением или окном чата. Ярлык человек запускает без ключа — и окно открывается.
const LAUNCHED_AUTOMATICALLY = process.argv.includes('--hidden');

// Linux (Fly и любой рабочий стол по XDG): автозагрузка — файл .desktop в ~/.config/autostart.
// setLoginItemSettings Electron на Linux не поддерживает. Путь — от XDG_CONFIG_HOME, как у всех.
function applyLinuxAutoStart() {
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(require('os').homedir(), '.config'), 'autostart');
  const file = path.join(dir, 'ru.lipetskstat.iskra.desktop');
  try {
    if (!settings.autoStart) { fs.rmSync(file, { force: true }); return; }
    const text = ['[Desktop Entry]', 'Type=Application', 'Name=Искра', 'Comment=Мессенджер Липецкстата',
      `Exec="${process.execPath}" --hidden`, 'Icon=iskra', // значок пакет кладёт в /usr/share/icons/hicolor под именем программы
      'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n');
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch { /* ещё нет */ }
    if (old === text) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text);
  } catch (err) {
    logLocal('autostart_failed', { message: String((err && err.message) || err) });
  }
}

function applyAutoStart() {
  if (!app.isPackaged) return;
  if (process.platform === 'linux') { applyLinuxAutoStart(); return; }
  if (process.platform !== 'win32') return;
  try {
    app.setLoginItemSettings({ openAtLogin: !!settings.autoStart, path: process.execPath, args: ['--hidden'] });
  } catch (err) {
    logLocal('autostart_failed', { message: String((err && err.message) || err) });
  }
}

// Единственное место, где решается, куда клиент подключается. Порядок приоритета:
//   1) машинная политика — раздаётся администратором через GPO, перекрывает всё;
//   2) локальное переопределение (Ctrl+S на экране входа) — на одну машину;
//   3) адрес, зашитый в config.js при сборке.
// Раньше это выражение было продублировано в четырёх местах, и добавить политику означало не
// забыть ни одно из них.
function effectiveServerUrl() {
  // Адрес из политики принимается как есть: это осознанное решение администратора, в том числе
  // и переход на http, когда надо срочно восстановить работу.
  if (machinePolicy.serverUrl) return machinePolicy.serverUrl;

  // А вот локальную настройку проверяем. settings.json лежит в профиле пользователя и доступен
  // ему на запись — то есть подменить адрес может и сам сотрудник, и что угодно, запущенное от
  // его имени. Молча уехать с https на http по такой настройке нельзя: соединение стало бы
  // открытым, а выглядело бы всё исправно. Разрешаем такой перевод только явной политикой.
  const local = settings.serverUrlOverride;
  if (local) {
    const downgrade = /^http:\/\//i.test(local) && /^https:\/\//i.test(String(SERVER_URL));
    if (downgrade && !machinePolicy.allowInsecureHttp) {
      logLocal('insecure_override_rejected', { attempted: local }, 'WARN');
      return SERVER_URL;
    }
    return local;
  }
  return SERVER_URL;
}

let rosterWin = null;
let tray = null;
let isQuitting = false;
const namedWins = new Map(); // "type:id" -> BrowserWindow (чаты, рассылки)

// ---------- Непрочитанные — только в памяти на время работы приложения ----------
// Источник истины один — главный процесс: у него уже есть вся нужная информация (какое окно сейчас
// открыто/сфокусировано) в notify() ниже, откуда и вызывается markUnread. Ростер получает состояние
// через unread-state (пуш при изменении) и get-unread-state (разовый запрос при своём старте — вдруг
// что-то пришло, пока он ещё не был готов слушать пуши). Считаем именно количество (не просто факт
// непрочитанного) — в ростере это индикатор-счётчик, а не точка.
const unreadDms = new Map(); // userId -> count
const unreadRooms = new Map(); // 'group:<id>' -> count (группы; общая комната не считается)
let unreadBroadcastCount = 0;

function unreadStatePayload() {
  return { dms: Object.fromEntries(unreadDms), rooms: Object.fromEntries(unreadRooms), broadcast: unreadBroadcastCount };
}
function broadcastUnreadState() {
  sendToWindow(rosterWin, 'unread-state', unreadStatePayload());
  // Список свёрнут в трей — значков в нём не видно; число непрочитанных хотя бы в подсказке значка.
  const total = [...unreadDms.values(), ...unreadRooms.values()].reduce((a, b) => a + b, 0) + unreadBroadcastCount;
  if (tray && !tray.isDestroyed()) tray.setToolTip(total ? `Искра — непрочитанных: ${total}` : 'Искра');
}
// Окно с новым сообщением не в фокусе (Windows не даёт фоновой программе выйти поверх чужого окна,
// либо окно свёрнуто) — его кнопка на панели задач мигает, пока в окно не зайдут.
function callAttention(win) {
  if (!win || win.isDestroyed() || win.isFocused()) return;
  const flash = () => { if (!win.isDestroyed() && !win.isFocused()) win.flashFrame(true); };
  if (win.isVisible() || win.isMinimized()) flash(); else win.once('show', () => setTimeout(flash, 300));
  if (win.attentionHooked) return;
  win.attentionHooked = true;
  win.on('focus', () => { if (!win.isDestroyed()) win.flashFrame(false); });
}
function markUnread(openPayload) {
  if (!openPayload) return;
  if (openPayload.file === 'broadcast.html') unreadBroadcastCount += 1;
  else if (openPayload.type === 'dm') unreadDms.set(openPayload.id, (unreadDms.get(openPayload.id) || 0) + 1);
  // Группа — счётчик в её строке (с 1.1.35); общая комната ('general') — пункта в списке нет, пропускаем.
  else if (openPayload.type === 'room' && /^group:\d+$/.test(String(openPayload.id))) unreadRooms.set(openPayload.id, (unreadRooms.get(openPayload.id) || 0) + 1);
  broadcastUnreadState();
}
// Открытие/фокус окна = прочитано. Вызывается и для уже открытого окна (существующая ветка
// createWindow), и для только что созданного, и при возврате фокуса на уже открытое later (см.
// 'focus' в createWindow) — новое сообщение могло прийти, пока окно было открыто, но не в фокусе.
function clearUnreadForWindow(file, payload) {
  let changed = false;
  if (file === 'broadcast.html') { changed = unreadBroadcastCount > 0; unreadBroadcastCount = 0; }
  else if (payload?.type === 'dm') changed = unreadDms.delete(payload.id);
  else if (payload?.type === 'room') changed = unreadRooms.delete(payload.id);
  if (changed) broadcastUnreadState();
}

function allWindows() {
  return [rosterWin, ...namedWins.values()].filter((w) => w && !w.isDestroyed());
}

// Отправка в окно всегда через это, а не через win.webContents.send() напрямую. Окно может быть
// формально живым (win.isDestroyed() === false), но его процесс-рендерер уже мёртвым — например,
// в момент завершения сеанса Windows, когда рендереры гасятся раньше главного процесса. Посылка
// IPC в уже погибший рендерер — как раз один из способов словить CHECK-фейл внутри Chromium,
// который наружу выглядит как "unknown software exception (0x80000003)".
function sendToWindow(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return;
  try { wc.send(channel, payload); } catch { /* окно умирает прямо сейчас — терять тут нечего */ }
}

function debounce(fn, ms) {
  let timer;
  const wrapped = (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

// Раньше запоминался только размер, не позиция — окно каждый раз пересоздавалось там, где Electron
// сам решит (обычно по центру экрана), а не там, где его оставил пользователь.
const pendingPersisters = new Set(); // см. beginShutdown — отменяем отложенные записи на диск
function attachSizePersistence(win, key) {
  const persist = debounce(() => {
    if (isQuitting) return; // при завершении сеанса Windows сама двигает/сворачивает окна — не пишем
    if (!settings.rememberWindowSize) return;
    // Свёрнутое, развёрнутое на весь экран или скрытое окно не запоминаем: у свёрнутого Windows
    // отдаёт координаты -32000, а «во весь экран» — не размер, который человек выбирал: развернул
    // чат, закрыл — и все следующие чаты открывались обычным окном размером во весь экран.
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || !win.isVisible()) return;
    const { width, height, x, y } = win.getBounds();
    settings[key] = { width, height, x, y };
    saveSettings();
  }, 600);
  pendingPersisters.add(persist);
  win.on('resize', persist);
  win.on('move', persist);
  win.on('closed', () => pendingPersisters.delete(persist));
}

// Сохранённая позиция могла остаться от монитора, который сейчас отключён (ноутбук унесли от
// докстанции, второй монитор выключен и т.п.) — тогда окно открылось бы за пределами видимой
// области и стало бы недоступно. Восстанавливаем позицию, только если она хотя бы частично
// попадает в рабочую область какого-нибудь из подключённых сейчас мониторов.
function clampToVisibleArea(x, y, width, height) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const fits = screen.getAllDisplays().some((d) => {
    const b = d.workArea;
    return x < b.x + b.width && x + width > b.x && y < b.y + b.height && y + height > b.y;
  });
  return fits ? { x, y } : null;
}

// Кнопка "развернуть" в шапке должна показывать актуальную иконку (квадрат / два квадрата),
// в том числе если окно развернули не кнопкой, а системным способом (Win+Стрелка вверх и т.п.)
function attachWindowStateEvents(win) {
  const send = () => sendToWindow(win, 'window-state', { maximized: win.isMaximized() });
  win.on('maximize', send);
  win.on('unmaximize', send);
}

// ---------- Завершение сеанса Windows (выключение/перезагрузка/выход из системы) ----------
// История вопроса: у ростера обработчик 'close' в норме отменяет закрытие (preventDefault) и прячет
// окно в трей. Во время реального выключения ПК такой "отказ закрываться" сбивает штатную
// последовательность завершения Chromium и роняет процесс с 0x80000003 (см. electron#34311).
// Первые версии фикса вешали hookWindowMessage(WM_QUERYENDSESSION/WM_ENDSESSION) и прямо ВНУТРИ
// этого обработчика звали win.destroy() + app.quit(). Краш стал реже, но не ушёл совсем — и вот
// почему:
//
//  1. Колбэк hookWindowMessage выполняется СИНХРОННО внутри оконной процедуры, пока Windows ждёт
//     возврата из неё. Уничтожать окно (и тем более гасить всё приложение) прямо там — значит
//     сносить нативное окно изнутри его же обработчика сообщений. Это ре-энтрантность, на которой
//     Chromium штатно срабатывает своим CHECK(), а CHECK — это int3, то есть ровно 0x80000003.
//     Отсюда и ощущение, что приложение "ждёт, пока какой-то процесс сам себя закроет": очередь
//     сообщений действительно заблокирована внутри WndProc, пока там крутится вся эта уборка.
//  2. Обработчик на окнах чата (в отличие от ростера) не имел защиты от повторного входа, а
//     WM_QUERYENDSESSION/WM_ENDSESSION Windows шлёт КАЖДОМУ окну отдельно. При трёх открытых окнах
//     это до шести перекрывающихся app.quit() вперемешку с destroy().
//  3. app.quit() запускает длинный асинхронный каскад (before-quit → закрытие каждого окна →
//     window-all-closed → will-quit). На слабом железе он просто не укладывается в отведённое
//     Windows время до принудительного завершения — поэтому на медленных ПК краш и заметнее.
//
// Теперь: в самой оконной процедуре делаем ТОЛЬКО одно — синхронно снимаем вето на закрытие
// (isQuitting = true), это дёшево и безопасно. Всё остальное уносим из WndProc через setImmediate,
// то есть в обычный виток цикла событий, когда Windows уже получила возврат из обработчика.
//
// Важно, что теперь корректность НЕ зависит от того, успеет ли отложенная уборка: даже если Windows
// прибьёт процесс раньше, чем сработает setImmediate, вето уже снято — и штатное завершение
// Chromium (то самое, которое ломал preventDefault) отработает само. Отложенный beginShutdown —
// это быстрый предсказуемый путь выхода, а не обязательное условие. Раньше было наоборот: вся
// надежда была на уборку, выполняемую в самом опасном для этого месте.
//
// hookWindowMessage — единственный доступный тут механизм: события app 'session-end' в Electron нет
// (в списке событий app его не существует), а powerMonitor 'shutdown' работает только на Linux/macOS.
let idleTimer = null;
let shutdownStarted = false;

// Оборванный WebSocket каждое окно переподключает по таймеру и через 5с показывает модалку
// "соединение потеряно". При завершении работы это лишнее: сокеты и DOM-узлы создаются ровно
// тогда, когда приложение уже разбирают, а модалка успевает мигнуть поверх экрана выключения.
// Работает это в первую очередь на обычном выходе (before-quit → app.quit()), где у рендереров
// есть время обработать IPC. На пути beginShutdown() сразу за этим идёт синхронный app.exit(0),
// так что сигнал скорее всего не успеет дойти — вызов там оставлен как дешёвая подстраховка на
// случай, если выход по какой-то причине затянется.
function stopRendererReconnects() {
  for (const win of allWindows()) sendToWindow(win, 'app-shutting-down');
}

function beginShutdown() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  isQuitting = true;

  // Ничего больше не должно трогать рендереры и диск, пока мы разбираем приложение по частям.
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
  for (const persist of pendingPersisters) persist.cancel();
  pendingPersisters.clear();

  stopRendererReconnects(); // здесь — только как подстраховка, см. комментарий у самой функции

  if (tray) { try { tray.destroy(); } catch { /* уже снят системой */ } tray = null; }
  // destroy(), а не close(): не эмитит 'close' (а значит, и вето из обработчика ростера не сработает)
  // и не ждёт beforeunload/unload страницы.
  for (const win of allWindows()) { try { win.destroy(); } catch { /* уже уничтожено */ } }

  // app.exit(), а не app.quit(): нам нужен предсказуемо быстрый выход, а не асинхронный каскад,
  // в который слабый ПК не успевает уложиться (см. п.3 выше). Всё, что нужно было сохранить,
  // сохраняется синхронно в момент изменения настроек.
  app.exit(0);
}

// Единственное, что делаем прямо в оконной процедуре — снимаем вето. Уборку откладываем.
function hookSessionEnd(win) {
  if (process.platform !== 'win32') return;
  const onSessionEnding = () => {
    isQuitting = true; // синхронно и дёшево: с этого момента 'close' больше не отменяется
    // Скачанное обновление при выключении НЕ ставим. Выход здесь — app.exit(0) или штатное завершение
    // Chromium, и оба дают событие quit с кодом 0, а по нему electron-updater запускает установщик
    // (autoInstallOnAppQuit). Windows снимает его посреди работы: прежние файлы установщик уже удалил,
    // новые разложил не все — в Program Files остаётся пол-«Искры» без программы, и она больше не
    // запускается и не обновляется (журнал updater.log: «no program exe», 2026-10-22, Windows 7).
    // Тоже синхронно: Windows может снять процесс раньше, чем дойдёт до beginShutdown. Версию
    // поставит задание Iskra\Update или следующий обычный выход из «Искры».
    if (app.isPackaged) autoUpdater.autoInstallOnAppQuit = false;
    setImmediate(beginShutdown);
  };
  win.hookWindowMessage(0x0011, onSessionEnding); // WM_QUERYENDSESSION — приходит первым
  win.hookWindowMessage(0x0016, onSessionEnding); // WM_ENDSESSION — подстраховка
}

// Ключ в settings.json для запоминания размера окна — свой на каждый тип окна (чат, рассылки),
// не только на чат, как было раньше.
// Окно объявлений по умолчанию — 574×423 (так настроил пользователь 2026-10-08; было 420×520).
// Чат — такой же (решение 2026-10-14; было 380×520): у сотрудников он открывался узким.
const BROADCAST_DEFAULT_SIZE = { width: 574, height: 423, minWidth: 360, minHeight: 400 };
const CHAT_DEFAULT_SIZE = { width: 574, height: 423 };

function sizeKeyForFile(file) {
  const map = { 'chat.html': 'chatSize', 'broadcast.html': 'broadcastSize' };
  return map[file] || null;
}

// Окно, открытое самим человеком (двойной щелчок, меню, щелчок по уведомлению), должно сразу
// стать активным, а курсор — стоять в поле ввода: иначе начатая фраза уходила в никуда, пока не
// щёлкнешь по окну (жалоба 2026-10-14). Окна, которые открываются сами по новому сообщению
// (настройка «Открывать чат при новом сообщении»), так не делаем — они не должны выхватывать
// клавиатуру у человека, который печатает в другой программе.
function activateWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.focus();
}

// Сколько окно чата ждёт свою переписку, прежде чем показаться пустым (см. createWindow ниже).
const CHAT_CONTENT_WAIT_MS = { auto: 3000, clicked: 700 };
// webContents.id → «переписка на месте»: окно сообщает это само (content-ready).
const windowContentReady = new Map();
ipcMain.on('content-ready', (event) => {
  const done = windowContentReady.get(event.sender.id);
  if (!done) return;
  windowContentReady.delete(event.sender.id);
  done();
});

function createWindow(key, file, payload, size, { activate = false } = {}) {
  const existing = namedWins.get(key);
  if (existing && !existing.isDestroyed()) {
    if (activate) activateWindow(existing);
    else existing.show(); // show() и так фокусирует — на случай, если окно почему-то было скрыто
    clearUnreadForWindow(file, payload);
    return existing;
  }
  if (!size && file === 'chat.html') size = CHAT_DEFAULT_SIZE;
  const sizeKey = sizeKeyForFile(file);
  const saved = sizeKey && settings.rememberWindowSize ? settings[sizeKey] : null;
  const width = saved?.width || size?.width || 380;
  const height = saved?.height || size?.height || 520;
  let pos = clampToVisibleArea(saved?.x, saved?.y, width, height);
  // Чаты не ложатся ровно друг на друга: если на месте нового окна уже стоит открытое — лесенкой
  // (см. window-place.js). Без запомненного места считаем центр сами: Windows поставила бы туда же,
  // но тогда не с чем было бы сравнивать. Свёрнутые и спрятанные окна места не занимают.
  if (file === 'chat.html') {
    const display = pos ? screen.getDisplayMatching({ ...pos, width, height }) : screen.getPrimaryDisplay();
    const occupied = [...namedWins.values()]
      .filter((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized())
      .map((w) => w.getBounds());
    pos = cascadePosition(pos || centerIn(display.workArea, { width, height }), { width, height }, occupied, display.workArea);
  }
  const win = new BrowserWindow({
    width, height, ...(pos || {}),
    minWidth: size?.minWidth || 300,
    minHeight: size?.minHeight || 360,
    frame: false,
    show: false, // показываем только после ready-to-show — иначе видно, как окно дёргается/дорисовывается
    icon: APP_ICON_PATH,
    backgroundColor: settings.theme === 'light' ? '#f4f1ec' : '#121110',
    alwaysOnTop: settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true, // preload получает имя ПК и версию у главного процесса (get-static-info)
    },
  });
  // setZoomFactor ДО навигации не работает — Chromium сбрасывает зум при переходе на новую страницу,
  // так что окно, открытое ПОСЛЕ смены масштаба в настройках, всё равно появлялось со старым (пока
  // само окно не открывали, set-settings не успевал до него докричаться). Применяем уже после
  // загрузки страницы (did-finish-load), а не сразу после создания BrowserWindow.
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(settings.uiScale || 1));
  const qs = new URLSearchParams(payload).toString();
  win.loadFile(path.join(__dirname, 'renderer', file), { search: qs });
  // Окно чата показываем, когда в нём уже есть переписка, а не на первом кадре (ready-to-show):
  // историю окно запрашивает у сервера только после загрузки страницы, и окно, открывшееся само по
  // новому сообщению, с секунду стояло пустым — сообщение «догоняло» его (жалоба пользователя
  // 2026-11-19). Ждём сигнала окна (content-ready, см. loadHistory в chat.js), но не дольше
  // CHAT_CONTENT_WAIT_MS: нет связи или сервер долго думает — окно всё равно появится. Открытое
  // щелчком ждёт меньше: человек нажал и смотрит, пустое окно ему лучше, чем «ничего не происходит».
  let painted = false;
  let contentReady = file !== 'chat.html';
  let shown = false;
  const reveal = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    if (activate) activateWindow(win); else win.show();
  };
  const revealIfReady = () => { if (painted && contentReady) reveal(); };
  const wcId = win.webContents.id;
  if (!contentReady) {
    windowContentReady.set(wcId, () => { contentReady = true; revealIfReady(); });
    win.once('closed', () => windowContentReady.delete(wcId));
  }
  win.once('ready-to-show', () => {
    painted = true;
    revealIfReady();
    if (!contentReady) setTimeout(reveal, activate ? CHAT_CONTENT_WAIT_MS.clicked : CHAT_CONTENT_WAIT_MS.auto);
  });
  // Имя для журнала берём из файла страницы: переменной с типом окна здесь нет,
  // а администратору по логу нужно понимать, что именно зависло.
  watchWindowHangs(win, file.includes('chat') ? 'чат' : file.includes('broadcast') ? 'рассылка' : file);
  // Перехват нужен на КАЖДОМ окне, а не только на ростере: Windows шлёт WM_QUERYENDSESSION/
  // WM_ENDSESSION каждому окну напрямую и независимо. Само окно себя больше не уничтожает —
  // всё делает общий beginShutdown() (см. hookSessionEnd), поэтому N открытых окон дают один
  // проход уборки, а не N перекрывающихся.
  hookSessionEnd(win);
  // Пользователь мог вернуться к уже открытому, но не сфокусированному окну (Alt+Tab, клик по
  // панели задач) без повторного клика по контакту/значку в ростере — это тоже прочтение.
  win.on('focus', () => clearUnreadForWindow(file, payload));
  namedWins.set(key, win);
  win.on('closed', () => namedWins.delete(key));
  attachWindowStateEvents(win);
  if (sizeKey) attachSizePersistence(win, sizeKey);
  clearUnreadForWindow(file, payload);
  return win;
}

// Первое открытие ростера (размер не сохранён или «Запоминать размер окон» выключено): прижат к правому
// краю основного экрана во всю высоту рабочей области (над панелью задач), шириной 340 — так его настроил
// пользователь 2026-10-08. Не точные координаты его экрана, а «правый край, вся высота» — на любом мониторе.
const ROSTER_DEFAULT_WIDTH = 340;
function rosterDefaultBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { width: ROSTER_DEFAULT_WIDTH, height: wa.height, x: wa.x + wa.width - ROSTER_DEFAULT_WIDTH, y: wa.y };
}

function createRoster() {
  const saved = settings.rememberWindowSize ? settings.rosterSize : null;
  const def = rosterDefaultBounds();
  const width = saved?.width || def.width;
  const height = saved?.height || def.height;
  const pos = saved ? clampToVisibleArea(saved.x, saved.y, width, height) : { x: def.x, y: def.y };
  rosterWin = new BrowserWindow({
    width, height, ...(pos || {}),
    minWidth: 260,
    minHeight: 420,
    frame: false,
    show: false, // показываем только после ready-to-show — иначе видно, как окно дёргается/дорисовывается
    icon: APP_ICON_PATH,
    backgroundColor: settings.theme === 'light' ? '#f4f1ec' : '#121110',
    alwaysOnTop: settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  // См. комментарий в createWindow() — setZoomFactor до навигации не переживает загрузку страницы.
  rosterWin.webContents.on('did-finish-load', () => rosterWin.webContents.setZoomFactor(settings.uiScale || 1));
  rosterWin.loadFile(path.join(__dirname, 'renderer', 'roster.html'));
  // Запущена сама и настройка «Запускать свёрнутой» включена — окна не показываем, сидим в трее.
  // Если вход ещё не выполнен, окно всё равно покажет сам список (window-action 'show'): иначе
  // человек не узнал бы, что надо войти.
  rosterWin.once('ready-to-show', () => { if (!(LAUNCHED_AUTOMATICALLY && settings.startMinimized)) rosterWin.show(); });
  watchWindowHangs(rosterWin, 'список сотрудников');
  attachSizePersistence(rosterWin, 'rosterSize');
  attachWindowStateEvents(rosterWin);

  hookSessionEnd(rosterWin);

  // Не закрываем насовсем — сворачиваем в трей, чтобы приложение продолжало получать сообщения.
  // Именно это вето (preventDefault) и ломало завершение сеанса Windows, пока его не научились
  // вовремя снимать — подробности в комментарии к beginShutdown() выше.
  rosterWin.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      rosterWin.hide();
    }
  });
}

// Постоянный идентификатор значка трея (GUID) — чтобы «призраки» не копились.
//
// Процесс, снятый принудительно (установка поверх работающего клиента, диспетчер задач, сбой),
// не успевает убрать свой значок, и Windows держит его, пока над ним не проведут мышью. Без
// идентификатора каждый новый запуск добавлял значок рядом с «призраком» — их набиралось по
// нескольку. С GUID Windows считает значок тем же самым, и новый запуск занимает место старого.
// Проверено на ПК 2026-09-30: три запуска с принудительным снятием между ними — было два лишних
// значка, стало ни одного. Корректный выход и так убирает значок (tray.destroy в will-quit).
//
// У неподписанной программы Windows привязывает GUID к пути exe: тот же GUID из другой папки
// значок не создаст. Поэтому GUID выводится из пути — в одной папке он всегда один и тот же, в
// другой (установка с /D=) свой. Только собранное приложение на Windows: при разработке exe —
// electron.exe из node_modules, и занимать под него идентификатор незачем.
function trayGuid() {
  if (process.platform !== 'win32' || !app.isPackaged) return undefined;
  const h = require('crypto').createHash('sha1').update('iskra-tray:' + process.execPath.toLowerCase()).digest('hex');
  // Вид 8-4-4-4-12 с версией 5 и вариантом RFC 4122 — чтобы это был правильный GUID.
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Значок трея — искра в цвете выбранного акцента, без фона (рисует tray-icon.js). Несколько
// размеров сразу: Windows сама берёт подходящий под масштаб экрана, и значок не мылится.
function starImage(color, sizes, opts) {
  try {
    const img = nativeImage.createEmpty();
    for (const [scaleFactor, size] of sizes) img.addRepresentation({ scaleFactor, width: size, height: size, buffer: starPng(color, size, opts) });
    return img;
  } catch (err) {
    logLocal('tray_icon_failed', { message: String((err && err.message) || err) }, 'WARN');
    return nativeImage.createEmpty();
  }
}
const trayImage = (accent) => starImage(accentColor(accent), TRAY_SIZES);


function createTray() {
  const iconPath = path.join(__dirname, 'tray-icon.ico');
  let icon = trayImage(settings.accent);
  // Нарисовать не вышло — прежний значок из файла: с любым значком лучше, чем без него.
  if (icon.isEmpty()) icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    // .ico декодируется через нативный декодер ОС — на Windows это штатно, но проверено вживую:
    // на Linux (например, при разработке не с Windows) nativeImage отдаёт пустое изображение молча,
    // без исключения. Без отдельного PNG трей остался бы совсем без иконки, а не с чуть похуже.
    icon = nativeImage.createFromPath(path.join(__dirname, 'tray-icon-fallback.png'));
  }
  if (icon.isEmpty()) {
    // Если видите это в консоли после сборки .exe — значит ни tray-icon.ico, ни tray-icon-fallback.png
    // не попали в установщик: проверьте поле "files" секции "build" в package.json
    console.warn('Иконка трея не найдена или пуста:', iconPath);
  }
  const guid = trayGuid();
  try { tray = guid ? new Tray(icon, guid) : new Tray(icon); } catch (err) {
    logLocal('tray_guid_failed', { message: String((err && err.message) || err) }, 'WARN');
    tray = new Tray(icon);
  }
  tray.setToolTip('Искра');
  const menu = Menu.buildFromTemplate([
    { label: 'Открыть', click: () => { rosterWin.show(); rosterWin.focus(); } },
    { type: 'separator' },
    { label: 'Выход', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => {
    if (rosterWin.isVisible()) rosterWin.focus(); else rosterWin.show();
  });
}

// Раз в 15 секунд проверяем реальное системное бездействие (мышь/клавиатура в любом приложении).
// Рассылаем ВСЕМ открытым окнам, а не только ростеру — у каждого окна чата своё собственное
// WebSocket-подключение к серверу, и если оно не сообщает свой статус, сервер считает его вечно
// "активным", а это перекрывает настоящий статус AFK от подключения ростера (баг, который был:
// статус "отошёл" не появлялся, пока открыто хотя бы одно окно чата).
// Внимание: в виртуальных машинах (VMware/VirtualBox/Hyper-V) интеграция мыши между хостом и гостем
// иногда сама генерирует события движения курсора даже без реальных действий пользователя — тогда
// Windows считает это "активностью", и AFK может не наступать. Это особенность ВМ, а не баг клиента;
// на физическом ПК определение бездействия использует стандартный Windows API (GetLastInputInfo) и
// работает корректно. Текущее время простоя показывается во всплывающей подсказке над своим статусом.
function currentIdleState() {
  const idleSeconds = powerMonitor.getSystemIdleTime();
  // Не дольше 30 минут — и для настройки, сохранённой ещё до этого предела (было до 240).
  const thresholdSeconds = Math.min(30, Math.max(1, Number(settings.idleThresholdMinutes) || 15)) * 60;
  return { state: idleSeconds >= thresholdSeconds ? 'idle' : 'active', idleSeconds };
}

// idleTimer объявлен рядом с beginShutdown() — при завершении работы интервал обязательно гасится:
// иначе очередной тик придётся ровно на момент, когда рендереры уже мертвы, а окна ещё нет, и
// попытка достучаться до них — один из путей к тому самому 0x80000003.
function startIdleWatch() {
  idleTimer = setInterval(() => {
    if (isQuitting) return;
    const payload = currentIdleState();
    for (const win of allWindows()) sendToWindow(win, 'idle-state', payload);
  }, 15000);
}

// Отправка файла на сервер из главного процесса, без внешних зависимостей (Electron 22 — это Node 16,
// глобального fetch там ещё нет). Файл идёт потоком с диска: раньше он целиком читался в память
// (readFileSync), а файл бывает до гигабайта. onProgress(отправлено байт) — для карточки «Загружается…»
// в окне чата; onRequest(req) — чтобы её кнопка «Отменить» могла оборвать запрос (req.destroy()).
function httpPostFile(urlStr, filePath, headers, { onProgress, onRequest } = {}) {
  return new Promise((resolve, reject) => {
    let size;
    try { size = fs.statSync(filePath).size; } catch (e) { reject(e); return; }
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': size },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        } else {
          let msg = `Сервер ответил ${res.statusCode}`;
          try { msg = JSON.parse(data).error || msg; } catch { /* тело не JSON — оставляем код ответа */ }
          reject(new Error(msg));
        }
      });
    });
    req.on('error', reject);
    if (onRequest) onRequest(req);
    const stream = fs.createReadStream(filePath);
    let sent = 0;
    stream.on('data', (chunk) => { sent += chunk.length; if (onProgress) onProgress(sent); });
    stream.on('error', (e) => { req.destroy(e); });
    stream.pipe(req);
  });
}

// Загрузки, идущие из главного процесса (номер → запрос): «Отменить» в окне чата обрывает свою.
const mainUploads = new Map();
let mainUploadSeq = 0;
ipcMain.on('cancel-upload', (event, n) => {
  const job = mainUploads.get(n);
  if (!job) return;
  job.cancelled = true;
  if (job.req) job.req.destroy(new Error('отменено'));
});

// Правила загрузки с сервера (GET /api/upload-rules, сервер 1.1.37+) — для проверки до отправки.
function fetchUploadRules(payload) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(`${payload.serverUrl}/api/upload-rules`); } catch { resolve(null); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Authorization: `Bearer ${payload.token}` }, timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(data) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function handleSendFile(payload) {
  const result = await dialog.showOpenDialog(rosterWin, { properties: ['openFile', 'multiSelections'] });
  if (result.canceled || !result.filePaths.length) return;
  const win = createWindow(`${payload.type}:${payload.id}`, 'chat.html', payload, undefined, { activate: true });
  const whenReady = () => new Promise((resolve) => {
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', resolve);
    else resolve();
  });
  await whenReady();
  // Ход загрузки — в окно чата, той же карточкой «Загружается…», что и у файлов, выбранных в самом
  // окне (см. showUploadBubble в chat.js): раньше файл грузился молча и появлялся спустя минуту.
  const picked = result.filePaths.map((p) => {
    let size = 0;
    try { size = fs.statSync(p).size; } catch { /* файла уже нет — ошибка будет при отправке */ }
    return { path: p, name: path.basename(p), size };
  });
  // Запрещённый тип и слишком большой файл — сказать сразу, до загрузки (renderer/upload-rules.js),
  // остальные отправить. Правил с сервера нет (старый сервер, нет связи) — решит сервер.
  const rules = await fetchUploadRules(payload);
  const refused = picked.map((f) => ({ f, why: UploadRules.problem(f, rules) })).filter((x) => x.why);
  const files = picked.filter((f) => !refused.some((x) => x.f === f));
  if (refused.length) {
    sendToWindow(win, 'show-alert', {
      title: refused.length === 1 ? 'Файл не отправлен' : 'Файлы не отправлены',
      message: refused.map((x) => `«${x.f.name}»: ${x.why}`).join('\n'),
    });
  }
  if (!files.length) return;
  const n = `main${++mainUploadSeq}`;
  const job = { req: null, cancelled: false };
  mainUploads.set(n, job);
  const total = files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  const report = (state, loaded) => sendToWindow(win, 'upload-progress', { n, state, loaded, total, files: files.map((f) => ({ name: f.name, size: f.size })) });
  report('start', 0);
  // Кусок с диска — 64 КБ, и сообщать о каждом незачем: окну хватает пяти раз в секунду.
  let lastReport = 0;
  const progress = (loaded) => { const now = Date.now(); if (now - lastReport >= 200) { lastReport = now; report('progress', loaded); } };
  const uploadedFiles = [];
  try {
    for (const f of files) {
      if (job.cancelled) break;
      try {
        const uploaded = await httpPostFile(
          `${payload.serverUrl}/api/upload?name=${encodeURIComponent(f.name)}`,
          f.path,
          { Authorization: `Bearer ${payload.token}`, 'Content-Type': 'application/octet-stream' },
          { onProgress: (sent) => progress(done + sent), onRequest: (req) => { job.req = req; } },
        );
        uploadedFiles.push(uploaded);
      } catch (e) {
        if (job.cancelled) break;
        // Диалог — в окне чата, где человек и смотрит на загрузку, в оформлении клиента.
        sendToWindow(win, 'show-alert', { message: String(e.message || e), title: 'Не удалось отправить файл' });
      }
      done += f.size;
    }
  } finally {
    mainUploads.delete(n);
    report('end', total);
  }
  // Все успешно загруженные файлы уходят одним сообщением, а не россыпью — так же, как при
  // выборе через кнопку-скрепку или drag-and-drop прямо в окне чата. Отменили — не уходит ничего.
  if (uploadedFiles.length && !job.cancelled) sendToWindow(win, 'files-to-send', uploadedFiles);
}

// ---------- Обновление приложения ----------
// Механика: electron-builder кладёт рядом с установщиком latest.yml (версия, имя файла, контрольная
// сумма), обе сборки — каждая в свою папку на сервере (см. /updates в server.js). Клиент сверяет
// свою версию с latest.yml и при необходимости качает новый установщик.
//
// Обновление НЕ прерывает работу насильно: скачанное ставится при обычном выходе из приложения
// (autoInstallOnAppQuit), а пользователю просто предлагается перезапуститься сейчас, если он готов.
// Принудительный перезапуск по таймеру, который обсуждался в концепте, отброшен — оборвать человека
// посреди разговора хуже, чем поставить обновление на день позже.
let updateState = { state: 'idle' }; // см. sendUpdateState — состояние для панели настроек

function updateFeedUrl() {
  // Адрес берём тот, к которому клиент реально подключён СЕЙЧАС, а не зашитый при сборке: на
  // конкретной машине его могли поменять по Ctrl+S, да и сам сервер мог переехать. Иначе клиент
  // искал бы обновления там, где сервера уже нет.
  const base = String(effectiveServerUrl()).replace(/\/+$/, '');
  return `${base}/updates/${BUILD_TRACK}`;
}

function sendUpdateState(state) {
  updateState = state;
  sendToWindow(rosterWin, 'update-state', state);
}

// electron-updater кладёт в ошибку весь ответ сервера целиком — со всеми заголовками и куском
// HTML-страницы 404 в придачу. В панели настроек из этого получается простыня на десяток строк,
// по которой всё равно не понять, что делать. Поэтому наружу отдаём короткую фразу по-русски, а
// полный текст пишем в client.log (в папке данных пользователя) — там он и нужен, когда разбираются.
// Насколько серьёзно то, что не удалось проверить обновления. Отсутствие файлов на сервере — не
// поломка, а обычное состояние до первого выпуска: клиент проверяет обновления при каждом запуске,
// и с двухсот машин это дало бы двести одинаковых записей в день в разделе «Логи». Всё остальное
// (сервер недоступен, сертификат не признан) — настоящая ошибка.
function updateErrorLevel(err) {
  const raw = String((err && (err.stack || err.message)) || err);
  if (/\b404\b|latest\.yml|Cannot find .*\.yml/i.test(raw)) return 'WARN';
  // «Не вышло скачать по кускам — качаю целиком» — не сбой: загрузка продолжается. Так бывает у
  // каждой машины при первом обновлении после установки политикой или вручную: куски берутся из
  // прежнего установщика в кэше, а его там ещё нет. В журнале 2026-10-14 это было красной строкой
  // с каждой машины.
  if (/Cannot download differentially, fallback to full download/i.test(raw)) return 'INFO';
  return 'ERROR';
}

function shortUpdateError(err) {
  const raw = String((err && (err.stack || err.message)) || err);
  // Самый частый случай в работе: сборки на сервер ещё не выложили, значит latest.yml нет и в ответ
  // приходит 404. Это не поломка — так и говорим, без слова "ошибка".
  if (/\b404\b|latest\.yml|Cannot find .*\.yml/i.test(raw)) return 'На сервере пока нет файлов обновления';
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|socket hang up/i.test(raw)) return 'Сервер недоступен';
  // Понадобится, когда сервер переедет на https со своим сертификатом — см. CONCEPT-roadmap.md.
  if (/certificate|CERT_|ERR_TLS|self.signed/i.test(raw)) return 'Сертификат сервера не признан доверенным';
  return 'Не удалось проверить обновления';
}

// Обновление, запущенное администратором из веб-панели: качаем и ставим без вопросов. Обычный
// сценарий (см. ниже) ждёт выхода из приложения, но здесь администратор действует осознанно —
// например, когда нужно срочно раскатить исправление.
let forceInstallAfterDownload = false;

// Без прав администратора установщик не запустится, а клиент к этому моменту уже закрыт и сам не
// вернётся — человек остался бы без мессенджера. Поэтому в таком случае не закрываемся вовсе:
// версию поставит сценарий установки при перезагрузке компьютера. Сервер таким машинам команду и
// не шлёт (см. force-update в server.js) — здесь вторая проверка, на случай старого сервера.
const NO_RIGHTS_TOAST = 'Обновление установится при перезагрузке компьютера: для установки сейчас нужны права администратора.';

function forceUpdateNow() {
  if (!app.isPackaged) return;
  if (UPDATE_PLAN === 'none') {
    logLocal('update_forced_no_rights', {}, 'WARN');
    return;
  }
  if (UPDATE_PLAN === 'task') {
    // Прав нет, но есть задание системы: обновление ставит оно, клиент сам не закрывается.
    runSystemUpdater().then((ok) => logLocal(ok ? 'update_forced_via_task' : 'update_task_start_failed', {}, ok ? 'INFO' : 'WARN'));
    return;
  }
  logLocal('update_forced_by_admin', {}, 'INFO');
  forceInstallAfterDownload = true;
  autoUpdater.autoDownload = true;
  checkForUpdates();
}

// Ставит ли клиент обновление сам. Нет — значит у сотрудника нет прав администратора, и клиент
// обновление только проверяет: качать установщик в профиль незачем, его не поставить. Версию
// ставит задание системы (UPDATE_PLAN 'task') или сценарий политики ('none').
function canSelfInstall() { return UPDATE_PLAN === 'self'; }

function setupUpdater() {
  // В режиме разработки (npm start) обновляться неоткуда и незачем: app-update.yml появляется
  // только в собранном приложении, и electron-updater без него бросает ошибку.
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = canSelfInstall() && !!settings.autoUpdate;
  // Скачанное встаёт при следующем выходе, без вопросов — но только если у пользователя есть права
  // администратора. Без них установщик при выходе лишь спросил бы пароль администратора; таким
  // машинам версию ставит задание системы (см. UPDATE_PLAN).
  autoUpdater.autoInstallOnAppQuit = UPDATE_PLAN === 'self';
  // electron-updater пишет тот же самый текст и сюда, и в событие 'error' ниже — уровень считаем
  // одинаково в обоих местах, иначе одна и та же причина попала бы в журнал под разной важностью.
  autoUpdater.logger = { info: () => {}, warn: () => {}, error: (m) => logLocal('updater_error', { message: String(m) }, updateErrorLevel(m)) };

  autoUpdater.on('checking-for-update', () => sendUpdateState({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => sendUpdateState({ state: 'not-available' }));
  autoUpdater.on('update-available', (info) => sendUpdateState({
    state: settings.autoUpdate ? 'downloading' : 'available',
    version: info.version,
  }));
  autoUpdater.on('download-progress', (p) => sendUpdateState({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => {
    logLocal('update_downloaded', { version: info.version }, 'INFO');
    sendUpdateState({ state: 'downloaded', version: info.version });
    if (forceInstallAfterDownload) {
      // Обновление запустил администратор. Совсем без предупреждения окна закрывать нельзя —
      // человек может печатать, — но и отменить он это не может: решение принято не им.
      // Небольшой паузы хватает, чтобы дописать фразу и понять, что происходит.
      sendToWindow(rosterWin, 'toast', { message: `Администратор запустил обновление до ${info.version}. Перезапуск через 15 секунд…` });
      // (true, true) = тихая установка + автозапуск после нее. Без первого true NSIS-инсталлятор
      // запускается БЕЗ флага /S — то есть показывает полный мастер установки (приветствие, выбор
      // папки, прогресс, финиш), тот же самый, что при установке с нуля. Именно это и выглядело
      // "как простая переустановка" — раньше здесь стоял quitAndInstall() без аргументов, а у него
      // isSilent по умолчанию false (см. BaseUpdater.js в electron-updater). С флагом NSIS ставит
      // обновление в фоне без единого окна, и после установки сам перезапускает приложение — второй
      // true как раз про это.
      setTimeout(() => { isQuitting = true; autoUpdater.quitAndInstall(true, true); }, 15000);
    }
  });
  autoUpdater.on('error', (err) => {
    // Ошибку показываем в настройках, а не глотаем: молча не обновляющийся клиент — это то, что
    // замечают через полгода. Но показываем коротко — полный текст только в лог (см. shortUpdateError).
    logLocal('updater_error', { message: err && err.message, stack: err && err.stack }, updateErrorLevel(err));
    sendUpdateState({ state: 'error', message: shortUpdateError(err) });
  });

  checkForUpdates(); // разовая проверка на старте; дальше — только по кнопке в настройках
}

// Приветствие после обновления: раньше единственным видимым следом того, что обновление вообще
// произошло, было закрытие и повторное открытие приложения — никакого "готово, вот что изменилось".
// Сверяем версию с тем, что запомнили на предыдущем запуске: если она выросла — значит, только что
// обновились (сами, по кнопке или принудительно администратором, неважно каким путём), и стоит
// сказать об этом прямо. Если lastSeenVersion пуст — это первая установка вообще, а не обновление,
// тогда молчим и просто запоминаем версию.
function announceVersionIfUpdated() {
  const current = app.getVersion();
  const previous = settings.lastSeenVersion;
  if (previous && previous !== current) {
    sendToWindow(rosterWin, 'toast', { message: `Искра обновлена до версии ${current}` });
  }
  if (previous !== current) {
    settings.lastSeenVersion = current;
    saveSettings();
  }
}

function checkForUpdates() {
  if (!app.isPackaged) {
    sendUpdateState({ state: 'dev' });
    return;
  }
  try {
    // useMultipleRangeRequest: false — докачивать только изменившиеся куски установщика запросами по
    // одному диапазону. По умолчанию electron-updater просит много диапазонов одним запросом и ждёт
    // ответ multipart/byteranges, а раздача файлов сервера (express.static) такое не умеет и отдаёт
    // файл целиком. Итог был — «Cannot download differentially, fallback to full download» и все
    // 200 МБ установщика на каждое рабочее место при каждом обновлении (проверено на пилоте 2026-09-30).
    autoUpdater.setFeedURL({ provider: 'generic', url: updateFeedUrl(), useMultipleRangeRequest: false });
    autoUpdater.autoDownload = canSelfInstall() && !!settings.autoUpdate;
    // Обещание отвергается при той же ошибке, о которой уже сообщило событие 'error' (с уровнем и
    // понятным текстом, см. setupUpdater). Без .catch оно всплывало ещё раз — как main_unhandled_rejection
    // с уровнем ERROR при каждом запуске, пока на сервере нет файлов обновления.
    autoUpdater.checkForUpdates().catch(() => {});
  } catch (e) {
    logLocal('updater_error', { message: e && e.message, stack: e && e.stack }, updateErrorLevel(e));
    sendUpdateState({ state: 'error', message: shortUpdateError(e) });
  }
}

// ---------- IPC от окон ----------
ipcMain.handle('get-update-state', () => updateState);
ipcMain.on('check-updates', () => checkForUpdates());
ipcMain.on('force-update', () => forceUpdateNow());
// Администратор запросил журнал этой машины из веб-панели. Отдаём его ростеру — отправить на
// сервер может только он, токен есть лишь у него.
// «Журнал» из панели: журнал клиента и — следом — хвост журнала задания обновления
// (C:\ProgramData\Iskra\updater.log): иначе, чтобы понять, почему не обновилось, приходилось идти на машину.
const UPDATER_LOG_PATH = process.platform === 'linux'
  ? '/var/log/iskra/updater.log' // пишет служба iskra-update (linux/iskra-update.sh)
  : path.join(process.env.ProgramData || 'C:\\ProgramData', 'Iskra', 'updater.log');
ipcMain.handle('read-local-log', () => {
  let text;
  try { text = fs.readFileSync(LOG_PATH, 'utf8'); }
  catch { text = '(локальный журнал пуст или недоступен)'; }
  let updater;
  try { updater = fs.readFileSync(UPDATER_LOG_PATH, 'utf8').split(/\r?\n/).filter(Boolean).slice(-60).join('\n'); }
  catch { updater = '(журнала задания обновления нет — задание ни разу не запускалось или его нет на этом ПК)'; }
  return `${text}\n\n===== Задание обновления (${UPDATER_LOG_PATH}), последние строки =====\n${updater}\n`;
});
// Состояние обновления этой машины для панели «Клиенты»: как она обновляется (сама / заданием /
// только при перезагрузке) и что последнее сделало задание (см. updater-status.js). Окно списка
// отправляет это серверу при подключении и раз в полчаса.
ipcMain.handle('get-updater-status', () => {
  let last = null;
  try {
    const fd = fs.openSync(UPDATER_LOG_PATH, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 64 * 1024); // хвоста хватает: последнее событие — в конце
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      last = parseUpdaterLog(buf.toString('utf8'));
    } finally { fs.closeSync(fd); }
  } catch { /* журнала нет — задание ни разу не запускалось */ }
  return { plan: UPDATE_PLAN, last };
});
ipcMain.on('download-update', (event) => {
  if (!app.isPackaged) return;
  // Без прав администратора кнопка «Скачать» делает то же, что «Перезапустить и обновить»: просит
  // задание системы поставить обновление (см. install-update ниже).
  if (!canSelfInstall()) { ipcMain.emit('install-update', event); return; }
  autoUpdater.downloadUpdate().catch(() => {}); // ошибка — через событие 'error'
});
ipcMain.on('install-update', (event) => {
  // Кнопка «Перезапустить и обновить» в настройках. Без прав администратора не закрываемся — по
  // той же причине, что и по команде из панели (см. forceUpdateNow).
  if (UPDATE_PLAN === 'none') {
    logLocal('update_install_no_rights', {}, 'WARN');
    sendToWindow(BrowserWindow.fromWebContents(event.sender), 'toast', { message: NO_RIGHTS_TOAST });
    return;
  }
  if (UPDATE_PLAN === 'task') {
    const win = BrowserWindow.fromWebContents(event.sender);
    runSystemUpdater().then((ok) => {
      logLocal(ok ? 'update_install_via_task' : 'update_task_start_failed', {}, ok ? 'INFO' : 'WARN');
      sendToWindow(win, 'toast', { message: ok
        ? 'Обновление устанавливается. «Искра» закроется на несколько секунд и откроется снова.'
        : 'Не удалось начать обновление. Оно установится само — в 8:30 или в 13:00.' });
    });
    return;
  }
  // isQuitting обязателен ДО quitAndInstall: иначе обработчик close у окна списка контактов
  // отменит закрытие и спрячет окно в трей (см. createRoster), приложение не выйдет,
  // и установка не начнётся.
  isQuitting = true;
  // (true, true) — см. подробный комментарий у второго вызова quitAndInstall выше: без первого
  // true это была бы полноценная переустановка с мастером Windows, без второго — пришлось бы
  // запускать приложение вручную после того, как установщик тихо закончит работу.
  autoUpdater.quitAndInstall(true, true);
});

ipcMain.on('open-chat', (event, payload) => {
  createWindow(`${payload.type}:${payload.id}`, 'chat.html', payload, undefined, { activate: true });
});

ipcMain.on('open-broadcast', (event, payload) => {
  createWindow('broadcast', 'broadcast.html', payload, BROADCAST_DEFAULT_SIZE, { activate: true });
});

// ПКМ по отделу в списке контактов → «Сообщение всему отделу». Окно то же самое, что у объявлений
// (broadcast.html) — оно уже умеет файлы, перетаскивание и поиск по дням; отличается только круг
// адресатов, см. departmentId. Ключ окна свой на каждый отдел, чтобы окна разных отделов и общие
// объявления не подменяли друг друга. Само меню рисует окно (uiContextMenu в ui-kit.js).
ipcMain.on('open-department-broadcast', (event, payload) => {
  createWindow(`broadcast:dept:${payload.departmentId}`, 'broadcast.html', payload, BROADCAST_DEFAULT_SIZE, { activate: true });
});

// ПКМ по сотруднику → «Отправить файл…».
ipcMain.on('send-file-to', (event, payload) => { handleSendFile(payload); });

// ПКМ по сотруднику → «Подключиться к ПК» (пункт есть только у администратора «Искры»).
// Запускает просмотрщик UltraVNC с именем ПК сотрудника — и всё: вход на ту машину проверяет её
// сервер UltraVNC по учётной записи домена, пароль спрашивает сам просмотрщик. Поэтому право
// администратора здесь не проверяется: пункт меню — удобство, а не допуск, и скрытый пункт никого
// не защищает. Защищаем другое — чтобы окно не могло запустить что-то кроме просмотрщика и не с тем,
// что является именем ПК: имя сообщает клиент сотрудника, то есть оно чужое (см. remote.js).
// Вход в UltraVNC по учётке Windows без окна просмотрщика (решение пользователя 2026-10-15): «Искра»
// спрашивает пароль своим окном, логин подставлен — учётка, под которой администратор вошёл в Windows.
// «Помнить до выхода» — пароль только в памяти этого процесса: на диск не пишется, при выходе из
// учётки «Искры» и закрытии программы забывается. Политика vncAutoLogin: false — как раньше, окно
// входа показывает сам просмотрщик.
let savedVncLogin = null; // { user, password }
// ПК на Astra Linux: общий пароль VNC (x11vnc, linux/iskra-vnc.sh) — свой, не учётка Windows; хранится
// так же — только в памяти и только по «Помнить до выхода».
let savedLinuxVncPassword = null;
ipcMain.handle('remote-login-info', (event) => {
  if (BrowserWindow.fromWebContents(event.sender) !== rosterWin) return { disabled: true };
  if (machinePolicy.vncAutoLogin === false) return { disabled: true };
  return { user: (savedVncLogin && savedVncLogin.user) || defaultVncUser(process.env), saved: !!savedVncLogin, linuxSaved: !!savedLinuxVncPassword };
});
ipcMain.on('remote-forget-login', () => { savedVncLogin = null; savedLinuxVncPassword = null; });

// Доступен ли ПК — для окна подключения (просьба пользователя 2026-10-22): идёт ли пинг и отвечает ли
// порт UltraVNC. Нужно оба: брандмауэр Windows часто режет пинг, и тогда «не отвечает на пинг» при
// открытом порте значит «подключиться можно»; а «пинг есть, порт молчит» — ПК включён, но служба
// удалённого доступа не работает. Обе проверки идут разом и вместе укладываются в пару секунд.
ipcMain.handle('remote-probe', async (event, host) => {
  if (BrowserWindow.fromWebContents(event.sender) !== rosterWin) return null;
  if (!isRemoteHost(host)) return null;
  const port = machinePolicy.vncPort || VNC_PORT;
  // -4: имя может разрешиться и в IPv6-адрес, а сеть организации и UltraVNC живут на IPv4.
  // latin1 — вывод в кодировке консоли (866); разбору нужны только «TTL=», цифры и адрес.
  const ping = new Promise((resolve) => {
    require('child_process').execFile(path.join(SYSTEM32, 'ping.exe'), ['-4', '-n', '1', '-w', '1500', host],
      { encoding: 'latin1', timeout: 8000, windowsHide: true }, (err, stdout) => resolve(parsePing(stdout, host)));
  });
  const vnc = new Promise((resolve) => {
    const sock = require('net').connect({ host, port });
    const done = (open) => { sock.destroy(); resolve(open); };
    sock.setTimeout(2500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
  const [p, open] = await Promise.all([ping, vnc]);
  return { ...p, port, vncOpen: open };
});

// Ответы привратника ПК с Astra (linux-tunnel.js) — человеческим языком.
const LINUX_TUNNEL_MESSAGES = {
  auth: 'Пароль VNC не подошёл.\n\nЕсли пароль верный: на этом ПК может стоять «Искра» старше 1.1.38 (её нужно обновить) '
    + 'или ваш адрес не входит в разрешённые (vncAllowFrom в /etc/iskra/config.json на ПК). '
    + 'После пяти неудачных попыток ПК не отвечает этому адресу 10 минут.',
  unreachable: 'ПК не отвечает на порту удалённого доступа: он выключен, не в сети, или на нём не работает служба iskra-vnc-gate.',
  denied: 'Сотрудник не разрешил подключение (или не ответил, а на ПК включено «без ответа — отказ»).',
};
ipcMain.handle('remote-connect', async (event, host, login) => {
  if (BrowserWindow.fromWebContents(event.sender) !== rosterWin) return { ok: false, error: 'Недоступно из этого окна.' };
  // Просмотрщик из комплекта «Искры» (resources\uvnc) — первым: он нашей сборки (клавиши по скан-коду
  // раскладки удалённого ПК). Если его нет (запуск из исходников) — прежние пути на диске.
  const bundledViewer = path.join(process.resourcesPath, 'uvnc', 'vncviewer.exe');
  const candidates = viewerCandidates(machinePolicy.vncViewerPath, [bundledViewer, ...VNC_VIEWER_PATHS]);
  let args;
  let tunnel = null; // ПК на Astra — туннель, закрывается вместе с просмотрщиком
  // ПК на Astra Linux (login.linux — так его пометил сервер, см. linuxHosts в presenceSnapshot): общий
  // пароль VNC, без плагина шифрования и без учётки Windows. С 1.1.38 на ПК порт 5995 держит привратник
  // (linux/vnc-gate.js): соединение шифруется ключом из пароля, а сотрудника спрашивают только после
  // проверки пароля. Просмотрщик так не умеет — он подключается к туннелю «Искры» на 127.0.0.1.
  if (login && login.linux) {
    if (!isRemoteHost(host)) return { ok: false, error: 'Имя этого компьютера не похоже на имя ПК — подключение не запущено.' };
    const password = login.useSaved ? savedLinuxVncPassword : login.password;
    if (!password) return { ok: false, error: 'Пароль не запомнен — введите его.' };
    try { linuxViewerArgs(host, VNC_PORT, password); } catch {
      return { ok: false, error: 'Пароль не подходит: без кавычек и спецсимволов.' };
    }
    const gate = { host, port: machinePolicy.vncPort || VNC_PORT, password };
    // Пароль — до запуска просмотрщика: неверный видно сразу, и сотрудника при этом не беспокоят.
    const check = await linuxTunnel.checkPassword(gate);
    if (check !== 'ok') {
      logLocal('remote_connect_linux_refused', { host, reason: check }, 'WARN');
      if (check === 'auth' && login.useSaved) savedLinuxVncPassword = null;
      return { ok: false, error: LINUX_TUNNEL_MESSAGES[check] || LINUX_TUNNEL_MESSAGES.unreachable };
    }
    if (!login.useSaved) savedLinuxVncPassword = login.remember ? password : null;
    try {
      tunnel = await linuxTunnel.openTunnel({ ...gate, onEvent: (kind) => sendToWindow(rosterWin, 'show-alert', { title: `Подключение к ${host}`, message: LINUX_TUNNEL_MESSAGES[kind] || LINUX_TUNNEL_MESSAGES.unreachable }) });
    } catch (err) { return { ok: false, error: `Не удалось подготовить подключение: ${err.message}` }; }
    args = linuxViewerArgs('127.0.0.1', tunnel.port, password);
  } else try {
    args = viewerArgs(host, machinePolicy.vncPort || VNC_PORT, machinePolicy.vncViewerArgs || VNC_VIEWER_ARGS);
  } catch {
    logLocal('remote_connect_bad_host', { host: String(host).slice(0, 100) }, 'WARN');
    return { ok: false, error: 'Имя этого компьютера не похоже на имя ПК — подключение не запущено.' };
  }
  // Логин и пароль: введённые сейчас или запомненные. В журналы пароль не попадает — пишется только
  // имя ПК и путь просмотрщика.
  if (login && !login.linux && machinePolicy.vncAutoLogin !== false) {
    const cred = login.useSaved ? savedVncLogin : { user: login.user, password: login.password };
    if (!cred) return { ok: false, error: 'Пароль не запомнен — введите его.' };
    try { args = args.concat(credentialArgs(cred.user, cred.password)); } catch (err) {
      return { ok: false, error: err.message === 'недопустимый логин' ? 'Логин не подходит: без кавычек и спецсимволов.' : 'Пароль не подходит: без кавычек и спецсимволов.' };
    }
    if (!login.useSaved) savedVncLogin = login.remember ? { user: cred.user.trim(), password: cred.password } : null;
  }
  // Без оболочки (shell): аргументы уходят программе как есть, собрать из них команду нельзя.
  // Рабочая папка — папка просмотрщика: там он ищет плагин шифрования и свои настройки.
  // detached + unref — просмотрщик живёт сам по себе и не закрывается вместе с «Искрой».
  const start = (viewer) => new Promise((resolve, reject) => {
    const child = require('child_process').spawn(viewer, args, { cwd: path.dirname(viewer), detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      if (tunnel) child.once('exit', () => tunnel.close()); // закрыли просмотрщик — закрываем и туннель
      resolve();
    });
  });
  const { viewer, missing, failed } = await launchViewer(candidates, (p) => fs.existsSync(p), start);
  if (!viewer && tunnel) tunnel.close();
  // Отказы пишем и тогда, когда запустился следующий по списку: иначе про негодный файл никто не узнает.
  for (const f of failed) logLocal('remote_connect_failed', { host, viewer: f.path, message: f.message });
  if (viewer) {
    // В журнал сервера (раздел «Логи»): кто и к какому ПК подключался из «Искры».
    logLocal('remote_connect', { host, viewer }, 'INFO');
    return { ok: true };
  }
  const hint = `\n\nДругой путь задаётся строкой vncViewerPath в ${MACHINE_POLICY_PATH}.`;
  if (!failed.length) {
    logLocal('remote_connect_no_viewer', { tried: candidates }, 'WARN');
    return { ok: false, error: `Не найден просмотрщик UltraVNC. Искали здесь:\n${candidates.join('\n')}${hint}` };
  }
  // EACCES — Windows не дала запустить файл: права на него или запрет антивируса (контроль программ).
  const denied = failed.some((f) => /EACCES|EPERM/.test(f.message));
  return {
    ok: false,
    error: 'Не удалось запустить просмотрщик UltraVNC:\n' + failed.map((f) => `${f.path} — ${f.message}`).join('\n')
      + (denied ? '\n\nWindows запретила запуск: проверьте права на файл и не блокирует ли его антивирус.' : '')
      + (missing.length ? `\n\nВ других местах его нет:\n${missing.join('\n')}` : '') + hint,
  };
});

// Одноразовое переопределение пути сохранения — см. will-download в app.whenReady() ниже.
let pendingSaveAsPath = null;
let pendingSaveAsWin = null;
// То же самое для отслеживания прогресса конкретного клика "скачать файл" (см. download-file выше).
let pendingDownloadId = null;
let pendingDownloadWin = null;
async function handleSaveFileAs(url, suggestedName, win) {
  const result = await dialog.showSaveDialog(win, { defaultPath: suggestedName });
  if (result.canceled || !result.filePath) return;
  pendingSaveAsPath = result.filePath;
  pendingSaveAsWin = win;
  win.webContents.downloadURL(url);
}

// ПКМ по сообщению в чате/рассылках: копировать текст или сохранить файл в выбранное место
// (не то же самое, что настройка "папка по умолчанию" — тут именно разовый выбор).
// Ссылка из текста объявления — в браузере по умолчанию. Только http(s) и mailto: адрес пришёл из
// чужого текста, и file://, ms-settings: и прочие схемы запускали бы на компьютере что угодно.
ipcMain.on('open-link', (event, url) => {
  if (typeof url !== 'string' || url.length > 2000 || !/^(https?:\/\/|mailto:)\S+$/i.test(url)) return;
  shell.openExternal(url).catch((err) => logLocal('open_link_failed', { error: err.message }, 'WARN'));
});

ipcMain.on('copy-text', (event, text) => {
  if (typeof text !== 'string' || !text) return;
  clipboard.writeText(text);
  sendToWindow(BrowserWindow.fromWebContents(event.sender), 'toast', { message: 'Скопировано в буфер обмена' });
});
ipcMain.on('save-file-as', (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || !payload || typeof payload.url !== 'string' || !payload.url) return;
  handleSaveFileAs(payload.url, String(payload.name || 'файл'), win);
});

ipcMain.on('window-action', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (action === 'minimize') win.minimize();
  if (action === 'maximize') { win.isMaximized() ? win.unmaximize() : win.maximize(); }
  if (action === 'close') win.close();
  // Настоящий выход из приложения (не сворачивание в трей) — например, кнопка "Выйти" в диалоге
  // о потере соединения с сервером: продолжать сидеть в трее без связи с сервером бессмысленно.
  if (action === 'quit') { isQuitting = true; app.quit(); }
  // Список сотрудников просит показать себя: вход не выполнен, а окно запущено свёрнутым (см. createRoster).
  if (action === 'show' && win === rosterWin && !win.isVisible()) win.show();
});

// Скачивание прикреплённого файла: через главный процесс, а не обычной навигацией по ссылке —
// иначе (при target="_blank") Electron открывал вспомогательное пустое окно, которое зависало
// после сохранения. Имя файла сервер уже присылает верным через Content-Disposition.
// downloadId — метка от рендерера, чтобы потом вернуть прогресс скачивания именно в тот файл,
// по которому кликнули (см. will-download ниже) — карточка файла в чате превращается в кольцо
// прогресса с процентами, а по завершении — в галочку.
ipcMain.on('download-file', (event, url, downloadId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  pendingDownloadId = downloadId || null;
  pendingDownloadWin = win;
  win.webContents.downloadURL(url);
});

ipcMain.handle('pick-download-folder', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// Адрес сервера обычно зашит в config.js на этапе сборки (см. комментарий там) — но неудобно
// пересобирать .exe ради смены IP. serverUrlOverride (в settings.json, тот же файл, что и остальные
// настройки) даёт возможность переопределить его без пересборки — скрытое поле на экране входа,
// вызываемое Ctrl+S (см. roster.html), сохраняет туда через set-server-url.
ipcMain.handle('get-server-url', () => effectiveServerUrl());
ipcMain.handle('set-server-url', (event, url) => {
  settings.serverUrlOverride = String(url || '').trim() || null;
  saveSettings();
  return effectiveServerUrl();
});
// Чем именно окна связаны с сервером — для индикатора шифрования в ростере. Отдельный канал, а не
// расширение get-server-url: тот возвращает голую строку и используется во всех трёх окнах при
// подключении, а это нужно одному ростеру и раз в сеанс.
// ---------- Диагностика подключения ----------
// Сам разбор живёт в diagnose.js рядом — он ничего не знает ни про Electron, ни про настройки,
// принимает адрес и список корней, которые видит система. Так его можно прогнать настоящими
// TLS-серверами в тесте, а не проверять на живом домене.
ipcMain.handle('diagnose-server', () => diagnoseServer(
  effectiveServerUrl(),
  // Явный список корней = «глазами Windows»: вшитый файл, папка ca/ и корни из машинной политики
  // сюда НЕ входят, и именно на этой разнице ловится «сертификат не установлен в системе».
  [...tls.rootCertificates, ...windowsStoreAnchors],
));

ipcMain.handle('get-connection-info', () => ({
  url: effectiveServerUrl(),
  builtIn: SERVER_URL,                              // что зашито в config.js при сборке
  fromOverride: Boolean(settings.serverUrlOverride), // адрес переопределён на этой машине
}));

// Перезапуск приложения после смены адреса сервера. Можно было бы переподключать окна на лету, но
// адрес читают все три окна независимо, каждое в своём рендерере и в свой момент — половина
// состояния осталась бы от старого адреса. Смена адреса — операция редкая и служебная, честный
// перезапуск здесь надёжнее любой ловкости.
ipcMain.on('relaunch', () => {
  app.relaunch();
  isQuitting = true; // иначе обработчик close у ростера свернёт окно в трей вместо выхода
  app.quit();
});

// Строка "что именно у меня установлено" для панели настроек — см. BUILD_TRACK выше.
ipcMain.handle('get-app-info', () => ({
  version: app.getVersion(),
  track: BUILD_TRACK,
  electron: process.versions.electron,
}));
ipcMain.handle('get-unread-state', () => unreadStatePayload());
// unreadDms/unreadBroadcastCount выше — только в памяти этого процесса, пополняются исключительно
// живыми WS-событиями (см. markUnread). Если клиент был полностью закрыт (не просто свёрнут в
// трей), при следующем запуске эти счётчики стартуют с нуля — пропущенные, пока клиент был офлайн,
// рассылки/сообщения не показывают значок непрочитанного, пока пользователь не откроет диалог
// вручную. Ростер досчитывает пропущенное по данным сервера при каждом старте (см. seedMissedUnread
// в roster.html) и один раз "заряжает" счётчики через этот IPC — до того, как подключится WS,
// поэтому гонки с живыми событиями нет.
ipcMain.handle('seed-unread', (event, payload) => {
  if (!payload) return;
  if (typeof payload.broadcast === 'number' && payload.broadcast > 0) unreadBroadcastCount = payload.broadcast;
  if (payload.dms) {
    for (const [uid, count] of Object.entries(payload.dms)) {
      if (count > 0) unreadDms.set(Number(uid), count);
    }
  }
  // Группы: число с сервера (group_reads) — авторитетное, заменяет то, что насчитано здесь.
  if (payload.rooms) {
    // Сервер прислал все группы человека: чего в списке нет (группу удалили, из неё вышли) — не считаем.
    for (const room of [...unreadRooms.keys()]) if (!(room in payload.rooms)) unreadRooms.delete(room);
    for (const [room, count] of Object.entries(payload.rooms)) {
      if (!/^group:\d+$/.test(room)) continue;
      if (count > 0) unreadRooms.set(room, count); else unreadRooms.delete(room);
    }
  }
  broadcastUnreadState();
});
// Реальный статус простоя ПРЯМО СЕЙЧАС (не дожидаясь ближайшего 15-секундного тика) — нужен в
// момент открытия нового WS-подключения, чтобы оно сразу сообщило правильный статус, а не
// безусловно "в сети", даже если человек на самом деле давно отошёл (см. комментарий у onopen
// в roster.html/chat.html).
ipcMain.handle('get-idle-state', () => currentIdleState());
ipcMain.handle('get-settings', () => settings);
ipcMain.on('set-settings', (event, partial) => {
  settings = { ...settings, ...partial };
  saveSettings();
  if ('alwaysOnTop' in partial) {
    for (const win of allWindows()) win.setAlwaysOnTop(settings.alwaysOnTop);
  }
  if ('accent' in partial && tray && !tray.isDestroyed()) {
    const icon = trayImage(settings.accent);
    if (!icon.isEmpty()) tray.setImage(icon);
  }
  if ('uiScale' in partial) {
    for (const win of allWindows()) win.webContents.setZoomFactor(settings.uiScale || 1);
  }
  if ('autoStart' in partial) applyAutoStart();
  // Включили автообновление — начинаем качать уже найденное, не дожидаясь следующей проверки.
  if ('autoUpdate' in partial && app.isPackaged) {
    autoUpdater.autoDownload = canSelfInstall() && !!settings.autoUpdate;
    if (settings.autoUpdate && updateState.state === 'available') autoUpdater.downloadUpdate().catch(() => {}); // ошибка — через 'error'
  }
  // Тема (и в перспективе другие настройки внешнего вида) должны применяться сразу во всех открытых
  // окнах, не только в том, где их поменяли — иначе пришлось бы перезапускать каждое окно вручную.
  for (const win of allWindows()) sendToWindow(win, 'settings-changed', settings);
});

// Выход из аккаунта: чистим localStorage ростера, закрываем все окна кроме него, возвращаем на экран входа
ipcMain.on('logout', () => {
  savedVncLogin = null; savedLinuxVncPassword = null; // запомненный пароль подключения к ПК — не для того, кто войдёт следующим
  for (const win of namedWins.values()) { if (!win.isDestroyed()) win.close(); }
  if (rosterWin && !rosterWin.isDestroyed()) {
    rosterWin.webContents.executeJavaScript('localStorage.clear(); location.reload();');
  }
});

// Показ системного уведомления по входящему сообщению/рассылке (или открытие окна чата, если включена настройка)
// Показанные уведомления о сообщениях — по id сообщения: отправитель удалил его, пока уведомление ещё
// на экране, — убираем (см. message-deleted ниже). Запись живёт, пока уведомление не закрыли.
const messageNotifications = new Map(); // id сообщения -> Notification

// Отправитель удалил сообщение (ростер переслал WS 'message_deleted'): получатель его ещё не читал —
// убавляем счётчик непрочитанных этого собеседника; уведомление о нём — закрываем.
ipcMain.on('message-deleted', (event, info) => {
  if (BrowserWindow.fromWebContents(event.sender) !== rosterWin || !info) return;
  const n = messageNotifications.get(info.id);
  if (n) { messageNotifications.delete(info.id); try { n.close(); } catch { /* уже закрыто */ } }
  const count = unreadDms.get(info.from_id) || 0;
  if (info.unread && count > 0) {
    if (count > 1) unreadDms.set(info.from_id, count - 1); else unreadDms.delete(info.from_id);
    broadcastUnreadState();
  }
});

ipcMain.on('notify', (event, payload) => {
  const { title, body, openPayload, msgId } = payload;
  // Раньше notify умел открывать только окно чата — рассылки просто присылали Windows-уведомление
  // без возможности сразу открыть саму рассылку. Теперь openPayload сам указывает, какой файл
  // открывать (chat.html по умолчанию, либо broadcast.html), так что механизм общий для обоих.
  const file = openPayload?.file || 'chat.html';
  const key = !openPayload ? null : (file === 'broadcast.html' ? 'broadcast' : `${openPayload.type}:${openPayload.id}`);
  const winSize = file === 'broadcast.html' ? BROADCAST_DEFAULT_SIZE : undefined;

  // Уведомления этого чата выключены (меню чата в списке, chat_prefs на сервере): тихо — без
  // всплывающего уведомления, без окна, открывающегося само, и без мигания кнопки; остаётся только
  // счётчик непрочитанного в списке (если этот чат сейчас не читают).
  if (payload.muted) {
    const open = key ? namedWins.get(key) : null;
    if (!(open && !open.isDestroyed() && open.isFocused())) markUnread(openPayload);
    return;
  }

  if (settings.openChatOnMessage && openPayload) {
    // Окно открывается само, но «открылось» — ещё не «прочитано»: за чужим окном или свёрнутым его
    // не видно. Раньше сообщение при этом сразу считалось прочитанным — ни значка в списке, ни
    // уведомления, и узнать о нём можно было, только открыв чат самому. Свёрнутое окно не
    // разворачиваем (не выдёргиваем человека из работы), а отмечаем и мигаем кнопкой.
    const existing = namedWins.get(key);
    const minimized = existing && !existing.isDestroyed() && existing.isMinimized();
    // autoOpened — окно знает, что открылось само: Windows делает его активным, но человек мог и не
    // смотреть, поэтому «прочитано» оно отмечает только после его действия (см. reportReadIfSeen).
    // autoMsg — по какому сообщению окно открылось: удалит его отправитель — окно закроется само.
    const win = minimized ? existing : createWindow(key, file, { ...openPayload, autoOpened: '1', ...(msgId ? { autoMsg: String(msgId) } : {}) }, winSize);
    if (!win.isFocused()) { markUnread(openPayload); callAttention(win); } // фокус окна снимет отметку
    return;
  }

  const targetWin = key ? namedWins.get(key) : null;
  if (targetWin && !targetWin.isDestroyed() && targetWin.isFocused()) return; // уже читает этот чат — не дублируем, и это уже прочитано

  markUnread(openPayload); // не читает прямо сейчас — считается непрочитанным до открытия/фокуса окна
  callAttention(targetWin);
  // Уведомления выключены в настройках — остаются отметка непрочитанного, мигание кнопки и счётчик в трее.
  if (!settings.notifications) return;
  const n = new Notification({ title, body });
  if (msgId) {
    messageNotifications.set(msgId, n);
    // Уведомления, ушедшие в центр уведомлений Windows, событие close не присылают — храним последние 100.
    if (messageNotifications.size > 100) messageNotifications.delete(messageNotifications.keys().next().value);
    const forget = () => { if (messageNotifications.get(msgId) === n) messageNotifications.delete(msgId); };
    n.on('close', forget);
    n.on('click', forget);
  }
  n.on('click', () => {
    if (openPayload) createWindow(key, file, openPayload, winSize, { activate: true });
    else { rosterWin.show(); rosterWin.focus(); }
  });
  n.show();
});

// ---------- Наблюдение за нагрузкой и зависаниями ----------
//
// Жалобы вида «временами грузит компьютер» невозможно разобрать по факту: к
// моменту, когда о них рассказывают, всё уже прошло. Поэтому клиент сам
// замечает два состояния и пишет о них на сервер понятной строкой — в разделе
// «Логи» видно машину, процесс и числа, а не пересказ.
//
//   client_hang        — окно перестало отвечать (зависло)
//   client_hang_over   — отвисло, с длительностью
//   client_high_cpu    — процесс держит высокую загрузку не разово, а подряд
//   client_process_gone — вспомогательный процесс Chromium упал
//
// Пороги намеренно грубые: задача — поймать то, что мешает человеку работать,
// а не собирать телеметрию. Кратковременные всплески (открытие окна, загрузка
// файла) отсекаются требованием нескольких замеров подряд.
const CPU_SAMPLE_MS = 30_000;   // как часто смотрим
const CPU_LIMIT_PERCENT = 40;   // выше этого считаем нагрузкой
const CPU_SAMPLES_TO_ALERT = 3; // столько замеров подряд — тогда сообщаем
const CPU_REPORT_COOLDOWN_MS = 10 * 60_000; // не чаще раза в 10 минут на процесс

const cpuStreak = new Map();     // pid -> сколько замеров подряд выше порога
const cpuReportedAt = new Map(); // pid -> когда в последний раз сообщали

function startResourceWatch() {
  setInterval(() => {
    let metrics;
    try { metrics = app.getAppMetrics(); } catch { return; }
    const alive = new Set();
    for (const m of metrics) {
      alive.add(m.pid);
      const percent = Math.round((m.cpu && m.cpu.percentCPUUsage) || 0);
      if (percent < CPU_LIMIT_PERCENT) { cpuStreak.set(m.pid, 0); continue; }
      const streak = (cpuStreak.get(m.pid) || 0) + 1;
      cpuStreak.set(m.pid, streak);
      if (streak < CPU_SAMPLES_TO_ALERT) continue;
      // Явная проверка на «ещё не сообщали», а не last || 0: с нулём выражение
      // читается как «сообщали в 1970-м» и держится на том, что Date.now()
      // велик. Верно, но случайно.
      const last = cpuReportedAt.get(m.pid);
      if (last !== undefined && Date.now() - last < CPU_REPORT_COOLDOWN_MS) continue;
      cpuReportedAt.set(m.pid, Date.now());
      const memMb = Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024);
      logLocal('client_high_cpu', {
        message: `Процесс «${m.type}» держит ${percent}% ЦП уже ${Math.round(streak * CPU_SAMPLE_MS / 1000)} с (память ${memMb} МБ)`,
        type: m.type, pid: m.pid, percent, memoryMb: memMb,
        seconds: Math.round(streak * CPU_SAMPLE_MS / 1000),
        lowResourceMode: LOW_RESOURCE,
      }, 'WARN');
    }
    // Процессы приходят и уходят — иначе счётчики росли бы вечно.
    for (const pid of [...cpuStreak.keys()]) if (!alive.has(pid)) { cpuStreak.delete(pid); cpuReportedAt.delete(pid); }
  }, CPU_SAMPLE_MS).unref();
}

// Окно перестало отвечать. Electron сообщает об этом сам; нам остаётся не
// потерять событие и померить, сколько оно длилось.
const hangSince = new WeakMap();
function watchWindowHangs(win, name) {
  win.on('unresponsive', () => {
    hangSince.set(win, Date.now());
    logLocal('client_hang', { message: `Окно «${name}» не отвечает`, window: name, lowResourceMode: LOW_RESOURCE }, 'WARN');
  });
  win.on('responsive', () => {
    const started = hangSince.get(win);
    hangSince.delete(win);
    const sec = started ? Math.round((Date.now() - started) / 1000) : null;
    logLocal('client_hang_over', {
      message: `Окно «${name}» снова отвечает${sec !== null ? `, зависало ${sec} с` : ''}`,
      window: name, seconds: sec,
    }, 'INFO');
  });
}

// Имя программы для Windows (AppUserModelID) — то же, что appId сборки (build-config/base.js): им
// установщик помечает ярлык, и по этой паре Windows подписывает уведомления «Искра» с её значком.
// Без вызова Electron называется electron.app.<имя>, ярлыка с таким ID нет — и в уведомлении
// вместо названия программы стояло «electron.app.Electron».
if (process.platform === 'win32') app.setAppUserModelId('ru.lipetskstat.iskra');

app.whenReady().then(() => {
  if (!gotInstanceLock) return; // вторая копия уже выходит — окон и трея не создаём
  trustOrganizationCaInWindows(); // до первого окна: иначе вход на Linux упрётся в сертификат
  createRoster();
  createTray();
  startIdleWatch();
  setupUpdater();
  applyAutoStart();
  // once, а не на каждый did-finish-load: сказать "обновлено" нужно один раз за запуск, а не
  // при каждой перезагрузке страницы (например, после выхода из аккаунта — см. logout).
  rosterWin.webContents.once('did-finish-load', announceVersionIfUpdated);

  // Рендерер вылетел целиком (не просто JS-исключение внутри страницы, а сам процесс окна) —
  // в этот момент он уже не может сам отправить лог на сервер, поэтому только локально.
  app.on('render-process-gone', (event, webContents, details) => {
    logLocal('render_process_gone', { reason: details.reason, exitCode: details.exitCode });
  });

  // Вспомогательные процессы Chromium (GPU, утилиты) падают отдельно от окон и
  // раньше не попадали никуда: пользователь видел «подтормаживает», а следов не
  // оставалось.
  app.on('child-process-gone', (event, details) => {
    logLocal('client_process_gone', {
      message: `Процесс «${details.type}» завершился аварийно: ${details.reason}`,
      type: details.type, reason: details.reason, exitCode: details.exitCode, service: details.serviceName,
    });
  });

  startResourceWatch();

  // Путь для сохранения файлов по умолчанию (настройки клиента). Если задан — сохраняем сразу
  // туда без диалога "Сохранить как"; если нет — Electron сам покажет системный диалог с верно
  // подставленным именем файла (сервер присылает его через Content-Disposition).
  // Если пользователь явно выбрал "Сохранить как..." через ПКМ на файле — pendingSaveAsPath на
  // один раз перебивает и путь по умолчанию, и обычный диалог (см. handleSaveFileAs ниже).
  session.defaultSession.on('will-download', (event, item) => {
    const downloadId = pendingDownloadId;
    const progressWin = pendingDownloadWin;
    pendingDownloadId = null;
    pendingDownloadWin = null;
    const saveAsWin = pendingSaveAsPath ? pendingSaveAsWin : null; // запоминаем ДО очистки ниже

    if (pendingSaveAsPath) {
      item.setSavePath(pendingSaveAsPath);
      pendingSaveAsPath = null;
      pendingSaveAsWin = null;
    } else if (settings.downloadPath) {
      try {
        const dest = path.join(settings.downloadPath, item.getFilename());
        item.setSavePath(dest);
      } catch { /* папка недоступна/удалена — покажется обычный диалог сохранения */ }
    }

    if (downloadId && progressWin && !progressWin.isDestroyed()) {
      const send = (payload) => sendToWindow(progressWin, 'download-progress', { id: downloadId, ...payload });
      item.on('updated', (e, state) => {
        if (state !== 'progressing' || item.isPaused()) return;
        const total = item.getTotalBytes();
        const received = item.getReceivedBytes();
        send({ state: 'progressing', percent: total > 0 ? Math.round((received / total) * 100) : null });
      });
      item.once('done', (e, state) => {
        send({ state: state === 'completed' ? 'completed' : 'failed' });
      });
    } else if (saveAsWin && !saveAsWin.isDestroyed()) {
      // "Сохранить как..." из контекстного меню — своего кольца прогресса на карточке файла тут
      // нет (это разовое сохранение в произвольное место), но об успехе/ошибке всё равно сообщаем.
      item.once('done', (e, state) => {
        sendToWindow(saveAsWin, 'toast', state === 'completed'
          ? { message: 'Файл успешно скачан' }
          : { message: 'Не удалось скачать файл', error: true });
      });
    }
  });
});

app.on('window-all-closed', () => {
  // Приложение живёт в трее — не выходим при закрытии окон
});

app.on('activate', () => {
  if (!rosterWin || rosterWin.isDestroyed()) createRoster();
  else rosterWin.show();
});

// Обычный выход (трей → "Выход", кнопка "Выйти" в диалоге о потере связи) идёт штатным каскадом
// app.quit() — он не спешит, и рендереры живут ещё какое-то время. Тикающий таймер бездействия и
// переподключение WS им на этом отрезке уже ни к чему: окна закрываются.
app.on('before-quit', () => {
  isQuitting = true;
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
  stopRendererReconnects();
});
// Значок в трее снимаем сами, а не надеемся, что это сделает выход процесса: иначе в области
// уведомлений остаётся «призрак», который пропадает, только когда по нему проведут мышью. Тот же
// приём, что в beginShutdown() для завершения сеанса. Если процесс снят принудительно (диспетчер
// задач, TerminateProcess) — тут уже ничего не сделать, это ограничение Windows.
app.on('will-quit', () => {
  if (tray) { try { tray.destroy(); } catch { /* уже снят */ } tray = null; }
});
