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
 * Название по-русски пишет Claude (нужен ANTHROPIC_API_KEY).
 */
import Anthropic from '@anthropic-ai/sdk';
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

function apiKey() { return process.env.ANTHROPIC_API_KEY; }

const client = new Anthropic({ apiKey: apiKey() });

/** Китайское название + вариант → русское наименование для склада/таможни (4–8 слов, ≤60 символов). */
async function russianName(title, sku) {
  const response = await client.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 1000,
    output_config: { effort: 'low' },
    system: 'Ты пишешь наименование товара для карточки посылки на складе-посреднике и таможенной декларации. Ответ: одна строка на русском, 4–8 слов, не длиннее 60 символов: что это за вещь, для кого (мужское/женское, если ясно), материал и цвет. Без брендов, маркетинга, кавычек и точки в конце.',
    messages: [{ role: 'user', content: `Название на Таобао: ${title}\nВариант: ${sku || '—'}` }],
  });
  if (response.stop_reason === 'refusal') throw new Error('Модель отказалась переводить название');
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join(' ').replace(/\s+/g, ' ').trim().replace(/[.«»"]+$/g, '');
  const words = text.split(' ');
  let name = text;
  while (name.length > 60 && words.length > 4) { words.pop(); name = words.join(' '); }
  if (name.split(' ').length < 4 || name.length > 60) throw new Error(`Плохое наименование: «${text}»`);
  return name;
}

/** Сопоставить товар из посылки с позицией заказа (по названию). */
function matchItem(order, goodsName) {
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  return order.items.find(it => norm(it.title) === norm(goodsName)) || order.items.find(it => norm(goodsName).includes(norm(it.title).slice(0, 12))) || (order.items.length === 1 ? order.items[0] : null);
}

async function main() {
  const state = loadState();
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
