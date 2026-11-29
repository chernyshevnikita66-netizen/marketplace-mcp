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
import { execFileSync } from 'child_process';

const HOME = path.join(os.homedir(), '.mcp-taobao');
const PROFILE = process.env.TB_PROFILE || path.join(HOME, 'profile');
const IDLE_MS = 5 * 60 * 1000;
const PAGES_PER_10MIN = 30;
fs.mkdirSync(HOME, { recursive: true });

// На маленьком сервере один Chromium на всех: MCP_BROWSER_LOCK=/opt/mcp-shared/browser-lock.mjs
const LOCK = process.env.MCP_BROWSER_LOCK ? await import(process.env.MCP_BROWSER_LOCK) : null;

let ctx = null, ctxHeadless = true, ctxOffscreen = true, idleTimer = null;
const opened = [];

// В скрытом режиме Таобао сразу даёт слайдер-капчу на поиск, поэтому по умолчанию окно видимое,
// но вынесено за край экрана. TB_HEADLESS=1 вернёт скрытый режим.
const DEFAULT_HEADLESS = process.env.TB_HEADLESS === '1';
async function getContext({ headless = DEFAULT_HEADLESS, offscreen = true } = {}) {
  if (ctx && (ctxHeadless !== headless || ctxOffscreen !== offscreen)) { await ctx.close().catch(() => { }); ctx = null; }
  if (!ctx) {
    if (LOCK) await LOCK.acquire('taobao');
    ctx = await chromium.launchPersistentContext(PROFILE, {
      headless, viewport: { width: 1366, height: 900 }, locale: 'zh-CN',
      ...(process.env.TB_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
      args: ['--disable-blink-features=AutomationControlled', '--disable-gpu', '--disable-quic' /* QUIC (UDP) через VPN роняет первый запрос: ERR_SOCKET_NOT_CONNECTED */, ...(!headless && offscreen ? ['--window-position=-2400,0'] : [])],
    });
    ctxHeadless = headless; ctxOffscreen = offscreen;
    const me = ctx; me.on('close', () => { if (ctx === me) ctx = null; LOCK?.release(); });
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { ctx?.close().catch(() => { }); ctx = null; }, IDLE_MS);
  return ctx;
}

async function page() {
  const c = await getContext();
  return c.pages()[0] || c.newPage();
}

// Пауза между открытиями страниц: без неё Таобао после ~5 карточек подряд сбрасывает вход (_____tmd_____/login_jump).
const GAP_MIN_MS = Number(process.env.TB_GAP_MIN_MS || 5000), GAP_MAX_MS = Number(process.env.TB_GAP_MAX_MS || 9000);
let lastOpen = 0;
async function pace() {
  const gap = GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS);
  const wait = lastOpen + gap - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastOpen = Date.now();
}

function rateLimit() {
  guardBeforePage(); // пауза после капчи и дневной лимит — до запуска браузера
  const now = Date.now();
  while (opened.length && now - opened[0] > 10 * 60 * 1000) opened.shift();
  if (opened.length >= PAGES_PER_10MIN) throw new Error(`Лимит ${PAGES_PER_10MIN} страниц за 10 мин, подожди пару минут`);
  opened.push(now);
}

// ---------- бережный режим: кэш, дневной лимит, пауза после капчи ----------
// Цель — реже упираться в антибот: не открывать одно и то же повторно, не делать пачек,
// а после капчи/сброса входа замолчать и дать человеку пройти проверку (tb_login).
const CACHE_DIR = path.join(HOME, 'cache'); fs.mkdirSync(CACHE_DIR, { recursive: true });
const USAGE = path.join(HOME, 'usage.json'), COOLDOWN = path.join(HOME, 'cooldown.json');
const DAILY_PAGES = Number(process.env.TB_DAILY_PAGES || 60);
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

async function cached(key, ttlMs, fresh, fn) {
  const file = path.join(CACHE_DIR, key.replace(/[^\w.-]+/g, '_').slice(0, 150) + '.json');
  if (!fresh) { const c = readJ(file, null); if (c && Date.now() - c.at < ttlMs) return { ...c.data, cachedAt: new Date(c.at).toISOString() }; }
  const data = await fn();
  if (data?.success) fs.writeFileSync(file, JSON.stringify({ at: Date.now(), data }));
  return data;
}

function guardBeforePage() {
  const cd = readJ(COOLDOWN, {});
  if (cd.until && Date.now() < cd.until) throw new Error(`Таобао на паузе до ${hhmm(cd.until)} (была капча/проверка). Можно пройти её сразу: tb_login — тогда пауза снимется.`);
  const today = new Date().toISOString().slice(0, 10);
  const u = readJ(USAGE, {}); if (u.date !== today) { u.date = today; u.pages = 0; }
  if (u.pages >= DAILY_PAGES) throw new Error(`Дневной лимит Таобао ${DAILY_PAGES} страниц исчерпан — продолжим завтра (или подними TB_DAILY_PAGES).`);
  u.pages++; fs.writeFileSync(USAGE, JSON.stringify(u));
}

function strike(kind) {
  const cd = readJ(COOLDOWN, {}); const now = Date.now();
  const strikes = (cd.strikes || []).filter(t => now - t < 24 * 3600 * 1000).concat(now);
  const pauseMin = strikes.length >= 2 ? 120 : 30;
  fs.writeFileSync(COOLDOWN, JSON.stringify({ until: now + pauseMin * 60000, strikes, kind }));
  return `Таобао поставлен на паузу до ${hhmm(now + pauseMin * 60000)}, чтобы не нарваться на бан. Пройти проверку сейчас: tb_login${kind === 'captcha' ? ' с url этой страницы' : ''}.`;
}
const clearCooldown = () => { try { fs.unlinkSync(COOLDOWN); } catch { } };

// mtop отвечает JSONP: mtopjsonp12({...})
function parseJsonp(t) {
  const s = t.trim();
  const i = s.indexOf('('), j = s.lastIndexOf(')');
  if (s[0] !== '{' && i > 0 && j > i) return JSON.parse(s.slice(i + 1, j));
  return JSON.parse(s);
}

