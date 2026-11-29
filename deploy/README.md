# Запуск на маленьком VPS (1 ядро, около 1 ГБ RAM)

Как Avito, Taobao и DobroPost живут на одном сервере.

## Один Chromium на сервер

`browser-lock.mjs` положить в `/opt/mcp-shared/`. В run-скриптах задать `MCP_BROWSER_LOCK=/opt/mcp-shared/browser-lock.mjs`: серверы Taobao и DobroPost берут замок перед запуском браузера и отпускают, когда браузер закрывается после 5 минут простоя. Для Avito в `dist/core/browser.js` замок берётся в `initialize()`, отпускается в `close()`, а браузер закрывается после `AVITO_IDLE_MS` (10 минут) простоя.

## run-скрипт MCP

```sh
#!/bin/sh
for p in $(pgrep -f "^node /opt/mcp-taobao/server.js"); do kill "$p"; done   # гасим старые копии после Reconnect
export MCP_BROWSER_LOCK=/opt/mcp-shared/browser-lock.mjs TB_CHANNEL=chromium DP_CHANNEL=chromium
exec xvfb-run -a -s "-screen 0 1366x900x24" node /opt/mcp-taobao/server.js "$@"
```

Подключение: `claude mcp add taobao -s user -- ssh -i ~/.ssh/key -o BatchMode=yes root@VPS /opt/mcp-taobao/run-server.sh`.

## Перенос входов с Мака

Экспорт `context.storageState()` из профиля на Маке, на сервере `addCookies` и `localStorage.setItem` в постоянный профиль Chromium. Сам профиль Chrome с Мака на Linux не переносится: куки зашифрованы Keychain.

## Проверки входа, QR и коды

Xvfb `:99` и `x11vnc -localhost -rfbport 5901 -passwd …`. На Маке открыть `ssh -L 5901:localhost:5901 root@VPS` и `open vnc://localhost:5901`: окно браузера сервера видно в «Общем экране», код или QR вводит человек.

## Groq с российского IP

Groq, OpenRouter и Anthropic отвечают с российского IP кодом 403. Решение: SSH-туннель на зарубежный VPS ключом с ограничением `restrict,port-forwarding,permitopen="api.groq.com:443"` (пользователь `tunnel` с nologin), сервис systemd `ssh -N -D 127.0.0.1:1090`, в `.env` задать `GROQ_SOCKS=127.0.0.1:1090`. Тогда `sync.mjs` ходит в Groq через curl по socks5.

## cron

`17 */3 * * * /opt/mcp-dobropost/run-sync.sh` (flock плюс xvfb-run, лог в `~/.mcp-dobropost/sync.log`).
