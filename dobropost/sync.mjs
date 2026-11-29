#!/usr/bin/env node
/**
 * Таобао → DobroPost: находит отправленные заказы Таобао с трек-номером и заводит
 * на каждый товар карточку «Ожидается» в кабинете DobroPost.
 *
 *   node sync.mjs            — боевой прогон
 *   node sync.mjs --dry      — всё посчитать и заполнить формы, но не создавать карточки
 *
 * Состояние: ~/.mcp-dobropost/sync-state.json (какие заказы/треки уже заведены, дата старта).
 * Берёт только заказы, созданные после первого запуска (или SYNC_SINCE=YYYY-MM-DD).
 * Название по-русски пишет бесплатная модель на Groq (GROQ_API_KEYS в ~/.mcp-dobropost/.env); если Groq не ответил и задан ANTHROPIC_API_KEY — Claude.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const TB = process.env.TB_SERVER || path.join(here, '../taobao/server.js');
const DP = path.join(here, 'server.js');
const HOME = path.join(os.homedir(), '.mcp-dobropost');
const STATE = path.join(HOME, 'sync-state.json');
const DRY = process.argv.includes('--dry');
fs.mkdirSync(HOME, { recursive: true });
// ~/.mcp-dobropost/.env: GROQ_API_KEYS=k1,k2,k3  GROQ_MODEL=...  (ключи не в репозитории)
try { for (const l of fs.readFileSync(path.join(HOME, '.env'), 'utf8').split('\n')) { const m = l.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim(); } } catch { }

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

function cli(server, tool, args = {}) {
  const out = execFileSync('node', [server, 'cli', tool, JSON.stringify(args)], { encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 });
  const i = out.indexOf('{'); // в stdout бывают посторонние строки до JSON
  return JSON.parse(out.slice(i));
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { }
  return { since: process.env.SYNC_SINCE || new Date().toISOString().slice(0, 10), done: {} };
}
const saveState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 1));

function notify(title, text) {
  try { execFileSync('osascript', ['-e', `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`]); } catch { }
}

const SYSTEM = 'Ты пишешь наименование товара для карточки посылки на складе-посреднике и таможенной декларации. Ответ: одна строка на русском, 4–8 слов, не длиннее 60 символов: что это за вещь, для кого (мужское/женское, если ясно), материал и цвет. Без брендов, маркетинга, кавычек и точки в конце. Строго от 4 до 8 слов. Примеры: «джинсы мужские чёрные клёш хлопковые», «ботинки мужские кожаные чёрные на молнии». Только наименование, без пояснений.';

/** Бесплатно: Groq (OpenAI-совместимый), ключи по кругу при 429/ошибке. */
async function viaGroq(user) {
  const keys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);
  let last;
  const body = JSON.stringify({ model: process.env.GROQ_MODEL || 'qwen/qwen3.8-27b', temperature: 0.2, max_tokens: 1500, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] });
  for (const key of keys) {
    let r;
    if (process.env.GROQ_SOCKS) {
      // С российского IP Groq отвечает 403 — идём через SOCKS-туннель (curl умеет socks5, fetch нет)
      try {
        const out = execFileSync('curl', ['-s', '-m', '60', '--socks5-hostname', process.env.GROQ_SOCKS, '-w', '\n%{http_code}', '-H', `authorization: Bearer ${key}`, '-H', 'content-type: application/json', '--data-binary', '@-', 'https://api.groq.com/openai/v1/chat/completions'], { input: body, encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
        const i = out.lastIndexOf('\n'); const status = Number(out.slice(i + 1)); const text = out.slice(0, i);
        r = { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
      } catch (e) { r = { ok: false, status: 0, text: async () => e.message }; }
    } else {
      r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body,
      }).catch(e => ({ ok: false, status: 0, text: async () => e.message }));
    }
    if (r.ok) return (await r.json()).choices?.[0]?.message?.content || '';
    last = `Groq HTTP ${r.status}: ${(await r.text()).slice(0, 150)}`;
  }
  throw new Error(last || 'Нет GROQ_API_KEYS');
}

/** Запасной вариант (платный): Claude, если задан ANTHROPIC_API_KEY. */
async function viaClaude(user) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic();
  const response = await client.messages.create({
    model: 'claude-opus-5-5', max_tokens: 1000, output_config: { effort: 'low' },
    system: SYSTEM, messages: [{ role: 'user', content: user }],
  });
  if (response.stop_reason === 'refusal') throw new Error('Claude отказался переводить название');
  return response.content.filter(b => b.type === 'text').map(b => b.text).join(' ');
}