function checkBlocked(p, html) {
  const u = p.url();
  if (/login\.taobao\.com|login\.tmall\.com/.test(u)) throw new Error('Таобао сбросил вход. ' + strike('login'));
  if (/punish|_____tmd_____|nocaptcha|baxia/i.test(u) || /nc_iconfont|baxia-dialog|滑动验证|请拖动/.test(html)) {
    throw new Error('Таобао показал слайдер-капчу. ' + strike('captcha'));
  }
}

/** Антибот на карточках уводит на login_jump с кнопкой «快速进入» (быстрый вход в уже сохранённый аккаунт).
 *  Жмём её и ждём возврата на исходную страницу. Пароль/QR не нужны; если кнопки нет — нужен tb_login. */
async function quickEnter(p) {
  if (!/login\.taobao\.com|login\.tmall\.com/.test(p.url())) return false;
  const btn = p.getByText('快速进入', { exact: true }).first();
  try { await btn.waitFor({ timeout: 8000 }); } catch { return false; }
  await btn.click();
  for (let i = 0; i < 30 && /login\.(taobao|tmall)\.com/.test(p.url()); i++) await p.waitForTimeout(500);
  return !/login\.(taobao|tmall)\.com/.test(p.url());
}

/** goto с ретраями: Chrome иногда отдаёт ERR_SOCKET_NOT_CONNECTED сразу после старта. */
async function gotoRetry(p, url, { bypassGuard = false } = {}) {
  await pace();
  for (let a = 0; ; a++) {
    try {
      const r = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      // login_jump приходит редиректом через пару секунд после загрузки
      for (let i = 0; i < 8 && !/login\.(taobao|tmall)\.com/.test(p.url()); i++) { if (!/item\.taobao|detail\.tmall/.test(url)) break; await p.waitForTimeout(400); }
      if (/login\.(taobao|tmall)\.com/.test(p.url()) && !/login\.taobao\.com\/?$/.test(url)) {
        if (await quickEnter(p)) await p.waitForLoadState('domcontentloaded').catch(() => { });
      }
      return r;
    }
    catch (e) { if (a >= 2 || !/ERR_SOCKET_NOT_CONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION/.test(e.message)) throw e; await p.waitForTimeout(2000); }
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
    await gotoRetry(p, url);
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

function mapItems(arr) {
  return arr.map(x => ({
    id: String(x.item_id || x.nid || ''),
    url: x.item_id ? `https://item.taobao.com/item.htm?id=${x.item_id}` : (x.auctionURL || ''),
    title: String(x.title || '').replace(/<[^>]+>/g, ''),
    price: num(x.priceShow?.price ?? x.price),
    priceNote: x.priceShow?.priceDesc || '', // 优惠后 = цена после купонов, в карточке может быть выше
    sales: x.realSales || '',
    shop: x.shopInfo?.title || x.nick || '',
    location: x.procity || '',
    image: x.pic_path || '',
    ad: x.isP4p === 'true',
  })).filter(i => i.id && i.price);
}

function sortFilter(items, { sort, price_min, price_max }) {
  const out = items.filter(i => (!price_min || i.price >= price_min) && (!price_max || i.price <= price_max));
  if (sort === 'price_asc') out.sort((a, b) => a.price - b.price);
  if (sort === 'price_desc') out.sort((a, b) => b.price - a.price);
  if (sort === 'orders') out.sort((a, b) => salesNum(b.sales) - salesNum(a.sales));
  return out;
}

// ---------- поиск ----------
async function search(args) {
  return cached(`search_${JSON.stringify({ ...args, fresh: undefined })}`, 3600e3, args.fresh, () => searchLive(args));
}
async function searchLive({ query, page: pg = 1, sort = 'default', price_min, price_max, limit = 48 }) {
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
  let items = mapItems(arr);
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
  const out = sortFilter(items, { sort, price_min, price_max });
  return { success: true, query, page: pg, currency: 'CNY', count: out.length, items: out.slice(0, limit) };
}

// ---------- поиск по фото (拍立淘) ----------
/** Локальный путь или URL картинки → путь к JPEG/PNG (Таобао не берёт webp/heic). */
async function prepImage(image) {
  let src = image;
  if (/^https?:\/\//.test(image)) {
    const r = await fetch(image, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`Не скачал картинку: HTTP ${r.status}`);
    src = path.join(os.tmpdir(), `tb-ref-${Date.now()}`);
    fs.writeFileSync(src, Buffer.from(await r.arrayBuffer()));
  }
  src = src.replace(/^~(?=\/)/, os.homedir());
  if (!fs.existsSync(src)) throw new Error(`Нет файла ${src}`);
  const head = fs.readFileSync(src).subarray(0, 12);
  const isJpg = head[0] === 0xff && head[1] === 0xd8, isPng = head[0] === 0x89 && head[1] === 0x50;
  if (isJpg || isPng) return src;
  const out = path.join(os.tmpdir(), `tb-ref-${Date.now()}.jpg`);
  execFileSync('sips', ['-s', 'format', 'jpeg', '-Z', '1600', src, '--out', out], { stdio: 'ignore' }); // macOS
  return out;
}

async function imageSearch(args) {
  return cached(`img_${JSON.stringify({ ...args, fresh: undefined })}`, 3600e3, args.fresh, () => imageSearchLive(args));
}
async function imageSearchLive({ image, sort = 'default', price_min, price_max, limit = 48 }) {
  if (!image) throw new Error('Нужен путь к картинке или URL');
  const file = await prepImage(image);
  rateLimit();
  const p = await page();
  const got = [];
  const onResp = async (r) => {
    if (!/mtop\.relationrecommend\.wirelessrecommend\.recommend\//i.test(r.url())) return;
    try { const j = parseJsonp(await r.text()); if (j?.data?.pltInfo && j.data.itemsArray?.length) got.push(j); } catch { }
  };
  await gotoRetry(p, 'https://s.taobao.com/search?q=%E8%A1%A3%E6%9C%8D&tab=all');
  await p.locator('.image-search-icon-wrapper').first().waitFor({ timeout: 20000 }).catch(() => { });
  checkBlocked(p, (await p.content()).slice(0, 30000));
  await p.click('.image-search-icon-wrapper');
  const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 10000 }), p.getByText('上传图片', { exact: true }).click()]);
  await fc.setFiles(file);
  await p.waitForTimeout(2500);
  p.on('response', onResp);
  try {
    await p.locator('[class*=image-search-context] >> text=搜索').last().click();
    const until = Date.now() + 25000;
    while (!got.length && Date.now() < until) await p.waitForTimeout(500);
  } finally { p.off('response', onResp); }
  if (!got.length) { checkBlocked(p, (await p.content()).slice(0, 30000)); throw new Error('Поиск по фото не вернул товары'); }
  const items = sortFilter(mapItems(got.flatMap(g => g.data.itemsArray)), { sort, price_min, price_max });
  return { success: true, image, currency: 'CNY', count: items.length, items: items.slice(0, limit) };
}

