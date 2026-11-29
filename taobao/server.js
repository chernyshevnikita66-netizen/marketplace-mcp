#!/usr/bin/env node
/**
 * MCP-сервер для Taobao: поиск и карточка товара (все SKU с ценами и остатком).
 * Постоянный профиль браузера в ~/.mcp-taobao/profile. Вход один раз через tb_login
 * (окно браузера, QR в приложении Taobao или SMS вводит пользователь).
 * Данные берутся из ответов внутренних mtop-API, которые грузит сама страница.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';

const HOME = path.join(os.homedir(), '.mcp-taobao');
const PROFILE = process.env.TB_PROFILE || path.join(HOME, 'profile');
const IDLE_MS = 5 * 60 * 1000;
const PAGES_PER_10MIN = 30;
fs.mkdirSync(HOME, { recursive: true });

let ctx = null, ctxHeadless = true, ctxOffscreen = true, idleTimer = null;
const opened = [];

// В скрытом режиме Таобао сразу даёт слайдер-капчу на поиск, поэтому по умолчанию окно видимое,
// но вынесено за край экрана. TB_HEADLESS=1 вернёт скрытый режим.
const DEFAULT_HEADLESS = process.env.TB_HEADLESS === '1';
async function getContext({ headless = DEFAULT_HEADLESS, offscreen = true } = {}) {
  if (ctx && (ctxHeadless !== headless || ctxOffscreen !== offscreen)) { await ctx.close().catch(() => { }); ctx = null; }
  if (!ctx) {
    ctx = await chromium.launchPersistentContext(PROFILE, {
      headless, viewport: { width: 1366, height: 900 }, locale: 'zh-CN',
      ...(process.env.TB_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
      args: ['--disable-blink-features=AutomationControlled', '--disable-gpu', ...(!headless && offscreen ? ['--window-position=-2400,0'] : [])],
    });
    ctxHeadless = headless; ctxOffscreen = offscreen;
    const me = ctx; me.on('close', () => { if (ctx === me) ctx = null; });
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { ctx?.close().catch(() => { }); ctx = null; }, IDLE_MS);
  return ctx;
}

async function page() {
  const c = await getContext();
  return c.pages()[0] || c.newPage();
}

function rateLimit() {
  const now = Date.now();
  while (opened.length && now - opened[0] > 10 * 60 * 1000) opened.shift();
  if (opened.length >= PAGES_PER_10MIN) throw new Error(`Лимит ${PAGES_PER_10MIN} страниц за 10 мин, подожди пару минут`);
  opened.push(now);
}

// mtop отвечает JSONP: mtopjsonp12({...})
function parseJsonp(t) {
  const s = t.trim();
  const i = s.indexOf('('), j = s.lastIndexOf(')');
  if (s[0] !== '{' && i > 0 && j > i) return JSON.parse(s.slice(i + 1, j));
  return JSON.parse(s);
}

function checkBlocked(p, html) {
  const u = p.url();
  if (/login\.taobao\.com|login\.tmall\.com/.test(u)) throw new Error('Таобао требует вход. Вызови tb_login.');
  if (/punish|_____tmd_____|nocaptcha|baxia/i.test(u) || /nc_iconfont|baxia-dialog|滑动验证|请拖动/.test(html)) {
    throw new Error('Таобао показал слайдер-капчу. Вызови tb_login и пройди её в окне.');
  }
}

/** Открыть url и собрать ответы mtop, чьё имя API подходит под re. */
async function openAndCapture(url, re, { waitMs = 15000, scroll = 0, want = () => true } = {}) {
  rateLimit();
  const p = await page();
  const got = [];
  const onResp = async (r) => {
    if (!re.test(r.url())) return;
    try { const j = parseJsonp(await r.text()); if (want(j)) got.push(j); } catch { }
  };
  p.on('response', onResp);
  try {
    for (let a = 0; ; a++) { // Chrome иногда отдаёт ERR_SOCKET_NOT_CONNECTED сразу после старта
      try { await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }); break; }
      catch (e) { if (a >= 2 || !/ERR_SOCKET_NOT_CONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION/.test(e.message)) throw e; await p.waitForTimeout(2000); }
    }
    const until = Date.now() + waitMs;
    while (!got.length && Date.now() < until) await p.waitForTimeout(500);
    for (let i = 0; i < scroll; i++) { await p.mouse.wheel(0, 2500); await p.waitForTimeout(600); }
    if (!got.length) checkBlocked(p, (await p.content()).slice(0, 30000));
    await p.waitForTimeout(500);
  } finally { p.off('response', onResp); }
  return { p, got };
}

