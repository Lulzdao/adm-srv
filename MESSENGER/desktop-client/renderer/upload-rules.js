// Можно ли отправить файл — проверка ДО загрузки на сервер (просьба пользователя 2026-12-01: раньше
// о запрещённом типе файла человек узнавал, только когда файл уже начал уходить на сервер).
// Правила — с сервера (GET /api/upload-rules: { mode: 'block' | 'allow', extensions, maxMb }), их
// задаёт администратор в веб-панели. Расширение считается так же, как на сервере (cleanUploadName и
// isUploadAllowed в server.js), — сервер всё равно проверяет сам, здесь только предупреждение заранее.
//
// Подключается в окно чата и в главный процесс (main.js, «Отправить файл…» из списка); для теста —
// обычный модуль Node (см. upload-rules.test.js).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.UploadRules = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function cleanName(raw) {
    // eslint-disable-next-line no-control-regex
    return String(raw || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 150) || 'file';
  }
  const extOf = (name) => cleanName(name).split('.').pop().toLowerCase();

  // Что не так с файлом { name, size } — строка для человека, или null, если можно отправлять.
  // rules нет (старый сервер, нет связи) — не мешаем: решит сервер.
  function problem(file, rules) {
    if (!rules || !Array.isArray(rules.extensions)) return null;
    const name = String(file.name || '');
    const hasExt = cleanName(name).includes('.');
    const ext = extOf(name);
    const inList = rules.extensions.includes(ext);
    const allowed = rules.mode === 'allow' ? inList : !inList;
    if (!allowed) {
      return hasExt ? `файлы «.${ext}» запрещены к отправке администратором` : 'файлы без расширения запрещены к отправке администратором';
    }
    if (rules.maxMb && file.size > rules.maxMb * 1024 * 1024) return `файл больше ${rules.maxMb} МБ — такие отправлять нельзя`;
    if (file.size === 0) return 'файл пустой';
    return null;
  }

  return { problem, extOf };
});
