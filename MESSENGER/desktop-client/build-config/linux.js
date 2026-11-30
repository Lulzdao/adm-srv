// Сборка для Astra Linux 1.7 и 1.8 (пакет .deb, x64).
//
// Electron 22.3.27 — тот же, что у сборки win7, и по той же причине: он последний, что работает на
// самой старой системе парка. Его Linux-сборка требует glibc не новее 2.17 и libstdc++ несёт с собой
// (проверено по бинарникам 2026-11-27), а у Astra 1.7 (основа Debian 10) glibc 2.28, у 1.8 (Debian 12)
// — 2.36. Поэтому пакет один на обе версии. Более новые Electron требуют glibc 2.31 — на 1.7 не пойдут.
//
// Собирается ТОЛЬКО на Linux (electron-builder делает .deb через fpm, на Windows его нет) — на ВМ с
// Astra, см. adm-srv/context/iskra-astra в базе знаний.
//
// Что ставит пакет кроме самого приложения — каталог linux/ (сценарии postinst/postrm, обновление
// от root, удалённый доступ); он попадает в resources/linux обычными файлами, как updater/ и uvnc/ у
// Windows.

const base = require('./base');
const feedUrl = require('./feed');

module.exports = {
  appId: base.appId,
  // Латиницей: от productName зависит каталог установки /opt/<имя>, а в нём живут сценарии служб
  // systemd (обновление, удалённый доступ) — пути в них надёжнее без кириллицы. На виду у сотрудника
  // всё равно «Искра»: так подписан ярлык в меню (desktop.Name ниже). Данные пользователя
  // (~/.config/<имя>) от этого не зависят — их имя берётся из package.json приложения.
  productName: 'Iskra',
  electronVersion: '22.3.27',
  directories: { output: 'dist/linux' },
  // Значок окна и трея на Linux — PNG (icon.ico там не читается).
  files: [...base.files, 'build/icon.png', 'tray-icon-fallback.png'],
  extraResources: ['rosstat-root-ca.crt', { from: 'linux', to: 'linux' }],
  // Свой адрес обновлений — как у win7/win10: клиент Linux не должен увидеть установщик Windows.
  publish: [{ provider: 'generic', url: feedUrl('linux') }],
  // homepage обязателен для .deb (поле Homepage пакета) — адрес сервера «Искры».
  extraMetadata: { buildTrack: 'linux', homepage: require('../config').SERVER_URL },
  linux: {
    target: [{ target: 'deb', arch: ['x64'] }],
    icon: 'build/icon.png',
    // Латиницей: имя файла программы и команда запуска (/usr/bin/iskra).
    executableName: 'iskra',
    category: 'Network;InstantMessaging',
    synopsis: 'Искра — мессенджер Липецкстата',
    description: 'Корпоративный мессенджер «Искра»: переписка, файлы, объявления.',
    maintainer: 'Липецкстат, отдел ИТ',
    vendor: 'Липецкстат',
    desktop: { Name: 'Искра', 'Name[ru]': 'Искра', GenericName: 'Мессенджер' },
  },
  deb: {
    packageName: 'iskra-desktop',
    // Сверх того, что electron-builder добавляет сам (gtk3, nss, notify, xss, xtst, xdg-utils, …):
    // ca-certificates — корень организации ставится в системное хранилище (postinst).
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0',
      'libuuid1', 'libsecret-1-0', 'ca-certificates'],
    // x11vnc — удалённый доступ для техподдержки (linux/iskra-vnc.sh). Не обязательной зависимостью: в
    // репозитории Astra 1.7 его нет, и пакет бы не встал. Там iskra-vnc.sh берёт x11vnc из комплекта
    // (linux/x11vnc-deb10), на 1.8 apt поставит системный из рекомендуемых.
    recommends: ['x11vnc'],
    afterInstall: 'linux/postinst.sh',
    afterRemove: 'linux/postrm.sh',
  },
  artifactName: 'iskra-desktop_${version}_amd64.${ext}',
};