// ---------- карточка ----------
async function item({ url, max_skus = 80, fresh = false }) {
  const cid = itemIdOf(url);
  const full = await cached(`item_${cid}`, 12 * 3600e3, fresh, () => itemLive({ url, max_skus: 2000 }));
  return full?.skus ? { ...full, skus: full.skus.slice(0, max_skus) } : full;
}
async function itemLive({ url, max_skus = 80 }) {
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
      skuId: s.skuId, propPath: s.propPath,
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
    shopScores: Object.fromEntries((d.seller?.evaluates || []).map(e => [e.type, `${String(e.score).trim()} ${e.levelText || ''}`.trim()])),
    shop: d.seller?.shopName, sellerNick: d.seller?.sellerNick, sellerUid: d.seller?.encryptUid, sellerType: d.seller?.sellerType === 'B' ? 'Tmall' : 'Taobao', shopUrl: d.seller?.pcShopUrl || d.seller?.shopUrl,
    options: props.map(pr => ({ name: pr.name, values: (pr.values || []).map(v => v.name) })),
    optionImages: Object.fromEntries(props.flatMap(pr => (pr.values || []).filter(v => v.image).map(v => [v.name, v.image]))),
    images: (d.item?.images || []).slice(0, 6),
    skus,
    guarantees: [...new Set((d.componentsVO?.extensionInfoVO?.infos || []).filter(i => i.type === 'GUARANTEE').flatMap(i => (i.items || []).flatMap(x => x.text || [])))],
    shipping: s2i['0']?.logisticsTime || null,
  };
}

// ---------- сравнение ----------
async function compare({ urls, size }) {
  if (!Array.isArray(urls) || urls.length < 2) throw new Error('Нужно 2+ ссылки');
  if (urls.length > 10) throw new Error('Не больше 10 товаров за раз');
  const rows = [];
  for (const u of urls) {
    try {
      const it = await item({ url: u, max_skus: 400 });
      const inStock = it.skus.filter(s => !(typeof s.stock === 'number' && s.stock <= 0));
      const prices = inStock.map(s => s.price).filter(Boolean);
      const sizeOpt = it.options.find(o => /尺码|码|size|鞋码|尺寸/i.test(o.name));
      const sizesInStock = sizeOpt ? [...new Set(inStock.flatMap(s => s.options.split('; ').filter(x => x.startsWith(sizeOpt.name + ':')).map(x => x.split(': ')[1])))] : [];
      rows.push({
        id: it.id, url: it.url, title: it.title, shop: it.shop, shopType: it.sellerType, shopScores: it.shopScores,
        priceMin: prices.length ? Math.min(...prices) : num(it.price), priceMax: prices.length ? Math.max(...prices) : num(it.price),
        colors: it.options.find(o => /颜色|color|色/i.test(o.name))?.values || [],
        sizesInStock, hasSize: size ? sizesInStock.some(x => String(x).toUpperCase().includes(String(size).toUpperCase())) : undefined,
        shipping: it.shipping, guarantees: it.guarantees,
      });
    } catch (e) { rows.push({ url: u, error: e.message }); }
  }
  const ok = rows.filter(r => !r.error && r.priceMin);
  const cheapest = ok.sort((a, b) => a.priceMin - b.priceMin)[0];
  return { success: true, currency: 'CNY', cheapest: cheapest ? { id: cheapest.id, priceMin: cheapest.priceMin } : null, items: rows };
}

// ---------- корзина ----------
async function cart({ limit = 100 }) {
  const { got } = await openAndCapture('https://cart.taobao.com/cart.htm', /mtop\.trade\.query\.bag/i, { waitMs: 20000, want: j => !!j?.data?.data });
  if (!got.length) throw new Error('Не получил корзину');
  const d = got[got.length - 1].data.data;
  const items = Object.keys(d).filter(k => /^item_/.test(k)).map(k => d[k].fields).filter(f => f?.cartId).map(f => ({
    cartId: f.cartId, itemId: f.itemId, url: `https://item.taobao.com/item.htm?id=${f.itemId}`,
    title: f.title, shop: f.shopTitle, sku: f.sku?.title || '', skuId: f.sku?.skuId,
    quantity: f.quantity, price: f.pay?.now != null ? f.pay.now / 100 : null,
    priceAfterShopDiscount: f.pay?.shopPromotionPriceTitle || null,
    invalid: !!f.isInvalid, tags: (f.tags || []).map(t => t.text).filter(Boolean),
  }));
  const total = items.filter(i => !i.invalid).reduce((a, i) => a + (i.price || 0) * (i.quantity || 1), 0);
  return { success: true, currency: 'CNY', count: items.length, total: Math.round(total * 100) / 100, items: items.slice(0, limit) };
}

