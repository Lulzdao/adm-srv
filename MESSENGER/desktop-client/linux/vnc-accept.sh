#!/bin/bash
# Окно согласия сотрудника на подключение техподдержки (x11vnc -accept): код 0 — пустить, иначе отказ.
# Никто не вошёл (экран входа) — спросить некого, пускаем (как QueryIfNoLogon=0 у UltraVNC).
# Сотрудник не ответил за 10 с — пускаем; политика vncQueryAccept=true (файл /run/iskra/vnc-query =
# strict) — отказ. Решение — в /var/log/iskra/vnc.log.
set -u
ip=${RFB_CLIENT_IP:-?}
log() { echo "$(date '+%F %T') $*" >> /var/log/iskra/vnc.log; }
mode=$(cat /run/iskra/vnc-query 2>/dev/null || echo auto)

sess=''
for s in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
  [ "$(loginctl show-session "$s" -p Class --value 2>/dev/null)" = user ] || continue
  [ "$(loginctl show-session "$s" -p Type --value 2>/dev/null)" = x11 ] || continue
  [ "$(loginctl show-session "$s" -p State --value 2>/dev/null)" = active ] || continue
  sess=$s
  break
done
if [ -z "$sess" ]; then
  log "подключение с $ip: на ПК никто не вошёл — пущено без вопроса"
  exit 0
fi

user=$(loginctl show-session "$sess" -p Name --value)
disp=$(loginctl show-session "$sess" -p Display --value)
home=$(getent passwd "$user" | cut -d: -f6)
uid=$(id -u "$user")
tail='Без ответа через 10 секунд подключение будет разрешено.'
[ "$mode" = strict ] && tail='Без ответа через 10 секунд подключение будет отклонено.'
text="Запрос на подключение от технической поддержки Липецкстата (адрес $ip).

Разрешить удалённое управление этим компьютером?

$tail"
runuser -u "$user" -- env DISPLAY="${disp:-:0}" XAUTHORITY="$home/.Xauthority" XDG_RUNTIME_DIR="/run/user/$uid" \
  timeout 10 fly-dialog --caption 'Искра — удалённый доступ' --yesno "$text" >/dev/null 2>&1
rc=$?
case "$rc" in
  0) log "подключение с $ip: $user разрешил"; exit 0 ;;
  124)
    if [ "$mode" = strict ]; then log "подключение с $ip: $user не ответил — отказ (vncQueryAccept)"; exit 1; fi
    log "подключение с $ip: $user не ответил — разрешено"
    exit 0
    ;;
  *) log "подключение с $ip: $user отказал (код $rc)"; exit 1 ;;
esac