const num = (s) => { const n = Number(String(s ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n ? n : null; };
const salesNum = (s) => { // "1万+人付款", "500+人收货"
  const t = String(s || ''); if (!/付款|收货|已售|销量/.test(t)) return 0; // "96人看过" — просмотры, не продажи
  const n = parseFloat(t.replace(/[^\d.]/g, '')) || 0;
  return /万/.test(t) ? n * 10000 : n;
};
const itemIdOf = (s) => String(s).match(/[?&]id=(\d{6,})/)?.[1] || String(s).match(/^(\d{6,})$/)?.[1] || String(s).match(/(\d{10,})/)?.[1];

// ---------- поиск ----------
async function search({ query, page: pg = 1, sort = 'default', price_min, price_max, limit = 48 }) {
  if (!query) throw new Error('Пустой запрос');
  const u = new URL('https://s.taobao.com/search');
  u.searchParams.set('q', query); u.searchParams.set('page', String(pg)); u.searchParams.set('tab', 'all');
  const srv = { price_asc: 'price-asc', price_desc: 'price-desc', orders: 'sale-desc' }[sort];
  if (srv) u.searchParams.set('sort', srv);
  if (price_min || price_max) u.searchParams.set('filter', `reserve_price[${price_min || ''},${price_max || ''}]`);
  const { p, got } = await openAndCapture(u.href, /mtop\.relationrecommend\.wirelessrecommend\.recommend\//i, { waitMs: 25000, want: j => Array.isArray(j?.data?.itemsArray) && j.data.itemsArray.length > 0 });
  let arr = [];
  for (const g of got) {
    const a = g?.data?.itemsArray;
    if (Array.isArray(a) && a.length) arr = arr.concat(a);
  }
  let items = arr.map(x => ({
    id: String(x.item_id || x.nid || ''),
    url: x.item_id ? `https://item.taobao.com/item.htm?id=${x.item_id}` : (x.auctionURL || ''),
    title: String(x.title || '').replace(/<[^>]+>/g, ''),
    price: num(x.priceShow?.price ?? x.price),
    priceNote: x.priceShow?.priceDesc || '', // 优惠后 = цена после купонов, в карточке может быть выше
    sales: x.realSales || '',
    shop: x.shopInfo?.title || x.nick || '',
    location: x.procity || '',
    ad: x.isP4p === 'true',
  })).filter(i => i.id && i.price);
  if (!items.length) {
    // запасной вариант: DOM
    items = await p.$$eval('a[href*="item.htm"], a[href*="detail.tmall.com"]', as => as.map(a => ({
      url: a.href, lines: a.innerText.split('\n').map(s => s.trim()).filter(Boolean),
    }))).then(rs => rs.map(r => {
      const id = r.url.match(/[?&]id=(\d+)/)?.[1];
      const price = Number((r.lines.join(' ').match(/¥\s*([\d.]+)/) || r.lines.join(' ').match(/(\d+\.\d{1,2})/) || [])[1]) || null;
      return { id, url: id ? `https://item.taobao.com/item.htm?id=${id}` : r.url, title: r.lines.sort((a, b) => b.length - a.length)[0] || '', price, sales: r.lines.find(l => /付款|收货|已售/.test(l)) || '', shop: '', location: '' };
    }).filter(i => i.id && i.price));
    const seen = new Set(); items = items.filter(i => !seen.has(i.id) && seen.add(i.id));
  }
  let out = items.filter(i => (!price_min || i.price >= price_min) && (!price_max || i.price <= price_max));
  if (sort === 'price_asc') out.sort((a, b) => a.price - b.price);
  if (sort === 'price_desc') out.sort((a, b) => b.price - a.price);
  if (sort === 'orders') out.sort((a, b) => salesNum(b.sales) - salesNum(a.sales));
  return { success: true, query, page: pg, currency: 'CNY', count: out.length, items: out.slice(0, limit) };
}

// ---------- карточка ----------
async function item({ url, max_skus = 80 }) {
  const id = itemIdOf(url); if (!id) throw new Error('Нужна ссылка на товар или его id');
  const { p, got } = await openAndCapture(`https://item.taobao.com/item.htm?id=${id}`, /mtop\.taobao\.pcdetail\.data\.get/i, { waitMs: 4000, want: j => !!j?.data?.skuBase });
  let d = got.map(g => g?.data).find(x => x?.skuBase);
  if (!d) {
    // Новая страница (SSR): данные вшиты в window.__ICE_APP_CONTEXT__.loaderData.home.data.res
    for (let i = 0; i < 20 && !d; i++) {
      d = await p.evaluate(() => {
        const seen = new Set(); let found = null;
        const walk = (o, depth) => {
          if (found || !o || typeof o !== 'object' || seen.has(o) || depth > 12) return; seen.add(o);
          if (o.skuBase && o.skuCore) { found = o; return; }
          for (const k of Object.keys(o)) walk(o[k], depth + 1);
        };
        walk(window.__ICE_APP_CONTEXT__, 0);
        return found ? JSON.parse(JSON.stringify(found)) : null;
      }).catch(() => null);
      if (!d) await p.waitForTimeout(500);
    }
  }
  if (!d) { checkBlocked(p, (await p.content()).slice(0, 30000)); throw new Error('Не нашёл данные карточки на странице'); }
  const props = d.skuBase?.props || [];
  const valName = {};
  for (const pr of props) for (const v of pr.values || []) valName[`${pr.pid}:${v.vid}`] = `${pr.name}: ${v.name}`;
  const s2i = d.skuCore?.sku2info || {};
  const skus = (d.skuBase?.skus || []).slice(0, max_skus).map(s => {
    const info = s2i[s.skuId] || {};
    return {
      skuId: s.skuId,
      options: String(s.propPath || '').split(';').map(k => valName[k] || k).join('; '),
      price: num(info.subPrice?.priceText ?? info.price?.priceText),
      oldPrice: info.subPrice ? num(info.price?.priceText) : null,
      stock: info.quantity != null ? Number(info.quantity) : (info.quantityText || null),
    };
  });
  const main = s2i['0'] || {};
  return {
    success: true, id, url: `https://item.taobao.com/item.htm?id=${id}`, currency: 'CNY',
    title: d.item?.title,
    price: main.subPrice?.priceText || main.price?.priceText,
    oldPrice: main.subPrice ? main.price?.priceText : null,
    sales: d.item?.vagueSellCount || d.componentsVO?.headVO?.salesDesc || null,
    shop: d.seller?.shopName, sellerNick: d.seller?.sellerNick, sellerType: d.seller?.sellerType === 'B' ? 'Tmall' : 'Taobao', shopUrl: d.seller?.pcShopUrl || d.seller?.shopUrl,
    options: props.map(pr => ({ name: pr.name, values: (pr.values || []).map(v => v.name) })),
    skus,
    guarantees: [...new Set((d.componentsVO?.extensionInfoVO?.infos || []).filter(i => i.type === 'GUARANTEE').flatMap(i => (i.items || []).flatMap(x => x.text || [])))],
    shipping: s2i['0']?.logisticsTime || null,
  };
}

// ---------- вход ----------
async function isLoggedIn(c) {
  const cookies = await c.cookies('https://www.taobao.com');
  const get = (n) => cookies.find(k => k.name === n)?.value;
  return { loggedIn: !!(get('unb') || get('_nk_') || get('lgc')) && !!get('cookie2'), nick: decodeURIComponent(get('_nk_') || get('lgc') || '').replace(/\\u([\da-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))) || null };
}

async function login({ timeout_min = 10 }) {
  const c = await getContext({ headless: false, offscreen: false });
  const p = c.pages()[0] || await c.newPage();
  await p.goto('https://login.taobao.com/', { waitUntil: 'domcontentloaded' });
  const until = Date.now() + timeout_min * 60000;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  while (Date.now() < until) {
    if (ctx !== c) return { success: false, error: 'Окно браузера закрыто до входа' };
    clearTimeout(idleTimer); // не даём таймеру простоя закрыть окно, пока человек входит
    const s = await isLoggedIn(c).catch(() => ({}));
    const onLogin = c.pages().some(pp => /login\.taobao|passport/.test(pp.url()));
    if (s.loggedIn && !onLogin) { await sleep(3000); await c.close(); ctx = null; return { success: true, loggedIn: true, nick: s.nick }; }
    await sleep(3000);
  }
  return { success: false, error: 'Вход не выполнен за отведённое время' };
}

async function status() {
  const c = await getContext();
  return { success: true, ...(await isLoggedIn(c)), profile: PROFILE };
}

// ---------- MCP ----------
const tools = [
  { name: 'tb_status', description: 'Проверить, залогинен ли профиль Taobao.', inputSchema: { type: 'object', properties: {} } },
  { name: 'tb_login', description: 'Открыть окно браузера для входа в Taobao (QR в приложении Taobao или SMS, вводит пользователь). Также для прохождения слайдер-капчи.', inputSchema: { type: 'object', properties: { timeout_min: { type: 'number' } } } },
  { name: 'tb_search', description: 'Поиск на s.taobao.com: цена (CNY), продажи, магазин, город, ad=рекламное место, ссылка. Запрос лучше на китайском. sort: default, price_asc, price_desc, orders.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, page: { type: 'number' }, sort: { type: 'string', enum: ['default', 'price_asc', 'price_desc', 'orders'] }, price_min: { type: 'number' }, price_max: { type: 'number' }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'tb_item', description: 'Карточка товара Taobao/Tmall: все варианты (SKU) с ценами в CNY и остатком, свойства, продажи, магазин.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Ссылка на товар или id' }, max_skus: { type: 'number' } }, required: ['url'] } },
];

const handlers = { tb_status: status, tb_login: login, tb_search: search, tb_item: item };

const server = new Server({ name: 'mcp-taobao', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    const h = handlers[name]; if (!h) throw new Error(`Неизвестный инструмент ${name}`);
    const res = await h(args);
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: e.message }) }], isError: true };
  }
});

if (process.argv[2] === 'cli') {
  // node server.js cli tb_search '{"query":"..."}'
  const res = await handlers[process.argv[3]](JSON.parse(process.argv[4] || '{}'));
  console.log(JSON.stringify(res, null, 2)); await ctx?.close(); process.exit(0);
} else {
  await server.connect(new StdioServerTransport());
}
