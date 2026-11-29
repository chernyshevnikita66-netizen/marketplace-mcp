#!/usr/bin/env node
/**
 * MCP-сервер для AliExpress.ru: поиск, карточка товара (все SKU с ценами), чаты с продавцами.
 * Работает от аккаунта пользователя: постоянный профиль браузера в ~/.mcp-ali/profile.
 * Вход один раз через ali_login (окно браузера, логин и SMS вводит пользователь).
 * Браузер поднимается по требованию и закрывается после простоя, чтобы не грузить Мак.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';

const BASE = 'https://aliexpress.ru';
const HOME = path.join(os.homedir(), '.mcp-ali');
const PROFILE = process.env.ALI_PROFILE || path.join(HOME, 'profile');
const SENT_LOG = path.join(HOME, 'sent.json');
const IDLE_MS = 5 * 60 * 1000;
const PAGES_PER_10MIN = 40; // мягкий лимит на открытие страниц
fs.mkdirSync(HOME, { recursive: true });

let ctx = null, ctxHeadless = true, idleTimer = null;
const opened = [];

async function getContext({ headless = true } = {}) {
  if (ctx && ctxHeadless !== headless) { await ctx.close().catch(() => { }); ctx = null; }
  if (!ctx) {
    ctx = await chromium.launchPersistentContext(PROFILE, {
      headless, viewport: { width: 1366, height: 900 }, locale: 'ru-RU', ...(process.env.ALI_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
      args: ['--disable-blink-features=AutomationControlled', '--disable-gpu', '--disable-quic' /* QUIC (UDP) через VPN роняет первый запрос: ERR_SOCKET_NOT_CONNECTED */],
    });
    ctxHeadless = headless;
    ctx.on('close', () => { ctx = null; });
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { ctx?.close().catch(() => { }); ctx = null; }, IDLE_MS);
  return ctx;
}

async function page() {
  const c = await getContext();
  return c.pages()[0] || c.newPage();
}

// ---------- бережный режим: кэш, дневной лимит, пауза после капчи ----------
const CACHE_DIR = path.join(HOME, 'cache'); fs.mkdirSync(CACHE_DIR, { recursive: true });
const USAGE = path.join(HOME, 'usage.json'), COOLDOWN = path.join(HOME, 'cooldown.json');
const DAILY_PAGES = Number(process.env.ALI_DAILY_PAGES || 80);
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
async function cached(key, ttlMs, fresh, fn) {
  const file = path.join(CACHE_DIR, key.replace(/[^\w.-]+/g, '_').slice(0, 150) + '.json');
  if (!fresh) { const c = readJ(file, null); if (c && Date.now() - c.at < ttlMs) return { ...c.data, cachedAt: new Date(c.at).toISOString() }; }
  const data = await fn(); if (data?.success) fs.writeFileSync(file, JSON.stringify({ at: Date.now(), data })); return data;
}
function guardBeforePage() {
  const cd = readJ(COOLDOWN, {});
  if (cd.until && Date.now() < cd.until) throw new Error(`Али на паузе до ${hhmm(cd.until)} (была капча). Пройти сейчас: ali_login — пауза снимется.`);
  const today = new Date().toISOString().slice(0, 10); const u = readJ(USAGE, {}); if (u.date !== today) { u.date = today; u.pages = 0; }
  if (u.pages >= DAILY_PAGES) throw new Error(`Дневной лимит Али ${DAILY_PAGES} страниц исчерпан — продолжим завтра (или подними ALI_DAILY_PAGES).`);
  u.pages++; fs.writeFileSync(USAGE, JSON.stringify(u));
}
function strike() {
  const cd = readJ(COOLDOWN, {}); const now = Date.now();
  const strikes = (cd.strikes || []).filter(t => now - t < 864e5).concat(now); const min = strikes.length >= 2 ? 120 : 30;
  fs.writeFileSync(COOLDOWN, JSON.stringify({ until: now + min * 60000, strikes }));
  return `Али поставлен на паузу до ${hhmm(now + min * 60000)}, чтобы не нарваться на бан. Пройти проверку сейчас: ali_login.`;
}
const clearCooldown = () => { try { fs.unlinkSync(COOLDOWN); } catch { } };

