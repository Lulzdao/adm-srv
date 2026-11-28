#!/bin/bash
# Сотруднику — короткое уведомление: техподдержка подключилась / отключилась (x11vnc -afteraccept / -gone).
set -u
case "${1:-}" in
  connected) text="К компьютеру подключилась техническая поддержка (адрес ${RFB_CLIENT_IP:-?})." ;;
  gone) text='Техническая поддержка отключилась.' ;;
  *) exit 0 ;;
esac
echo "$(date '+%F %T') ${1}: ${RFB_CLIENT_IP:-?}" >> /var/log/iskra/vnc.log
for s in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
  [ "$(loginctl show-session "$s" -p Class --value 2>/dev/null)" = user ] || continue
  [ "$(loginctl show-session "$s" -p State --value 2>/dev/null)" = active ] || continue
  user=$(loginctl show-session "$s" -p Name --value)
  disp=$(loginctl show-session "$s" -p Display --value)
  [ -n "$disp" ] || continue
  home=$(getent passwd "$user" | cut -d: -f6)
  uid=$(id -u "$user")
  (runuser -u "$user" -- env DISPLAY="$disp" XAUTHORITY="$home/.Xauthority" XDG_RUNTIME_DIR="/run/user/$uid" \
    fly-dialog --caption 'Искра — удалённый доступ' --passivepopup "$text" 8 >/dev/null 2>&1 &)
done
exit 0