/** Найти SKU по skuId или по тексту вариантов ("黑色 42" / "42"). */
function pickSku(it, { sku_id, options }) {
  if (sku_id) { const s = it.skus.find(x => String(x.skuId) === String(sku_id)); if (!s) throw new Error(`Нет SKU ${sku_id}`); return s; }
  if (!it.skus.length) return null; // товар без вариантов
  if (!options) throw new Error('Укажи options (например "黑色 42") или sku_id. Варианты: ' + it.options.map(o => `${o.name}: ${o.values.join(', ')}`).join(' | '));
  const want = String(options).split(/[\s,;/]+/).filter(Boolean).map(x => x.toLowerCase());
  const vals = (s) => s.options.split('; ').map(x => x.split(': ').slice(1).join(': ').toLowerCase());
  let m = it.skus.filter(s => want.every(w => vals(s).some(v => v === w)));
  if (!m.length) m = it.skus.filter(s => want.every(w => vals(s).some(v => v.includes(w))));
  if (m.length !== 1) throw new Error(m.length ? `Неоднозначно, подходят: ${m.slice(0, 8).map(s => s.options).join(' | ')}` : `Не нашёл вариант "${options}". Есть: ${it.options.map(o => `${o.name}: ${o.values.join(', ')}`).join(' | ')}`);
  return m[0];
}

async function cartAdd({ url, sku_id, options, quantity = 1 }) {
  const it = await item({ url, max_skus: 1000, fresh: true }); // нужна открытая страница товара и свежий остаток
  const sku = pickSku(it, { sku_id, options });
  if (sku && typeof sku.stock === 'number' && sku.stock < quantity) throw new Error(`Нет в наличии: ${sku.options}, остаток ${sku.stock}`);
  const p = await page();
  if (!p.url().includes(it.id)) throw new Error('Страница товара потерялась, повтори');
  if (sku) for (const pv of String(sku.propPath).split(';')) {
    const vid = pv.split(':')[1];
    const el = p.locator(`[data-vid="${vid}"]`).first();
    await el.waitFor({ timeout: 10000 });
    if (!/isSelected/i.test(await el.getAttribute('class') || '')) { await el.click(); await p.waitForTimeout(700); }
  }
  if (quantity > 1) {
    const q = p.locator('input[class*=countValue], input[class*=quantity], [class*=Quantity] input').first();
    if (await q.count()) { await q.fill(String(quantity)); await p.waitForTimeout(500); } else throw new Error('Не нашёл поле количества, добавь по одному');
  }
  let res = null;
  const onResp = async (r) => { if (/mtop\.trade\.addbag/i.test(r.url())) { try { res = parseJsonp(await r.text()); } catch { } } };
  p.on('response', onResp);
  try {
    await p.locator('button').filter({ hasText: /^加入购物车$/ }).first().click();
    const until = Date.now() + 15000;
    while (!res && Date.now() < until) await p.waitForTimeout(400);
  } finally { p.off('response', onResp); }
  if (!res) throw new Error('Таобао не ответил на добавление (возможно, нужен выбор ещё одного параметра или капча)');
  const ok = /SUCCESS/.test((res.ret || []).join(' '));
  return { success: ok, itemId: it.id, title: it.title, sku: sku?.options || null, price: sku?.price ?? num(it.price), quantity, cartId: res.data?.cartId ? String(res.data.cartId) : null, message: res.data?.msg || (res.ret || []).join(' ') };
}

async function cartRemove({ cart_id, url }) {
  if (!cart_id && !url) throw new Error('Нужен cart_id (из tb_cart) или ссылка на товар');
  const list = await cart({});
  const target = cart_id ? list.items.find(i => i.cartId === String(cart_id)) : list.items.find(i => i.itemId === itemIdOf(url));
  if (!target) throw new Error('Такого товара в корзине нет');
  const p = await page();
  const marked = await p.evaluate(({ itemId, sku }) => {
    const rows = [...document.querySelectorAll('[class*=cartItemInfoContainer]')].filter(r => r.querySelector(`a[href*="${itemId}"]`) && (!sku || r.innerText.replace(/\s/g, '').includes(sku.split(';').pop())));
    if (rows.length !== 1) return rows.length;
    const del = [...rows[0].querySelectorAll('*')].find(e => (e.innerText || '').trim() === '删除' && e.children.length === 0);
    if (!del) return -1; del.setAttribute('data-mcp-del', '1'); return 1;
  }, { itemId: target.itemId, sku: target.sku });
  if (marked !== 1) throw new Error(`Не смог однозначно найти строку в корзине (${marked})`);
  let res = null;
  const onResp = async (r) => { if (/mtop\.trade\.(delete|remove|update)\w*bag|mtop\.trade\.bag\.\w*(del|update)/i.test(r.url())) { try { res = parseJsonp(await r.text()); } catch { } } };
  p.on('response', onResp);
  try {
    await p.locator('[data-mcp-del="1"]').click();
    await p.locator('button.ant-btn-primary').filter({ hasText: /^删\s*除$/ }).first().click({ timeout: 8000 });
    const until = Date.now() + 10000;
    while (!res && Date.now() < until) await p.waitForTimeout(400);
  } finally { p.off('response', onResp); }
  const after = await cart({});
  const gone = !after.items.some(i => i.cartId === target.cartId);
  return { success: gone, removed: { cartId: target.cartId, title: target.title, sku: target.sku }, api: res ? (res.ret || []).join(' ') : null, cartCount: after.count };
}

// ---------- чат с продавцом (旺旺, веб-версия) ----------
const SENT_LOG = path.join(HOME, 'sent.json');
const IM = 'https://market.m.taobao.com/app/im/chat/index.html';