async function open(url) {
  guardBeforePage();
  const now = Date.now();
  while (opened.length && now - opened[0] > 10 * 60 * 1000) opened.shift();
  if (opened.length >= PAGES_PER_10MIN) throw new Error(`Лимит ${PAGES_PER_10MIN} страниц за 10 мин, подожди пару минут`);
  opened.push(now);
  const p = await page();
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(2500);
  const html = (await p.content()).slice(0, 20000);
  if (/punish|captcha|slide to verify|нажмите и удерживайте/i.test(html) && !/item|wholesale|chat/i.test(p.url())) {
    throw new Error('Али показал капчу/проверку. ' + strike());
  }
  return p;
}

async function apiGet(p, url) {
  return p.evaluate(async (url) => { const r = await fetch(url, { credentials: 'include' }); return { status: r.status, text: await r.text() }; }, url);
}
async function apiPost(p, url, body) {
  return p.evaluate(async ([url, body]) => {
    const r = await fetch(url, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  }, [url, body]);
}

const num = (s) => Number(String(s).replace(/[^\d,.]/g, '').replace(',', '.')) || null;
const itemId = (s) => String(s).match(/(\d{9,})/)?.[1];

// ---------- поиск ----------
async function search(args) {
  return cached(`search_${JSON.stringify({ ...args, fresh: undefined })}`, 3600e3, args.fresh, () => searchLive(args));
}
async function searchLive({ query, page: pg = 1, sort = 'default', price_min, price_max, limit = 40 }) {
  if (!query) throw new Error('Пустой запрос');
  const u = new URL(BASE + '/wholesale');
  u.searchParams.set('SearchText', query); u.searchParams.set('page', String(pg));
  const p = await open(u.href);
  await p.locator('a[href*="/item/"]').first().waitFor({ timeout: 20000 }).catch(() => { });
  for (let i = 0; i < 4; i++) { await p.mouse.wheel(0, 2500); await p.waitForTimeout(700); }
  const raw = await p.$$eval('a[href*="/item/"]', as => as.map(a => ({
    href: a.href.split('?')[0], lines: a.innerText.split('\n').map(s => s.trim()).filter(Boolean),
    img: a.querySelector('img')?.src || '',
  })));
  const seen = new Set(); const items = [];
  for (const r of raw) {
    if (seen.has(r.href) || r.lines.length < 2) continue; seen.add(r.href);
    const prices = r.lines.filter(l => /^[\d\s  ]+₽$/.test(l)).map(num);
    const rating = num(r.lines.find(l => /^\d[.,]\d$/.test(l)) || '');
    const sold = num(r.lines.find(l => /купил/.test(l)) || '') || 0;
    const discount = r.lines.find(l => /^-\d+%$/.test(l)) || '';
    const title = r.lines.find(l => l.length > 12 && !/₽|купил|^-\d+%$|^\d[.,]\d$|^Рекомендуем$/.test(l)) || '';
    const ship = r.lines.find(l => /^бесплатно$|^от [\d\s  ]+₽$/.test(l)) || '';
    if (!prices.length) continue;
    items.push({ id: itemId(r.href), url: r.href, title, price: prices[prices.length - 1], oldPrice: prices.length > 1 ? prices[0] : null, discount, rating, sold, shipping: ship });
  }
  let out = items.filter(i => (!price_min || i.price >= price_min) && (!price_max || i.price <= price_max));
  if (sort === 'price_asc') out.sort((a, b) => a.price - b.price);
  if (sort === 'price_desc') out.sort((a, b) => b.price - a.price);
  if (sort === 'orders') out.sort((a, b) => b.sold - a.sold);
  if (sort === 'rating') out.sort((a, b) => (b.rating || 0) - (a.rating || 0) || b.sold - a.sold);
  return { success: true, query, page: pg, count: out.length, items: out.slice(0, limit) };
}

// ---------- карточка ----------
async function productData(p, id) {
  const r = await apiGet(p, `/aer-jsonapi/v1/bx/pdp/web/productData?productId=${id}&sourceId=0&sku_id=0`);
  if (r.status !== 200) throw new Error(`productData HTTP ${r.status}: ${r.text.slice(0, 150)}`);
  return JSON.parse(r.text).data;
}

async function item({ url, max_skus = 60, fresh = false }) {
  const full = await cached(`item_${itemId(url)}`, 12 * 3600e3, fresh, () => itemLive({ url, max_skus: 2000 }));
  return full?.skus ? { ...full, skus: full.skus.slice(0, max_skus) } : full;
}
async function itemLive({ url, max_skus = 60 }) {
  const id = itemId(url); if (!id) throw new Error('Нужна ссылка на товар или его id');
  const p = await open(`${BASE}/item/${id}.html`);
  const d = await productData(p, id);
  const props = d.skuInfo?.propertyList || [];
  // индекс значений свойств: id значения -> "Свойство: значение"
  const valName = {};
  for (const pr of props) for (const v of pr.values || []) {
    const vid = v.id ?? v.propertyValueId ?? v.valueId ?? v.skuPropertyValueId;
    if (vid != null) valName[String(vid)] = `${pr.name}: ${v.displayName && v.displayName !== v.name ? `${v.name} (${v.displayName})` : v.name}`;
  }
  const skus = (d.skuInfo?.priceList || []).slice(0, max_skus).map(s => ({
    skuId: s.skuId,
    options: (s.skuPropIds || '').split(',').map(x => valName[x] || x).join('; ') || s.skuAttr,
    price: s.activityAmount?.value ?? s.amount?.value, oldPrice: s.activityAmount ? s.amount?.value : null,
    stock: s.availQuantity,
  }));
  return {
    success: true, id, url: `${BASE}/item/${id}.html`, title: d.name,
    price: d.price?.formattedActivityPrice || d.price?.formattedPrice, discount: d.price?.discount,
    rating: d.rating?.middle, reviews: d.reviews, orders: d.tradeInfo?.tradeCount,
    brand: d.productInfo?.brand, category: d.productInfo?.category?.categoryTree,
    sellerId: d.sellerId, isLogin: d.isLogin,
    options: props.map(pr => ({ name: pr.name, values: (pr.values || []).map(v => v.displayName && v.displayName !== v.name ? `${v.name} (${v.displayName})` : v.name) })),
    skus, characteristics: (d.characteristics || []).slice(0, 40).map(c => `${c.name}: ${c.value}`),
  };
}

// ---------- чаты ----------
function textOf(content) {
  return (content?.display || []).map(x => x.text || x.title || '').join(' ').replace(/\s+/g, ' ').trim();
}
async function chats({ limit = 30, folder = 'Chat' }) {
  const p = await open(BASE + '/chat');
  const r = await apiPost(p, '/aer-jsonapi/bx/chats-v2/main_page/get_initial_state', { folder, limit });
  if (r.status !== 200) throw new Error(`chats HTTP ${r.status}: ${r.text.slice(0, 150)}`);
  const d = JSON.parse(r.text).data;
  const list = (d.chats || []).filter(c => c.last_message).map(c => ({
    conversationId: c.conversation_id, seller: c.title, type: c.conversation_type,
    lastAt: c.last_message.created_at?.slice(0, 16), unread: c.unread_count,
    last: textOf(c.last_message.content).slice(0, 300),
  }));
  return { success: true, count: list.length, chats: list };
}

function chatUrl(id, sellerId) {
  return `${BASE}/chat?entry_point=Pdp&type=bs&item_id=${id}&seller_id=${sellerId}`;
}

async function openItemChat(itemUrl) {
  const id = itemId(itemUrl); if (!id) throw new Error('Нужна ссылка на товар');
  const p0 = await open(`${BASE}/item/${id}.html`);
  const d = await productData(p0, id);
  if (!d.sellerId) throw new Error('Не нашёл sellerId у товара');
  const p = await open(chatUrl(id, d.sellerId));
  const ta = p.locator('textarea').first();
  await ta.waitFor({ timeout: 25000 });
  await p.waitForTimeout(2500);
  return { p, ta, id, sellerId: d.sellerId };
}

async function chatText(p) {
  // История: всё, что выше поля ввода. Берём текст основной колонки чата.
  return p.evaluate(() => {
    const ta = document.querySelector('textarea');
    let el = ta; for (let i = 0; i < 8 && el?.parentElement; i++) el = el.parentElement;
    return (el?.innerText || document.body.innerText).replace(/\n{3,}/g, '\n\n').trim();
  });
}

async function readChat({ item_url, chars = 4000 }) {
  const { p, id, sellerId } = await openItemChat(item_url);
  const t = await chatText(p);
  return { success: true, itemId: id, sellerId, text: t.slice(-chars) };
}

function logSent(rec) {
  let log = []; try { log = JSON.parse(fs.readFileSync(SENT_LOG, 'utf8')); } catch { }
  log.push(rec); fs.writeFileSync(SENT_LOG, JSON.stringify(log.slice(-500), null, 1));
}

async function send({ item_url, text }) {
  if (!text?.trim()) throw new Error('Пустой текст');
  const { p, ta, id, sellerId } = await openItemChat(item_url);
  await ta.click(); await ta.fill(text);
  await p.keyboard.press('Enter');
  await p.waitForTimeout(3500);
  const hist = await chatText(p);
  const delivered = hist.includes(text.slice(0, 40)) && !(await ta.inputValue().catch(() => '')).includes(text.slice(0, 20));
  if (delivered) logSent({ at: new Date().toISOString(), itemId: id, sellerId, text });
  return { success: delivered, itemId: id, sellerId, chatUrl: chatUrl(id, sellerId), ...(delivered ? {} : { error: 'Сообщение не появилось в чате, проверь вручную' }) };
}

// ---------- вход ----------
async function login({ timeout_min = 10 }) {
  const c = await getContext({ headless: false });
  const p = c.pages()[0] || await c.newPage();
  await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  const until = Date.now() + timeout_min * 60000;
  while (Date.now() < until) {
    clearTimeout(idleTimer); // не даём таймеру простоя закрыть окно, пока человек входит
    const r = await apiGet(p, `/aer-jsonapi/v1/bx/pdp/web/productData?productId=1005008095982198&sourceId=0&sku_id=0`).catch(() => null);
    if (r?.status === 200 && JSON.parse(r.text).data?.isLogin) { clearCooldown(); await c.close(); ctx = null; return { success: true, loggedIn: true }; }
    await p.waitForTimeout(5000);
  }
  return { success: false, error: 'Вход не выполнен за отведённое время' };
}

async function status() {
  const p = await open(BASE + '/');
  const r = await apiGet(p, `/aer-jsonapi/v1/bx/pdp/web/productData?productId=1005008095982198&sourceId=0&sku_id=0`);
  return { success: true, loggedIn: r.status === 200 && !!JSON.parse(r.text).data?.isLogin, profile: PROFILE };
}

// ---------- MCP ----------
const tools = [
  { name: 'ali_status', description: 'Проверить, залогинен ли профиль AliExpress.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ali_login', description: 'Открыть окно браузера для входа в AliExpress (логин и SMS вводит пользователь). Нужен один раз.', inputSchema: { type: 'object', properties: { timeout_min: { type: 'number' } } } },
  { name: 'ali_search', description: 'Поиск на aliexpress.ru: цена, старая цена, скидка, рейтинг, продажи, доставка, ссылка. Сортировка по месту: price_asc, price_desc, orders, rating.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, page: { type: 'number' }, sort: { type: 'string', enum: ['default', 'price_asc', 'price_desc', 'orders', 'rating'] }, price_min: { type: 'number' }, price_max: { type: 'number' }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'ali_item', description: 'Карточка товара: все варианты (SKU) с ценами и остатком, свойства, рейтинг, заказы, бренд, sellerId.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Ссылка на товар или id' }, max_skus: { type: 'number' } }, required: ['url'] } },
  { name: 'ali_chats', description: 'Список чатов с продавцами: продавец, последнее сообщение, время, непрочитанные.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' }, folder: { type: 'string', enum: ['Chat', 'Archive'] } } } },
  { name: 'ali_read_chat', description: 'Переписка с продавцом товара (по ссылке на товар).',
    inputSchema: { type: 'object', properties: { item_url: { type: 'string' }, chars: { type: 'number' } }, required: ['item_url'] } },
  { name: 'ali_send', description: 'Написать продавцу товара (по ссылке на товар). ВЫЗЫВАТЬ ТОЛЬКО после подтверждения текста пользователем. Китайским продавцам писать по-английски.',
    inputSchema: { type: 'object', properties: { item_url: { type: 'string' }, text: { type: 'string' } }, required: ['item_url', 'text'] } },
];

const handlers = { ali_status: status, ali_login: login, ali_search: search, ali_item: item, ali_chats: chats, ali_read_chat: readChat, ali_send: send };

const server = new Server({ name: 'mcp-ali', version: '0.1.0' }, { capabilities: { tools: {} } });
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
  // node server.js cli ali_search '{"query":"..."}'
  const res = await handlers[process.argv[3]](JSON.parse(process.argv[4] || '{}'));
  console.log(JSON.stringify(res, null, 2)); await ctx?.close(); process.exit(0);
} else {
  await server.connect(new StdioServerTransport());
}
