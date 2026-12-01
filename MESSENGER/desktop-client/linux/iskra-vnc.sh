#!/bin/bash
# Удалённый доступ к ПК с Astra Linux для техподдержки — служба iskra-vnc.service (от root). Аналог
# UltraVNC у Windows (uvnc/install-uvnc.ps1): x11vnc к экрану сотрудника.
#
# С 1.1.37 x11vnc слушает только внутри ПК (127.0.0.1:5996). Снаружи порт 5995 держит «привратник»
# (vnc-gate.js, служба iskra-vnc-gate.service): шифрование TLS-PSK с ключом из пароля VNC, проверка
# адреса (vncAllowFrom) и окно согласия сотрудника — уже после проверки пароля.
#
# Как решил пользователь (2026-11-28): общий пароль VNC + ограничение по сети. Поэтому:
#   • пароль — /etc/iskra/vnc-password (одна строка; root:root 0600 — сотрудник его не прочтёт).
#     Нет файла или он открыт другим — служба не пускает никого и ждёт (в журнал — почему);
#   • с каких адресов можно подключаться — политика vncAllowFrom в /etc/iskra/config.json (через
#     запятую: адрес или подсеть a.b.c.d/n). Пусто — с любых. Проверяет привратник; здесь — только
#     правила ufw для порта 5995;
#   • сотрудника спрашивает привратник (vnc-accept.sh): не ответил за 10 с — разрешено (как у UltraVNC);
#     политика vncQueryAccept=true — не ответил → отказ. Режим пишется здесь в /run/iskra/vnc-query.
# Журнал — /var/log/iskra/vnc.log (решения службы и окна согласия), x11vnc.log (сам x11vnc).
set -u
DIR=/opt/Iskra/resources/linux
LOGDIR=/var/log/iskra
RUN=/run/iskra
PORT=5995          # снаружи — привратник
LOCAL_PORT=5996    # x11vnc — только 127.0.0.1
PWFILE=/etc/iskra/vnc-password
POL=/etc/iskra/config.json
mkdir -p "$LOGDIR" "$RUN" && chmod 0755 "$LOGDIR" "$RUN"
log() { echo "$(date '+%F %T') $*" >> "$LOGDIR/vnc.log"; }

# --- какой x11vnc: системный (Astra 1.8 — из репозитория) или из комплекта (Astra 1.7, в её репозитории
# x11vnc нет — x11vnc-deb10/README.md). Путь — только root: каталог /opt/Iskra и файлы в нём ставит пакет.
if [ -x /usr/bin/x11vnc ]; then
  X11VNC=/usr/bin/x11vnc
elif [ -x "$DIR/x11vnc-deb10/x11vnc" ]; then
  X11VNC="$DIR/x11vnc-deb10/x11vnc"
  export LD_LIBRARY_PATH="$DIR/x11vnc-deb10"
  if ! "$X11VNC" -version >/dev/null 2>&1; then
    log "x11vnc из комплекта не запускается (нужен libssl1.1 — это Astra 1.7); поставьте x11vnc из репозитория: apt install x11vnc"
    exec sleep 300
  fi
else
  log 'x11vnc не найден — удалённый доступ выключен (apt install x11vnc)'
  exec sleep 300
fi

# --- пароль ---
if [ ! -s "$PWFILE" ] || [ -L "$PWFILE" ]; then
  log "нет $PWFILE — удалённый доступ выключен (положите пароль: одна строка, root:root, 0600)"
  exec sleep 300
fi
own=$(stat -c %u "$PWFILE"); mode=$(stat -c %a "$PWFILE")
if [ "$own" != 0 ] || [ $((8#$mode & 077)) -ne 0 ]; then
  log "$PWFILE не используется: владелец uid$own, права $mode — нужен root и 0600"
  exec sleep 300
fi
pw=$(head -n1 "$PWFILE" | tr -d '\r\n')
umask 077
"$X11VNC" -storepasswd "$pw" "$RUN/vnc.passwd" >/dev/null 2>&1 || { log 'не удалось подготовить пароль VNC'; exec sleep 300; }
umask 022

# --- политика: верим, только если её меняет один root (как iskra-update.sh) ---
poltext=''
if [ -f "$POL" ] && [ ! -L "$POL" ] && [ "$(stat -c %u "$POL")" = 0 ] && [ $((8#$(stat -c %a "$POL") & 022)) -eq 0 ] \
   && [ "$(stat -c %u /etc/iskra)" = 0 ] && [ $((8#$(stat -c %a /etc/iskra) & 022)) -eq 0 ]; then
  poltext=$(tr -d '\r\n' < "$POL")
fi
pol_str() { printf '%s' "$poltext" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -1; }
pol_bool() { printf '%s' "$poltext" | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*(true|false)" | grep -oE '(true|false)$' | head -1; }

# --- с каких адресов — проверяет привратник (vnc-gate.js); здесь список нужен только для ufw ниже ---
allow=$(pol_str vncAllowFrom)
if [ "$(pol_bool vncQueryAccept)" = true ]; then echo strict > "$RUN/vnc-query"; else echo auto > "$RUN/vnc-query"; fi

# --- межсетевой экран: если ufw включён — открыть порт (только с разрешённых адресов) ---
if command -v ufw >/dev/null 2>&1 && LANG=C ufw status 2>/dev/null | grep -q 'Status: active'; then
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    num=$(LANG=C ufw status numbered 2>/dev/null | grep 'iskra-vnc' | head -1 | sed -n 's/^\[ *\([0-9]*\)\].*/\1/p')
    [ -n "$num" ] || break
    yes | ufw delete "$num" >/dev/null 2>&1 || break
  done
  if [ -n "$allow" ]; then
    IFS=',' read -ra items <<< "$allow"
    for it in "${items[@]}"; do
      it=$(echo "$it" | tr -d ' ')
      [ -n "$it" ] && ufw allow proto tcp from "$it" to any port $PORT comment iskra-vnc >/dev/null 2>&1
    done
  else
    ufw allow $PORT/tcp comment iskra-vnc >/dev/null 2>&1
  fi
fi

log "запуск x11vnc: 127.0.0.1:$LOCAL_PORT (снаружи — привратник на $PORT), адреса: ${allow:-любые}, согласие: $(cat "$RUN/vnc-query")"
# -auth guess: x11vnc сам находит ключ X — и у экрана входа, и у сеанса сотрудника. Сеанс сменился —
# X перезапускается, x11vnc выходит, служба поднимает его снова (Restart=always).
# -localhost и -allow 127.0.0.1: подключается только привратник; пароль VNC x11vnc спрашивает и сам
# (на случай другого пользователя на этом же ПК).
exec "$X11VNC" -display :0 -auth guess -localhost -rfbport $LOCAL_PORT -rfbauth "$RUN/vnc.passwd" -forever -shared \
  -noipv6 -nolookup -noxdamage -allow 127.0.0.1 \
  -afteraccept "$DIR/vnc-notify.sh connected" -gone "$DIR/vnc-notify.sh gone" \
  -o "$LOGDIR/x11vnc.log"
