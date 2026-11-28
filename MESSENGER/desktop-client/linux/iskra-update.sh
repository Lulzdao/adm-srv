#!/bin/bash
# Обновление «Искры» на Astra Linux от root — то, что запускает служба iskra-update.service (таймер
# iskra-update.timer: 8:30 и 13:00 со случайным сдвигом; iskra-update.path: метка от клиента по команде
# из панели). Аналог iskra-update.ps1 у Windows:
#   1. Сама «Искра» в режиме Node (updater.js) узнаёт выложенную версию, качает .deb в закрытую папку
#      /var/cache/iskra-update и сверяет sha512. В обычный день на этом всё и кончается.
#   2. Отсюда ставится пакет (apt-get, см. шаг 3). Перед этим работающие окна «Искры» у сотрудников закрываются
#      (иначе файлы меняются под работающей программой), после — открываются снова, свёрнутыми.
# Журнал — /var/log/iskra/updater.log (общий с updater.js; строки те же, что у Windows, — их разбирает
# updater-status.js для панели «Клиенты»).
set -u
ROOT=/opt/Iskra
EXE="$ROOT/iskra"
LOG=/var/log/iskra/updater.log
CACHE=/var/cache/iskra-update

mkdir -p /var/log/iskra && chmod 0755 /var/log/iskra
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%S.000Z) $*" >> "$LOG"; }

# Машинной политике (адрес сервера, корни, http) верим, только если она root:… и никто, кроме root, её
# не меняет. Чужую — в сторону: её не прочтут ни updater.js, ни клиент (как Test-TrustedPolicy в Windows).
POL=/etc/iskra/config.json
if [ -e "$POL" ] || [ -L "$POL" ]; then
  own=$(stat -c %u "$POL" 2>/dev/null || echo '?'); mode=$(stat -c %a "$POL" 2>/dev/null || echo 777)
  dirown=$(stat -c %u /etc/iskra 2>/dev/null || echo '?'); dirmode=$(stat -c %a /etc/iskra 2>/dev/null || echo 777)
  if [ -L "$POL" ] || [ "$own" != 0 ] || [ $((8#$mode & 022)) -ne 0 ] || [ "$dirown" != 0 ] || [ $((8#$dirmode & 022)) -ne 0 ]; then
    aside="$POL.untrusted-$(date +%Y%m%d-%H%M%S)"
    mv -f "$POL" "$aside" 2>/dev/null || aside='(not moved)'
    log "policy ignored: $POL is owned by uid$own mode $mode, not root-only; moved to $aside"
  fi
fi

if [ ! -x "$EXE" ] || [ ! -f "$ROOT/resources/app.asar" ]; then
  log "no program exe in $ROOT"
  exit 1
fi

# --- 1. узнать и скачать ---
out=$(ELECTRON_RUN_AS_NODE=1 "$EXE" "$ROOT/resources/app.asar/updater.js" 2>/dev/null)
code=$?
val() { printf '%s\n' "$out" | sed -n "s/^$1=//p" | tail -1; }
update=$(val update)
if [ -z "$update" ]; then log "updater gave no answer, exit code $code"; fi
[ "$update" = 1 ] || exit "$code"
installer=$(val installer); dir=$(val dir); version=$(val version)

# Пакет обязан лежать в папке, которую создал updater.js; любой другой путь — не то, что мы скачивали.
case "$dir" in
  "$CACHE"/iskra-update-*) ;;
  *) log "refused: unexpected installer path '$installer'"; exit 1 ;;
esac
if [ "$(dirname -- "$installer")" != "$dir" ] || [ "${installer%.deb}" = "$installer" ] || [ ! -f "$installer" ] || [ -L "$installer" ]; then
  log "refused: unexpected installer path '$installer'"
  exit 1
fi

# Встанет ли пакет — до того, как закрывать окна сотрудников. Пробный прогон apt: зависимости нового
# пакета должны быть в системе (или в доступном репозитории). Не встанет — «Искра» не тронута, причина в журнале.
if ! sim=$(LANG=C apt-get install -s --no-install-recommends "$installer" 2>&1); then
  echo "$sim" | tail -6 >> "$LOG"
  log "install $version: exit code 100 (зависимости пакета не выполняются — установка не начиналась)"
  rm -rf -- "$dir"
  exit 1
fi

# --- 2. закрыть «Искру» у сотрудников, запомнив, кому вернуть ---
relaunch=$(mktemp -d)
n=0
for pid in $(pgrep -x iskra 2>/dev/null); do
  [ "$(readlink -f /proc/$pid/exe 2>/dev/null)" = "$(readlink -f "$EXE")" ] || continue
  tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null | grep -q -- '--type=' && continue   # служебные процессы Chromium
  user=$(stat -c %U /proc/$pid 2>/dev/null) || continue
  [ "$user" = root ] && continue
  env_file="$relaunch/$n"
  echo "USER_NAME=$user" > "$env_file"
  if ! tr '\0' '\n' < /proc/$pid/environ 2>/dev/null | grep -E '^(DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|HOME|LANG|XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP)=' >> "$env_file"; then
    # Окружение процесса не прочиталось (строгий запрет ptrace) — берём из сеанса logind: экран,
    # ~/.Xauthority, шина пользователя.
    uid=$(id -u "$user"); home=$(getent passwd "$user" | cut -d: -f6)
    sess=$(loginctl list-sessions --no-legend 2>/dev/null | awk -v u="$user" '$3==u{print $1}' | head -1)
    disp=$(loginctl show-session "$sess" -p Display --value 2>/dev/null)
    { echo "DISPLAY=${disp:-:0}"; echo "XAUTHORITY=$home/.Xauthority"; echo "HOME=$home"
      echo "XDG_RUNTIME_DIR=/run/user/$uid"; echo "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus"; } >> "$env_file"
  fi
  kill -TERM "$pid" 2>/dev/null
  n=$((n + 1))
done
for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -x iskra >/dev/null 2>&1 || break; sleep 1; done
pkill -KILL -x iskra 2>/dev/null

# --- 3. поставить ---
# apt-get, а не dpkg -i: при невыполнимой зависимости apt отказывает заранее и ничего не меняет, а dpkg
# оставил бы пакет недонастроенным (программа не запустится). Без рекомендуемых (x11vnc и т. п.): их
# установка — дело администратора; репозиторием на ПК бывает диск, которого в приводе нет.
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --allow-downgrades -o Dpkg::Options::=--force-confold "$installer" >> "$LOG" 2>&1
rc=$?
log "install $version: exit code $rc"
rm -rf -- "$dir"

# --- 4. вернуть «Искру» сотрудникам (и при неудаче: её закрыли выше) ---
for env_file in "$relaunch"/*; do
  [ -f "$env_file" ] || continue
  user=$(sed -n 's/^USER_NAME=//p' "$env_file")
  envs=$(grep -v '^USER_NAME=' "$env_file" | tr '\n' ' ')
  # setsid + KillMode=process в службе: окно переживает завершение службы.
  # shellcheck disable=SC2086
  runuser -u "$user" -- env -i PATH=/usr/local/bin:/usr/bin:/bin $envs setsid "$EXE" --hidden >/dev/null 2>&1 < /dev/null &
done
rm -rf -- "$relaunch"

[ "$rc" = 0 ] && exit 0
exit 1