async function imFrame(p) {
  for (let i = 0; i < 40; i++) {
    const f = p.frames().find(x => /\/app\/im\/chat-core\//.test(x.url()));
    if (f && await f.locator('.message-list, .ww_conversation').first().count().catch(() => 0)) return f;
    await p.waitForTimeout(500);
  }
  checkBlocked(p, (await p.content()).slice(0, 30000));
  throw new Error('Не открылся чат 旺旺');
}

async function openItemChat(url) {
  const it = await item({ url, max_skus: 1 });
  if (!it.sellerUid) throw new Error('Не нашёл продавца у товара');
  const u = `${IM}?gid=${it.id}&encryptUid=${encodeURIComponent(it.sellerUid)}&bizType=11001&extraParams=${encodeURIComponent(JSON.stringify({ pageSource: 'taobao_pc', itemId: it.id, extParams: {} }))}`;
  rateLimit();
  const p = await page();
  await gotoRetry(p, u);
  const f = await imFrame(p);
  // Диалог выбирается не сразу; если висит «您尚未选择联系人» — кликаем диалог магазина сами.
  for (let i = 0; i < 30; i++) {
    const t = await f.locator('.message-list, .ww_message').first().innerText().catch(() => '');
    const hasEditor = await f.locator('pre.edit[contenteditable]').count().catch(() => 0);
    if (hasEditor && !/尚未选择联系人/.test(t)) break;
    if (i === 8 || i === 18) await f.locator('.conversation-item').filter({ hasText: it.shop || '' }).first().click().catch(() => { });
    await p.waitForTimeout(500);
  }
  if (!await f.locator('pre.edit[contenteditable]').count()) throw new Error('Не открылся диалог с продавцом');
  await p.waitForTimeout(2000); // история догружается
  return { p, f, it };
}

/** Разбор ленты: блоки «отправитель / YYYY-MM-DD HH:MM:SS / текст / [未读|已读]». */
async function messages(f, max = 40, myNick = '') {
  const raw = await f.locator('.message-list').first().innerText().catch(() => '');
  const lines = raw.split('\n').map(x => x.replace(/\u0001/g, '').trim());
  const ts = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/;
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    if (!ts.test(lines[i])) continue;
    const sender = lines[i - 1];
    const body = [];
    for (let j = i + 1; j < lines.length && !(j + 1 < lines.length && ts.test(lines[j + 1])); j++) {
      if (/^(未读|已读)$/.test(lines[j])) continue;
      if (lines[j]) body.push(lines[j]);
    }
    out.push({ from: myNick && sender === myNick ? 'me' : 'seller', sender, at: lines[i], text: body.join('\n') });
  }
  return out.slice(-max);
}

async function myNick() {
  const c = await getContext();
  return (await isLoggedIn(c)).nick || '';
}

async function chats({ limit = 30 }) {
  rateLimit();
  const p = await page();
  await gotoRetry(p, IM);
  const f = await imFrame(p);
  for (let i = 0; i < 20 && !(await f.locator('.conversation-item').count()); i++) await p.waitForTimeout(500);
  await p.waitForTimeout(1000);
  const list = await f.$$eval('.conversation-item', els => els.map(e => e.innerText.split('\n').map(s => s.trim()).filter(Boolean)));
  return { success: true, count: list.length, chats: list.slice(0, limit).map(l => ({ seller: l[0], time: l.find(x => /^\d{1,2}:\d{2}$|\d+[-/月]\d+|昨天|星期/.test(x)) || '', last: l.slice(1).filter(x => !/^\d{1,2}:\d{2}$/.test(x)).join(' ').slice(0, 200), unread: Number(l.find(x => /^\d{1,3}$/.test(x)) || 0) })) };
}

async function readChat({ url, max = 40 }) {
  const { f, it } = await openItemChat(url);
  const msgs = await messages(f, max, await myNick());
  const raw = msgs.length ? undefined : (await f.locator('.message-list').first().innerText().catch(() => '')).slice(-3000);
  return { success: true, itemId: it.id, shop: it.shop, messages: msgs, ...(raw ? { raw } : {}) };
}

function logSent(rec) {
  let log = []; try { log = JSON.parse(fs.readFileSync(SENT_LOG, 'utf8')); } catch { }
  log.push(rec); fs.writeFileSync(SENT_LOG, JSON.stringify(log.slice(-500), null, 1));
}

async function send({ url, text, attach_item = false }) {
  if (!text?.trim() && !attach_item) throw new Error('Пустой текст');
  if (text && text.length > 500) throw new Error('Не больше 500 символов');
  const { p, f, it } = await openItemChat(url);
  let itemSent = null;
  if (attach_item) { // карточка товара кнопкой «发送宝贝链接»; ссылка текстом в веб-旺旺 не уходит
    const before = (await f.locator('.message-list').first().innerText().catch(() => '')).length;
    await f.locator('.goods-send-item').first().click({ force: true, timeout: 10000 });
    for (let i = 0; i < 20 && itemSent === null; i++) { await p.waitForTimeout(500); if ((await f.locator('.message-list').first().innerText().catch(() => '')).length > before) itemSent = true; }
    itemSent = !!itemSent;
    if (!itemSent) await p.screenshot({ path: path.join(HOME, 'last-card-fail.png') }).catch(() => { });
    if (itemSent) logSent({ at: new Date().toISOString(), itemId: it.id, shop: it.shop, text: '[карточка товара]' });
    if (!text?.trim()) return { success: itemSent, itemId: it.id, shop: it.shop, itemCardSent: itemSent };
  }
  const box = f.locator('pre.edit[contenteditable]').first();
  await box.click(); await p.keyboard.type(text, { delay: 15 });
  await p.waitForTimeout(400);
  await f.locator('button.send-btn').first().click();
  let delivered = false;
  const norm = (x) => String(x).replace(/\s+/g, '');
  for (let i = 0; i < 30 && !delivered; i++) {
    await p.waitForTimeout(500);
    const msgs = await messages(f, 60, await myNick());
    delivered = msgs.some(m => m.from === 'me' && norm(m.text).includes(norm(text).slice(0, 20)));
  }
  if (delivered) logSent({ at: new Date().toISOString(), itemId: it.id, shop: it.shop, text });
  return { success: delivered, itemId: it.id, shop: it.shop, ...(itemSent !== null ? { itemCardSent: itemSent } : {}), ...(delivered ? {} : { error: 'Сообщение не появилось в чате, проверь вручную' }) };
}

