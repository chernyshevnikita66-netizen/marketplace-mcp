#!/bin/sh
pkill -f "node dist/mcp/serve[r]" ; pkill Xvfb; sleep 1
cd /opt/mcp-avito
( printf "%s\n" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{},\"clientInfo\":{\"name\":\"t\",\"version\":\"1\"}}}" "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}" "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"; sleep 100 ) | timeout 110 ./run-server.sh > /tmp/mcp-test.out 2>/tmp/mcp-test.err
grep -o "\"id\":2.\{0,600\}" /tmp/mcp-test.out || { echo NORESULT; tail -8 /tmp/mcp-test.err; }
