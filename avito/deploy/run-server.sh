#!/bin/sh
# Перед стартом гасим прошлые копии (после /mcp Reconnect старые процессы остаются жить)
for p in $(pgrep -f "^node dist/mcp/server.js"); do kill "$p" 2>/dev/null; done
pkill -f "^/usr/bin/xvfb-run .*dist/mcp/server.js" 2>/dev/null
sleep 1
cd /opt/mcp-avito
export AVITO_PYTHON=/usr/bin/python3
exec xvfb-run -a -s "-screen 0 1366x900x24" node dist/mcp/server.js