// ---------- оформление заказа ----------
/** Отметить в корзине ровно нужные cartId, нажать 结算 и дождаться страницы подтверждения. */
async function toConfirmPage(cart_ids) {
  const ids = (Array.isArray(cart_ids) ? cart_ids : [cart_ids]).map(String).filter(Boolean);
  if (!ids.length) throw new Error('Нужны cart_ids из tb_cart');
  const list = await cart({});
  const chosen = ids.map(id => list.items.find(i => i.cartId === id));
  if (chosen.some(x => !x)) throw new Error('Части cart_ids нет в корзине: ' + ids.filter((id, k) => !chosen[k]).join(', '));
  if (chosen.some(x => x.invalid)) throw new Error('Есть недоступные товары: ' + chosen.filter(x => x.invalid).map(x => x.title).join('; '));
  const p = await page();
  // строки корзины: отмечаем нужные, снимаем отметку с остальных
  const marks = await p.evaluate((targets) => {
    const out = [];
    for (const row of document.querySelectorAll('[class*=cartItemInfoContainer]')) {
      const a = row.querySelector('a[href*="id="]'); if (!a) continue;
      const u = new URL(a.href, location.href); const itemId = u.searchParams.get('id'), skuId = u.searchParams.get('skuId');
      let x = row, cb = null;
      for (let i = 0; i < 6 && x && !cb; i++) { x = x.parentElement; cb = x?.querySelector('label.ant-checkbox-wrapper'); }
      if (!cb) continue;
      const want = targets.some(t => t.itemId === itemId && (!t.skuId || !skuId || t.skuId === skuId));
      const checked = /ant-checkbox-wrapper-checked/.test(cb.className);
      const key = 'mcp' + out.length; cb.setAttribute('data-mcp-cb', key);
      out.push({ key, want, checked });
    }
    return out;
  }, chosen.map(c => ({ itemId: String(c.itemId), skuId: c.skuId ? String(c.skuId) : '' })));
  if (marks.filter(m => m.want).length !== ids.length) throw new Error(`В корзине нашлось ${marks.filter(m => m.want).length} строк из ${ids.length}`);
  for (const m of marks) if (m.want !== m.checked) { await p.locator(`[data-mcp-cb="${m.key}"]`).click(); await p.waitForTimeout(900); }
  await p.waitForTimeout(1200);
  const np = p.context().waitForEvent('page', { timeout: 6000 }).catch(() => null);
  await p.locator('div,button,a').filter({ hasText: /^结算/ }).last().click();
  const q = (await np) || p;
  for (let i = 0; i < 40 && !/confirm_order/.test(q.url()); i++) await q.waitForTimeout(500);
  if (!/confirm_order/.test(q.url())) { checkBlocked(q, (await q.content()).slice(0, 30000)); throw new Error('Не открылась страница подтверждения заказа'); }
  await q.getByText(/^提交订单/).first().waitFor({ timeout: 20000 });
  await q.waitForTimeout(1500);
  return { q, chosen };
}

