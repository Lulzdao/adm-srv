// Разбор машинной политики C:\ProgramData\Iskra\config.json — отдельно от main.js, чтобы проверять
// его обычными тестами без Electron (см. policy.test.js). Что это за файл и зачем — в комментарии
// у readMachinePolicy в main.js.

const EMPTY = Object.freeze({
  serverUrl: null, allowInsecureHttp: false, extraCa: [], source: null,
  vncViewerPath: null, vncPort: null, vncViewerArgs: null, updateProxies: null,
});

// Прокси для задания обновления: только «http://адрес:порт», без логина и пароля (задание работает
// от имени системы, входить ему в прокси нечем). Остальное отбрасываем молча, а не всю политику:
// опечатка в одном адресе не должна отключать адрес сервера и корни.
function parseProxies(value) {
  if (value === undefined || value === null) return null;
  return [].concat(value)
    .filter((p) => typeof p === 'string')
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter((p) => /^http:\/\/[A-Za-z0-9.-]+:\d{1,5}$/.test(p) && Number(p.split(':')[2]) > 0 && Number(p.split(':')[2]) < 65536);
}

/**
 * @param raw       текст файла (как прочитан с диска) или null, если файла нет
 * @param readFile  (путь) => текст — для extraCaFiles; бросает, если файла нет
 * @param source    путь к файлу политики — для журнала и диагностики
 * @returns { policy, error } — error задан, если файл есть, но прочитать его нельзя. Тогда policy
 *          пустая: полуразобранной политике верить нельзя.
 */
function parseMachinePolicy(raw, readFile, source) {
  if (raw === null || raw === undefined) return { policy: EMPTY, error: null };

  // Метка BOM в начале. Её ставят Блокнот Windows 7 при сохранении «в UTF-8» и Windows PowerShell 5.1
  // (Set-Content/Out-File -Encoding UTF8) — то есть как раз то, чем такой файл обычно и готовят.
  // JSON.parse на ней падает, и раньше политика молча не действовала вовсе: клиент уходил на адрес
  // из сборки, а в журнале не было ни строчки о том, почему.
  const text = String(raw).replace(/^\uFEFF/, '');

  let cfg;
  try { cfg = JSON.parse(text); } catch (err) {
    return { policy: EMPTY, error: `не JSON: ${err.message}` };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { policy: EMPTY, error: 'ожидался объект { ... }' };

  const extraCa = [];
  // Корни можно задать и текстом прямо в файле, и путями к .crt — второе удобнее для GPO,
  // которая обычно кладёт рядом готовые файлы.
  for (const pem of [].concat(cfg.extraCaPem || [])) {
    if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) extraCa.push(pem);
  }
  for (const file of [].concat(cfg.extraCaFiles || [])) {
    if (typeof file !== 'string') continue;
    try { extraCa.push(readFile(file)); } catch { /* файла нет — пропускаем */ }
  }

  return {
    policy: {
      serverUrl: typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim() ? cfg.serverUrl.trim() : null,
      // Работа без шифрования — только явным решением администратора и только через политику.
      // Автоматического отката при ошибке сертификата нет намеренно: иначе любой в сети смог бы
      // уронить TLS и заставить клиентов самих перейти на открытый канал.
      allowInsecureHttp: cfg.allowInsecureHttp === true,
      extraCa,
      source,
      // Подключение к ПК сотрудника через UltraVNC (см. remote.js, remote-connect в main.js). Всё
      // необязательно: без этих строк действуют путь, порт и ключи из config.js. Ключи заменяют
      // заданные в сборке целиком — пустой список [] значит «без добавочных ключей».
      vncViewerPath: typeof cfg.vncViewerPath === 'string' && cfg.vncViewerPath.trim() ? cfg.vncViewerPath.trim() : null,
      vncPort: Number.isInteger(cfg.vncPort) && cfg.vncPort > 0 && cfg.vncPort < 65536 ? cfg.vncPort : null,
      vncViewerArgs: Array.isArray(cfg.vncViewerArgs) ? cfg.vncViewerArgs.filter((a) => typeof a === 'string' && a) : null,
      // Через какие прокси задание обновления (updater.js) пробует сервер, если напрямую не вышло.
      // null — список из сборки (config.js UPDATE_PROXIES); [] — только напрямую.
      updateProxies: parseProxies(cfg.updateProxies),
    },
    error: null,
  };
}

module.exports = { parseMachinePolicy };
