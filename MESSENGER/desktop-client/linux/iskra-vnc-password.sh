#!/bin/bash
# Задать общий пароль VNC техподдержки на ПК с Astra Linux и включить удалённый доступ:
#
#   sudo iskra-vnc-password            — спросит пароль дважды (на экран не выводится);
#   echo 'ПАРОЛЬ' | sudo iskra-vnc-password --stdin   — из своего сценария установки.
#
# При первой установке пакет ставит пароль по умолчанию «linux» (решение пользователя 2026-12-02) — этой
# командой его меняют. Пароль — /etc/iskra/vnc-password (root, 0600). Только латиница, цифры и знаки, не
# длиннее 8: x11vnc берёт 8 байт, а русская буква — два байта, и пароль молча обрезался бы.
# С 1.1.37 из него же выводится ключ шифрования соединения (привратник vnc-gate.js).
set -u
PWFILE=/etc/iskra/vnc-password
if [ "$(id -u)" != 0 ]; then echo 'Нужны права root: sudo iskra-vnc-password' >&2; exit 1; fi

if [ "${1:-}" = --stdin ]; then
  IFS= read -r pw || true
else
  IFS= read -r -s -p 'Пароль VNC для техподдержки (латиница, цифры, знаки; до 8 символов): ' pw; echo
  IFS= read -r -s -p 'Ещё раз: ' pw2; echo
  if [ "$pw" != "$pw2" ]; then echo 'Пароли не совпадают — ничего не изменено.' >&2; exit 1; fi
fi
pw=${pw%$'\r'}
if [ -z "$pw" ]; then echo 'Пустой пароль — ничего не изменено.' >&2; exit 1; fi
if ! printf '%s' "$pw" | LC_ALL=C grep -qx '[!#-~]*'; then
  echo 'В пароле — только латиница, цифры и знаки (без пробелов, кавычек и русских букв) — ничего не изменено.' >&2; exit 1
fi
if [ "$(printf '%s' "$pw" | LC_ALL=C wc -c)" -gt 8 ]; then echo 'Пароль длиннее 8 символов: x11vnc его обрежет — ничего не изменено.' >&2; exit 1; fi

install -d -m 0755 -o root -g root /etc/iskra
umask 077
tmp=$(mktemp /etc/iskra/.vnc-password.XXXXXX) || exit 1
printf '%s\n' "$pw" > "$tmp" && chown root:root "$tmp" && chmod 0600 "$tmp" && mv -f "$tmp" "$PWFILE" || { rm -f "$tmp"; echo 'Не удалось записать пароль.' >&2; exit 1; }

if [ -d /run/systemd/system ]; then
  systemctl restart iskra-vnc.service iskra-vnc-gate.service >/dev/null 2>&1 || true
fi
echo "Пароль записан в $PWFILE, удалённый доступ включён."
echo 'С каких адресов можно подключаться — "vncAllowFrom" в /etc/iskra/config.json (подсеть отдела ИТ).'