async function readConfirm(q) {
  const t = (await q.evaluate(() => document.body.innerText)).split('\n').map(x => x.trim()).filter(Boolean);
  const join = (a) => a.join('').replace(/\s+/g, '');
  const money = (label) => { const i = t.indexOf(label); if (i < 0) return null; const seg = []; for (let j = i + 1; j < t.length && j < i + 6; j++) { if (/^[￥¥\d.]+$/.test(t[j])) seg.push(t[j]); else if (seg.length) break; } return num(join(seg)); };
  const pay = t.indexOf('付款详情');
  const after = pay >= 0 ? t.slice(pay) : t;
  const totalIdx = after.indexOf('合计');
  const total = totalIdx >= 0 ? num(join(after.slice(totalIdx + 1, totalIdx + 6).filter(x => /^[￥¥\d.]+$/.test(x)))) : null;
  const count = num(after[after.indexOf('共') + 1]);
  const discounts = [];
  for (const lbl of ['店铺优惠', '官方立减', '平台优惠', '首单礼金', '跨店满减', '优惠共减']) { const v = (() => { const i = after.indexOf(lbl); if (i < 0) return null; const seg = []; for (let j = i + 1; j < after.length && j < i + 6; j++) { if (/^[￥¥\d.]+$/.test(after[j])) seg.push(after[j]); else if (seg.length) break; } return num(join(seg)); })(); if (v) discounts.push(`${lbl} −${v}`); }
  const ai = t.indexOf('确认收货地址');
  const addrLines = ai >= 0 ? t.slice(ai + 1, ai + 8).filter(x => !/^(使用新地址|管理地址|默认)$/.test(x)) : [];
  const region = addrLines[0] || '';
  const phone = (addrLines.find(x => /^1\d{10}$/.test(x)) || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  const ship = t.find(x => /预计.*发货|发货时间/.test(x)) || null;
  const submitText = await q.getByText(/^提交订单/).first().innerText().catch(() => '');
  return { region, phone, shipping: ship, count, discounts, total, submitButton: submitText.replace(/\s+/g, '') };
}

async function checkoutPreview({ cart_ids }) {
  const { q, chosen } = await toConfirmPage(cart_ids);
  const c = await readConfirm(q);
  return {
    success: true, currency: 'CNY', stage: 'preview — заказ НЕ создан',
    items: chosen.map(x => ({ cartId: x.cartId, title: x.title, sku: x.sku, quantity: x.quantity, cartPrice: x.price, shop: x.shop })),
    address: { region: c.region, phone: c.phone }, shipping: c.shipping, count: c.count, discounts: c.discounts, total: c.total,
    next: `Чтобы создать заказ: tb_checkout_submit с теми же cart_ids и expected_total=${c.total} — только после явного «да» пользователя.`,
  };
}

async function checkoutSubmit({ cart_ids, expected_total }) {
  if (expected_total == null) throw new Error('Нужен expected_total из tb_checkout_preview');
  const { q, chosen } = await toConfirmPage(cart_ids);
  const c = await readConfirm(q);
  if (c.total == null || Math.abs(c.total - Number(expected_total)) > 0.009) throw new Error(`Итог изменился: был ${expected_total}, сейчас ${c.total}. Заказ НЕ создан, покажи пользователю новую сумму.`);
  const before = q.url();
  await q.getByText(/^提交订单/).first().click();
  for (let i = 0; i < 40 && q.url() === before; i++) await q.waitForTimeout(500);
  await q.waitForTimeout(3000);
  const url = q.url();
  const cashier = /alipay\.com|cashier|pay\./i.test(url);
  logSent({ at: new Date().toISOString(), kind: 'order', cart_ids: chosen.map(x => x.cartId), total: c.total, landed: url.slice(0, 120) });
  return {
    success: url !== before, currency: 'CNY', total: c.total, items: chosen.map(x => `${x.title} | ${x.sku}`),
    landedOn: cashier ? 'касса Alipay' : url.slice(0, 120),
    next: 'Заказ создан и ждёт оплаты (待付款). Оплату пользователь подтверждает сам: в приложении Taobao → 我的淘宝 → 待付款, или на открывшейся кассе. Неоплаченный заказ можно отменить.',
  };
}

// ---------- заказы и трек-номера ----------
const ORDER_TABS = { all: '', unpaid: 'waitPay', to_ship: 'waitSend', shipped: 'waitConfirm', to_rate: 'waitRate' };

async function orders({ status = 'all', page: pg = 1, limit = 30 }) {
  const tab = ORDER_TABS[status] ?? '';
  const u = 'https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm' + (tab ? `?tabCode=${tab}` : '');
  const { got } = await openAndCapture(u, /mtop\.taobao\.order\.queryboughtlistv2/i, { waitMs: 20000, want: j => !!j?.data?.data });
  if (!got.length) throw new Error('Не получил список заказов');
  const dd = got[got.length - 1].data.data;
  const out = [];
  for (const k of Object.keys(dd).filter(k => /^shopInfo_/.test(k))) {
    const sh = dd[k].fields || {}; const id = sh.orderId;
    const items = Object.keys(dd).filter(x => x.startsWith(`orderItemInfo_${id}_`)).map(x => dd[x].fields?.item).filter(Boolean).map(it => ({
      itemId: it.itemId, url: `https://item.taobao.com/item.htm?id=${it.itemId}`, title: it.title, sku: it.skuText || (it.skuInfo || []).map(s => s.skuValue).join(' '),
      quantity: Number(it.quantity || 1), paid: num(it.priceInfo?.actualTotalFee || it.priceInfo?.promotion), pic: it.pic ? 'https:' + it.pic.replace(/^https?:/, '').replace(/_\d+x\d+\.jpg$/, '') : '',
    }));
    const pay = dd[`orderPayment_${id}`]?.fields;
    const ops = (dd[`operations_${id}`]?.fields?.values || []).map(o => o.name);
    out.push({ orderId: id, created: sh.createTime, shop: sh.shopName, status: sh.tradeTitle, paid: num(pay?.actualFee?.value), canTrack: ops.includes('查看物流'), items });
  }
  return { success: true, status, page: pg, currency: 'CNY', count: out.length, orders: out.slice(0, limit) };
}

async function orderTracking({ order_id }) {
  if (!/^\d{10,}$/.test(String(order_id || ''))) throw new Error('Нужен order_id из tb_orders');
  const { got } = await openAndCapture(`https://trade.taobao.com/trade/detail/trade_order_detail.htm?biz_order_id=${order_id}`, /mtop\.taobao\.order\.query\.detailv2/i, { waitMs: 20000, want: j => !!j?.data?.data });
  if (!got.length) throw new Error('Не получил детали заказа');
  const dd = got[got.length - 1].data.data;
  const pk = dd.logisticsPackages?.fields?.packageInfos || [];
  const la = Object.keys(dd).find(k => /^logisticsAddress_/.test(k));
  const lg = la ? dd[la].fields?.logisticsData : null;
  const steps = (dd[Object.keys(dd).find(k => /^statusStep_/.test(k))]?.fields?.pcDetailOrderStepVOList || []);
  return {
    success: true, orderId: String(order_id),
    step: steps.find(x => x.orderStepStatus === 'CURRENT')?.orderStep || null,
    shipped: steps.some(x => x.orderStep === '卖家发货' && x.orderStepStatus === 'PASSED'),
    logisticsStatus: lg?.status || null, lastEvent: lg?.detailText || null,
    packages: pk.map(x => ({ company: (x.companyInfos || []).map(c => c.companyName).join(', '), trackNo: x.mailNo || null, goods: (x.goodsInfos || []).map(g => ({ name: g.goodsName, qty: Number(g.goodsQuantity || 1), sku: g.sellProperty })) })),
  };
}

// ---------- вход ----------
async function isLoggedIn(c) {
  const cookies = await c.cookies('https://www.taobao.com');
  const get = (n) => cookies.find(k => k.name === n)?.value;
  return { loggedIn: !!(get('unb') || get('_nk_') || get('lgc')) && !!get('cookie2'), nick: decodeURIComponent(get('_nk_') || get('lgc') || '').replace(/\\u([\da-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))) || null };
}

async function login({ timeout_min = 10, url }) {
  const c = await getContext({ headless: false, offscreen: false });
  const p = c.pages()[0] || await c.newPage();
  // url: страница, которая уводит на login_jump (антибот на карточках) — вход проходится прямо там
  await gotoRetry(p, url || 'https://login.taobao.com/', { bypassGuard: true });
  if (url) await p.waitForTimeout(4000);
  const until = Date.now() + timeout_min * 60000;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  while (Date.now() < until) {
    if (ctx !== c) return { success: false, error: 'Окно браузера закрыто до входа' };
    clearTimeout(idleTimer); // не даём таймеру простоя закрыть окно, пока человек входит
    const s = await isLoggedIn(c).catch(() => ({}));
    const onLogin = c.pages().some(pp => /login\.taobao|passport|punish|_____tmd_____/.test(pp.url()));
    // Капча-слайдер (baxia/nocaptcha) может висеть поверх обычной страницы или в iframe — ждём, пока её пройдут
    let captcha = false;
    for (const pp of c.pages()) for (const fr of pp.frames()) {
      if (/punish|nocaptcha|baxia/i.test(fr.url())) captcha = true;
      else if (/nc_iconfont|baxia-dialog|请拖动|向右滑动|滑动验证|拖动到最右边/.test(await fr.content().catch(() => ''))) captcha = true;
    }
    if (s.loggedIn && !onLogin && !captcha) {
      clearCooldown(); await sleep(3000); await c.close(); ctx = null; return { success: true, loggedIn: true, nick: s.nick }; }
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
  { name: 'tb_login', description: 'Открыть окно браузера для входа в Taobao (QR в приложении Taobao или SMS, вводит пользователь). Также для прохождения слайдер-капчи. Если карточки уводят на вход (login_jump) — передай url этой карточки, вход пройдётся прямо на ней.', inputSchema: { type: 'object', properties: { timeout_min: { type: 'number' }, url: { type: 'string' } } } },
  { name: 'tb_search', description: 'Поиск на s.taobao.com: цена (CNY), продажи, магазин, город, ad=рекламное место, ссылка. Запрос пиши на китайском: русский текст пользователя переведи сам и, если нужно, сделай 2–3 варианта запроса. sort: default, price_asc, price_desc, orders.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, page: { type: 'number' }, sort: { type: 'string', enum: ['default', 'price_asc', 'price_desc', 'orders'] }, price_min: { type: 'number' }, price_max: { type: 'number' }, limit: { type: 'number' }, fresh: { type: 'boolean', description: 'Не брать из кэша (кэш поиска 1 ч)' } }, required: ['query'] } },
  { name: 'tb_image_search', description: 'Поиск по фото-референсу (拍立淘): локальный путь или URL картинки → похожие товары с ценой, продажами, магазином, картинкой. Первым часто идёт тот же товар.',
    inputSchema: { type: 'object', properties: { image: { type: 'string', description: 'Путь к файлу (jpg/png/webp/heic) или URL' }, sort: { type: 'string', enum: ['default', 'price_asc', 'price_desc', 'orders'] }, price_min: { type: 'number' }, price_max: { type: 'number' }, limit: { type: 'number' } }, required: ['image'] } },
  { name: 'tb_item', description: 'Карточка товара Taobao/Tmall: все варианты (SKU) с ценами в CNY и остатком, свойства, продажи, магазин.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Ссылка на товар или id' }, max_skus: { type: 'number' }, fresh: { type: 'boolean', description: 'Не брать из кэша (кэш карточки 12 ч)' } }, required: ['url'] } },
  { name: 'tb_compare', description: 'Сравнить 2–10 товаров: диапазон цен по вариантам в наличии, цвета, размеры в наличии, оценки магазина, срок отправки, гарантии (например, 7天无理由退货). size — проверить конкретный размер.',
    inputSchema: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' } }, size: { type: 'string' } }, required: ['urls'] } },
  { name: 'tb_cart', description: 'Корзина Таобао: товары (cartId, вариант, цена, количество, магазин), итог в CNY.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },
  { name: 'tb_cart_add', description: 'Добавить товар в корзину. Вариант: options текстом значений ("黑色 42", "XL") или sku_id из tb_item. Проверяет остаток. Это НЕ покупка; оформление и оплату делает пользователь.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, options: { type: 'string' }, sku_id: { type: 'string' }, quantity: { type: 'number' } }, required: ['url'] } },
  { name: 'tb_cart_remove', description: 'Убрать товар из корзины по cart_id (из tb_cart) или ссылке на товар.',
    inputSchema: { type: 'object', properties: { cart_id: { type: 'string' }, url: { type: 'string' } } } },
  { name: 'tb_chats', description: 'Список диалогов 旺旺 с продавцами.', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },
  { name: 'tb_read_chat', description: 'Переписка с продавцом товара (по ссылке на товар): сообщения me/seller.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, max: { type: 'number' } }, required: ['url'] } },
  { name: 'tb_send', description: 'Написать продавцу товара в 旺旺. ВЫЗЫВАТЬ ТОЛЬКО после подтверждения текста пользователем. Пиши по-китайски коротко (перевод — твой), например про замеры, наличие размера, сроки отправки.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, text: { type: 'string' }, attach_item: { type: 'boolean', description: 'Сначала отправить карточку товара (боты магазинов часто просят «发个链接»)' } }, required: ['url'] } },
  { name: 'tb_checkout_preview', description: 'Предпросмотр заказа по cart_ids из tb_cart: открывает страницу подтверждения, возвращает адрес (регион, маскированный телефон), скидки, срок отправки и итог к оплате. Заказ НЕ создаётся.',
    inputSchema: { type: 'object', properties: { cart_ids: { type: 'array', items: { type: 'string' } } }, required: ['cart_ids'] } },
  { name: 'tb_checkout_submit', description: 'Создать заказ (нажать 提交订单). ВЫЗЫВАТЬ ТОЛЬКО после явного «да» пользователя на конкретные товары и сумму из tb_checkout_preview. Проверяет, что итог равен expected_total, иначе не создаёт. Оплату НЕ делает: заказ остаётся «待付款», пользователь платит сам.',
    inputSchema: { type: 'object', properties: { cart_ids: { type: 'array', items: { type: 'string' } }, expected_total: { type: 'number' } }, required: ['cart_ids', 'expected_total'] } },
  { name: 'tb_orders', description: 'Мои заказы Таобао: orderId, дата, магазин, статус (等待买家付款/买家已付款/卖家已发货/交易成功…), сумма, товары (название, вариант, кол-во, цена, ссылка, фото). status: all, unpaid, to_ship, shipped, to_rate.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['all', 'unpaid', 'to_ship', 'shipped', 'to_rate'] }, limit: { type: 'number' } } } },
  { name: 'tb_order_tracking', description: 'Трек-номер(а) по заказу: служба доставки, номер, товары в посылке, текущий этап и последнее событие.',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

const handlers = { tb_status: status, tb_login: login, tb_search: search, tb_image_search: imageSearch, tb_item: item, tb_compare: compare, tb_cart: cart, tb_cart_add: cartAdd, tb_cart_remove: cartRemove, tb_chats: chats, tb_read_chat: readChat, tb_send: send, tb_checkout_preview: checkoutPreview, tb_checkout_submit: checkoutSubmit, tb_orders: orders, tb_order_tracking: orderTracking };

// Один «дом» на аккаунт: если в профиле лежит DISABLED, эта копия не работает (аккаунт живёт на другом IP).
const DISABLED = path.join(HOME, 'DISABLED');
if (fs.existsSync(DISABLED)) for (const k of Object.keys(handlers)) handlers[k] = async () => { throw new Error('Эта копия Таобао выключена: ' + fs.readFileSync(DISABLED, 'utf8').trim()); };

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
