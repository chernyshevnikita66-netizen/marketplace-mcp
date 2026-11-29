# Деплой на RU VPS (YOUR_VPS_IP, Ubuntu 26.04, 1 CPU / 0.9 GB + swap 2 GB)

- Код: `/opt/mcp-avito` (rsync с Мака без node_modules и .git), `npm install --omit=dev --ignore-scripts`.
- Chromium: Playwright 1.58 не знает ubuntu26.04 → `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install chromium chromium-headless-shell` + либы через apt.
- Мессенджер запускает браузер с окном → `xvfb-run` (deploy/run-server.sh).
- Сессия и журналы: `/root/.avito-mcp-state.json`, `.avito-mcp-sent.json`, `.avito-mcp-throttle.json`.
- Claude Code: `claude mcp add avito -s user -- ssh -i ~/.ssh/your_key -o IdentitiesOnly=yes -o BatchMode=yes -o ServerAliveInterval=30 root@YOUR_VPS_IP /opt/mcp-avito/run-server.sh`
- Откат на Мак: `claude mcp add avito -s user -e AVITO_SOCKS=127.0.0.1:1088 -- node ~/Documents/mcp-avito-src/dist/mcp/server.js`
- Проверка: `ssh ... /opt/mcp-avito/smoke.sh avito_list_chats '{"limit":3}'`
- Обновить код: `rsync -az --exclude node_modules --exclude .git ./ root@YOUR_VPS_IP:/opt/mcp-avito/`
