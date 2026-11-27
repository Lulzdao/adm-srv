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
        systemctl disable --now iskra-update.timer iskra-update.path >/dev/null 2>&1 || true
    fi
    rm -f /lib/systemd/system/iskra-update.service /lib/systemd/system/iskra-update.timer \
          /lib/systemd/system/iskra-update.path /usr/lib/tmpfiles.d/iskra.conf
    rm -rf /run/iskra
    systemctl daemon-reload >/dev/null 2>&1 || true
    if [ -f /usr/local/share/ca-certificates/iskra-rosstat-root-ca.crt ]; then
        rm -f /usr/local/share/ca-certificates/iskra-rosstat-root-ca.crt
        update-ca-certificates --fresh >/dev/null 2>&1 || true
    fi
    ;;
esac
# /etc/iskra (машинная политика) остаётся — её кладёт администратор, не пакет.

exit 0
