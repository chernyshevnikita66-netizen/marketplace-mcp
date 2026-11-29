/**
 * Общий «замок» на браузер для MCP на маленьком сервере (889 МБ RAM): одновременно живёт один Chromium.
 * acquire(name) ждёт, пока замок держит другой живой процесс; release() снимает свой замок.
 * Замок мёртвого процесса или старше MAX_HOLD_MS считается протухшим и забирается.
 */
import fs from "fs";
const LOCK = process.env.MCP_BROWSER_LOCK_FILE || "/tmp/mcp-browser.lock";
const MAX_HOLD_MS = Number(process.env.MCP_BROWSER_LOCK_MAX_MS || 45 * 60 * 1000);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const read = () => { try { return JSON.parse(fs.readFileSync(LOCK, "utf8")); } catch { return null; } };
let held = false;

export async function acquire(name, { timeoutMs = 20 * 60 * 1000 } = {}) {
  const until = Date.now() + timeoutMs;
  let announced = false;
  for (;;) {
    try {
      fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, name, at: Date.now() }), { flag: "wx" });
      held = true; return;
    } catch (e) { if (e.code !== "EEXIST") throw e; }
    const cur = read();
    if (!cur || cur.pid === process.pid || !alive(cur.pid) || Date.now() - cur.at > MAX_HOLD_MS) {
      try { fs.unlinkSync(LOCK); } catch { }
      continue;
    }
    if (Date.now() > until) throw new Error(`Браузер занят (${cur.name}, pid ${cur.pid}) дольше ${Math.round(timeoutMs / 60000)} мин, попробуй позже`);
    if (!announced) { console.error(`[browser-lock] ${name} ждёт, браузер занят: ${cur.name}`); announced = true; }
    await new Promise(r => setTimeout(r, 2000));
  }
}

export function release() {
  if (!held) return;
  const cur = read();
  if (cur && cur.pid === process.pid) { try { fs.unlinkSync(LOCK); } catch { } }
  held = false;
}

for (const sig of ["exit", "SIGINT", "SIGTERM"]) process.on(sig, () => { release(); if (sig !== "exit") process.exit(0); });
