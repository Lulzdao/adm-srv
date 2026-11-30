# x11vnc для Astra Linux 1.7 (из Debian 10 «buster»)

В репозитории Astra 1.7 с установочного диска x11vnc нет (в 1.8 есть). Astra 1.7 построена на
Debian 10, поэтому здесь — x11vnc и его библиотека libvncserver из Debian 10, без изменений:

| Файл | Из пакета Debian | sha256 файла |
|---|---|---|
| `x11vnc` | `x11vnc_0.9.13-6+deb10u1_amd64.deb` (`/usr/bin/x11vnc`) | `5d31ad9d2c8197bdccf54312c726ae4287f002c18751f1e7684fcc5aa61ceec0` |
| `libvncserver.so.1` | `libvncserver1_0.9.11+dfsg-1.3+deb10u5_amd64.deb` (последнее исправление безопасности buster) | `4bc92aa93a0b6194ce7e9ccafe1c2dd81bfa9b8019140982f06c1c69f8465e51` |

Пакеты скачаны 2026-11-28 с archive.debian.org (`debian/pool/main/x/x11vnc/`,
`debian-security/pool/updates/main/libv/libvncserver/`); sha256 пакетов:
`03af4596…1b05` (x11vnc), `c392a218…3818` (libvncserver1).

`linux/iskra-vnc.sh` берёт системный x11vnc, если он установлен (Astra 1.8 — из репозитория), а иначе этот,
с `LD_LIBRARY_PATH` на эту папку. Остальные библиотеки (libssl1.1, libjpeg62-turbo, libX…) в Astra 1.7 есть.
На Astra 1.8 этот x11vnc не запустится (там нет libssl1.1) — там нужен системный.

Лицензия: GPL версии 2 или новее (x11vnc и libvncserver) — тексты в `copyright-x11vnc.txt` и
`copyright-libvncserver1.txt`, исходники — в архиве Debian по тем же версиям пакетов.
