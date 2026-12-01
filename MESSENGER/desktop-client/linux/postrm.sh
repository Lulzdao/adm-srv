#!/bin/bash
# После удаления пакета «Искры». ${executable} подставляется при сборке (см. postinst.sh).
# $1 — remove | purge | upgrade | …: при обновлении (upgrade) ничего не убираем — новая версия уже
# поставила своё.

# Стандартная часть electron-builder (templates/linux/after-remove.tpl).
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/usr/bin/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

case "$1" in
  remove|purge)
    # Службы обновления (их ставит postinst копией).
    if [ -d /run/systemd/system ]; then
        systemctl disable --now iskra-update.timer iskra-update.path iskra-vnc.service iskra-vnc-gate.service >/dev/null 2>&1 || true
    fi
    rm -f /lib/systemd/system/iskra-update.service /lib/systemd/system/iskra-update.timer \
          /lib/systemd/system/iskra-update.path /lib/systemd/system/iskra-vnc.service \
          /lib/systemd/system/iskra-vnc-gate.service /usr/lib/tmpfiles.d/iskra.conf
    # Правила межсетевого экрана удалённого доступа (их ставит iskra-vnc.sh, если ufw включён).
    if command -v ufw >/dev/null 2>&1; then
        for _ in 1 2 3 4 5 6 7 8 9 10; do
            num=$(LANG=C ufw status numbered 2>/dev/null | grep 'iskra-vnc' | head -1 | sed -n 's/^\[ *\([0-9]*\)\].*/\1/p')
            [ -n "$num" ] || break
            yes | ufw delete "$num" >/dev/null 2>&1 || break
        done
    fi
    rm -rf /run/iskra
    if [ -L /usr/sbin/iskra-vnc-password ]; then rm -f /usr/sbin/iskra-vnc-password; fi
    systemctl daemon-reload >/dev/null 2>&1 || true
    if [ -f /usr/local/share/ca-certificates/iskra-rosstat-root-ca.crt ]; then
        rm -f /usr/local/share/ca-certificates/iskra-rosstat-root-ca.crt
        update-ca-certificates --fresh >/dev/null 2>&1 || true
    fi
    ;;
esac
# /etc/iskra (машинная политика) остаётся — её кладёт администратор, не пакет.

exit 0
