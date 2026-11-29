/**
 * Защита от ограничений Авито (429) и бана IP.
 * - Случайная пауза между переходами по страницам (не «метроном»).
 * - Окно: не больше MAX_PER_WINDOW переходов за WINDOW_MS.
 * - Автостоп: при 429 / «доступ ограничен» / тайм-ауте — пауза с удвоением (15 → 30 → 60 мин).
 * Состояние общее для всех процессов MCP: ~/.avito-mcp-throttle.json.
 * Лежит вне dist/, чтобы пересборка tsc не затёрла.
 */
import fs from 'fs';

const STATE = (process.env.HOME || '') + '/.avito-mcp-throttle.json';
const GAP_MIN_MS = Number(process.env.AVITO_GAP_MIN_MS || 8000);
const GAP_MAX_MS = Number(process.env.AVITO_GAP_MAX_MS || 15000);
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = Number(process.env.AVITO_MAX_PER_10MIN || 30);
const BACKOFF_STEPS_MIN = [15, 30, 60];

function load() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { navs: [], blockedUntil: 0, level: 0 }; }
}
function save(s) { try { fs.writeFileSync(STATE, JSON.stringify(s)); } catch {} }
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function status() {
  const s = load(); const now = Date.now();
  return { blockedForSec: Math.max(0, Math.round((s.blockedUntil - now) / 1000)), navsLast10min: s.navs.filter(t => now - t < WINDOW_MS).length, limit: MAX_PER_WINDOW, level: s.level };
}

async function beforeNav() {
  let s = load(); const now = Date.now();
  if (s.blockedUntil > now) {
    const sec = Math.round((s.blockedUntil - now) / 1000);
    throw new Error(`Авито ограничил доступ — автопауза ещё ${Math.ceil(sec / 60)} мин (${sec} с). Не повторять раньше.`);
  }
  s.navs = s.navs.filter(t => now - t < WINDOW_MS);
  if (s.navs.length >= MAX_PER_WINDOW) {
    const waitSec = Math.ceil((s.navs[0] + WINDOW_MS - now) / 1000);
    throw new Error(`Лимит ${MAX_PER_WINDOW} страниц за 10 мин исчерпан — повтори через ${waitSec} с.`);
  }
  const last = s.navs[s.navs.length - 1] || 0;
  const gap = GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS);
  const wait = last + gap - now;
  if (wait > 0) await sleep(wait);
  s = load(); s.navs = s.navs.filter(t => Date.now() - t < WINDOW_MS); s.navs.push(Date.now()); save(s);
}

function markBlocked(reason) {
  const s = load();
  const min = BACKOFF_STEPS_MIN[Math.min(s.level, BACKOFF_STEPS_MIN.length - 1)];
  s.blockedUntil = Date.now() + min * 60000; s.level = Math.min(s.level + 1, BACKOFF_STEPS_MIN.length - 1);
  save(s);
  return new Error(`Авито ограничил доступ (${reason}) — автопауза ${min} мин. Не повторять раньше.`);
}
function markOk() { const s = load(); if (s.level) { s.level = 0; save(s); } }

async function looksBlocked(page, resp) {
  if (resp && resp.status() === 429) return '429';
  try {
    const t = (await page.title()) || '';
    if (/Доступ ограничен|too many requests/i.test(t)) return 'страница «доступ ограничен»';
  } catch {}
  return null;
}

/** Оборачивает page.goto: пауза до перехода, проверка блокировки после. Идемпотентно. */
export function wrapGoto(page) {
  if (page.__throttled) return page;
  const orig = page.goto.bind(page);
  page.goto = async (url, opts) => {
    await beforeNav();
    let resp;
    try { resp = await orig(url, opts); }
    catch (e) {
      if (/Timeout/i.test(e.message)) throw markBlocked('тайм-аут загрузки');
      throw e;
    }
    const why = await looksBlocked(page, resp);
    if (why) throw markBlocked(why);
    markOk();
    return resp;
  };
  page.__throttled = true;
  return page;
}

/** Похожесть текстов (overlap по словным триграммам) — против одинаковых рассылок. */
export function similarity(a, b) {
  const grams = t => { const w = t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean); const g = new Set(); for (let i = 0; i + 2 < w.length; i++) g.add(w.slice(i, i + 3).join(' ')); return g; };
  const A = grams(a), B = grams(b); if (!A.size || !B.size) return 0;
  let inter = 0; for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size); // доля совпадения меньшего текста (ловит и частичные копии)
}