function cleanName(text) {
  text = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
  text = text.replace(/^(наименование|название)\s*:\s*/i, '').replace(/^[«"'\s]+|[.«»"'\s]+$/g, '').replace(/\s+/g, ' ');
  const words = text.split(' ');
  let name = text;
  while (name.length > 60 && words.length > 4) { words.pop(); name = words.join(' '); }
  if (!/[а-яё]/i.test(name) || name.split(' ').length < 4 || name.length > 60) throw new Error(`Плохое наименование: «${text}»`);
  return name;
}

/** Китайское название + вариант → русское наименование для склада/таможни (4–8 слов, ≤60 символов). */
async function russianName(title, sku) {
  const user = `Название на Таобао: ${title}\nВариант: ${sku || '—'}`;
  try { try { return cleanName(await viaGroq(user)); } catch (e) { if (!/Плохое наименование/.test(e.message)) throw e; return cleanName(await viaGroq(user + '\nНужно 4–8 слов.')); } }
  catch (e) {
    if (!process.env.ANTHROPIC_API_KEY) throw e;
    log('Groq не справился, беру Claude:', e.message);
    return cleanName(await viaClaude(user));
  }
}

/** Сопоставить товар из посылки с позицией заказа (по названию). */
function matchItem(order, goodsName) {
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  return order.items.find(it => norm(it.title) === norm(goodsName)) || order.items.find(it => norm(goodsName).includes(norm(it.title).slice(0, 12))) || (order.items.length === 1 ? order.items[0] : null);
}

async function main() {
  const state = loadState();
  if (DRY && process.env.SYNC_SINCE) state.since = process.env.SYNC_SINCE; // для проверки на старых заказах
  log(`старт${DRY ? ' (dry-run)' : ''}, заказы с ${state.since}`);
  const st = cli(DP, 'dp_status');
  if (!st.loggedIn) throw new Error('DobroPost: нужен вход (dp_login)');

  const { orders } = cli(TB, 'tb_orders', { status: 'all', limit: 50 });
  const fresh = orders.filter(o => (o.created || '').slice(0, 10) >= state.since && !/交易关闭|等待买家付款/.test(o.status));
  log(`заказов всего ${orders.length}, новых после ${state.since}: ${fresh.length}`);
  const created = [], waiting = [], failed = [];

  for (const order of fresh) {
    const tr = cli(TB, 'tb_order_tracking', { order_id: order.orderId });
    const packs = (tr.packages || []).filter(p => p.trackNo);
    if (!packs.length) { waiting.push(order.orderId); continue; }
    for (const pk of packs) {
      const key = `${order.orderId}:${pk.trackNo}`;
      if (state.done[key]) continue;
      const goods = pk.goods?.length ? pk.goods : order.items.map(i => ({ name: i.title, qty: i.quantity, sku: i.sku }));
      const results = [];
      for (const g of goods) {
        const it = matchItem(order, g.name);
        if (!it) { failed.push(`${key}: не сопоставил «${g.name}»`); continue; }
        try {
          const name = await russianName(it.title, it.sku || g.sku);
          const qty = Number(g.qty || it.quantity || 1);
          const price = it.paid && it.quantity ? Math.round((it.paid / it.quantity) * 100) / 100 : undefined;
          const r = cli(DP, 'dp_create_item', {
            track: pk.trackNo, name, url: it.url, price_cny: price, qty, photo: it.pic,
            comment: `Taobao заказ ${order.orderId}; ${it.sku || ''}; ${pk.company}`.slice(0, 300),
            with_check: goods.length > 1, // несколько товаров под одним треком — DobroPost требует проверку
            dry_run: DRY,
          });
          if (!r.success) throw new Error(JSON.stringify(r.errors || r.api || r).slice(0, 300));
          results.push(name);
          created.push(`${pk.trackNo} · ${name} · ${price ?? '?'}¥ ×${qty}`);
        } catch (e) { failed.push(`${key}: ${e.message}`); }
      }
      if (!DRY && results.length === goods.length) state.done[key] = { at: new Date().toISOString(), items: results };
    }
  }
  if (!DRY) saveState(state);
  log('заведено:', created.length ? '\n  ' + created.join('\n  ') : 0);
  if (waiting.length) log('ещё без трека:', waiting.join(', '));
  if (failed.length) log('ошибки:\n  ' + failed.join('\n  '));
  if (!DRY && (created.length || failed.length)) notify('Таобао → DobroPost', `${created.length ? `Заведено карточек: ${created.length}. ` : ''}${failed.length ? `Ошибок: ${failed.length}, см. ~/.mcp-dobropost/sync.log` : ''}`);
  return failed.length ? 1 : 0;
}

main().then(code => process.exit(code)).catch(e => {
  log('СБОЙ:', e.message);
  if (!DRY) notify('Таобао → DobroPost: сбой', e.message.slice(0, 200));
  process.exit(2);
});
