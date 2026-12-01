#!/bin/bash
# После установки пакета «Искры» (Astra Linux 1.7/1.8). Шаблон electron-builder: ${executable},
# ${sanitizedProductName} подставляются при сборке (FpmTarget, writeConfigFile).
# Первая часть — стандартная из electron-builder (templates/linux/after-install.tpl): свой сценарий
# её заменяет, поэтому она повторена здесь дословно.

APP_DIR='/opt/${sanitizedProductName}'

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' "$APP_DIR/${executable}" 100 || ln -sf "$APP_DIR/${executable}" '/usr/bin/${executable}'
else
    ln -sf "$APP_DIR/${executable}" '/usr/bin/${executable}'
fi

# SUID chrome-sandbox for Electron 5+
chmod 4755 "$APP_DIR/chrome-sandbox" || true

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# ---- дальше — своё ----

# Корень организации — в системное хранилище: им пользуются служба обновления (Node внутри «Искры»
# доверяет и /etc/ssl/certs) и всё остальное на ПК. Свой файл с узнаваемым именем: при удалении
# пакета убирается только он (postrm), чужие корни не трогаем.
if [ -f "$APP_DIR/resources/rosstat-root-ca.crt" ] && [ -d /usr/local/share/ca-certificates ]; then
    install -m 0644 "$APP_DIR/resources/rosstat-root-ca.crt" /usr/local/share/ca-certificates/iskra-rosstat-root-ca.crt
    update-ca-certificates >/dev/null 2>&1 || true
fi

# Папка машинной политики — только root пишет, остальные читают (как C:\ProgramData\Iskra у Windows:
# чужой config.json служба обновления и клиент не примут — см. policy в main.js и updater).
install -d -m 0755 -o root -g root /etc/iskra

# Обновление без прав сотрудника (аналог задания Iskra\Update): служба от root, таймер 8:30 и 13:00,
# запуск по метке от клиента (команда «обновись» из панели). Файлы — копией из resources/linux: пути
# служб не должны зависеть от того, как пакет разложен внутри /opt.
L="$APP_DIR/resources/linux"
if [ -d /run/systemd/system ] && [ -d "$L/systemd" ]; then
    chmod 0755 "$L/iskra-update.sh" "$L/iskra-vnc.sh" "$L/vnc-accept.sh" "$L/vnc-notify.sh" "$L/iskra-vnc-password.sh" "$L/x11vnc-deb10/x11vnc" || true
    # Команда задать пароль VNC техподдержки: sudo iskra-vnc-password (см. iskra-vnc-password.sh).
    ln -sf "$L/iskra-vnc-password.sh" /usr/sbin/iskra-vnc-password
    for u in iskra-update.service iskra-update.timer iskra-update.path iskra-vnc.service iskra-vnc-gate.service; do
        install -m 0644 "$L/systemd/$u" "/lib/systemd/system/$u"
    done
    install -m 0644 "$L/systemd/iskra.conf" /usr/lib/tmpfiles.d/iskra.conf
    systemd-tmpfiles --create /usr/lib/tmpfiles.d/iskra.conf >/dev/null 2>&1 || true
    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl enable --now iskra-update.timer iskra-update.path >/dev/null 2>&1 || true
    # Удалённый доступ для техподдержки (x11vnc, см. iskra-vnc.sh). Без /etc/iskra/vnc-password служба
    # ждёт и никого не пускает. При обновлении — перезапуск: могли поменяться сценарии.
    # Пароль VNC по умолчанию — «linux» (решение пользователя 2026-12-02): только при первой установке, если
    # файла нет; заданный администратором (sudo iskra-vnc-password) обновление не трогает.
    if [ ! -e /etc/iskra/vnc-password ]; then
        (umask 077; echo linux > /etc/iskra/vnc-password) && chown root:root /etc/iskra/vnc-password && chmod 0600 /etc/iskra/vnc-password
        echo 'Искра: удалённый доступ включён с паролем VNC по умолчанию «linux». Сменить: sudo iskra-vnc-password'
    fi
    systemctl enable iskra-vnc.service >/dev/null 2>&1 || true
    systemctl restart iskra-vnc.service >/dev/null 2>&1 || true
    # Привратник на 5995 (vnc-gate.js): шифрование и пароль до окна согласия. Перезапуск — после x11vnc:
    # до 1.1.37 порт 5995 держал сам x11vnc.
    systemctl enable iskra-vnc-gate.service >/dev/null 2>&1 || true
    systemctl restart iskra-vnc-gate.service >/dev/null 2>&1 || true
fi

exit 0
