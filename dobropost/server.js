#!/usr/bin/env node
/**
 * MCP-сервер для DobroPost (sklad.dobropost.com): заводит карточки входящих посылок
 * («Товары» → «Ожидаются» → «Создать товар») от аккаунта пользователя.
 * Постоянный профиль браузера в ~/.mcp-dobropost/profile. Вход один раз через dp_login (логин/пароль вводит пользователь).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

const BASE = 'https://sklad.dobropost.com';
const HOME = path.join(os.homedir(), '.mcp-dobropost');
const PROFILE = process.env.DP_PROFILE || path.join(HOME, 'profile');
const IDLE_MS = 5 * 60 * 1000;
fs.mkdirSync(HOME, { recursive: true });

// На маленьком сервере один Chromium на всех: MCP_BROWSER_LOCK=/opt/mcp-shared/browser-lock.mjs
const LOCK = process.env.MCP_BROWSER_LOCK ? await import(process.env.MCP_BROWSER_LOCK) : null;

let ctx = null, ctxHeadless = true, idleTimer = null;

async function getContext({ headless = process.env.DP_HEADLESS !== '0' } = {}) {
  if (ctx && ctxHeadless !== headless) { await ctx.close().catch(() => { }); ctx = null; }
  if (!ctx) {
    if (LOCK) await LOCK.acquire('dobropost');
    ctx = await chromium.launchPersistentContext(PROFILE, {
      headless, viewport: { width: 1366, height: 900 }, locale: 'ru-RU',
      ...(process.env.DP_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
      args: ['--disable-blink-features=AutomationControlled', '--disable-gpu', '--disable-quic' /* QUIC (UDP) через VPN роняет первый запрос: ERR_SOCKET_NOT_CONNECTED */],
    });
    ctxHeadless = headless;
    const me = ctx; me.on('close', () => { if (ctx === me) ctx = null; LOCK?.release(); });
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { ctx?.close().catch(() => { }); ctx = null; }, IDLE_MS);
  return ctx;
}

async function page() { const c = await getContext(); return c.pages()[0] || c.newPage(); }

async function gotoRetry(p, url) {
  for (let a = 0; ; a++) {
    try { return await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
    catch (e) { if (a >= 2 || !/ERR_SOCKET_NOT_CONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION/.test(e.message)) throw e; await p.waitForTimeout(2000); }
  }
}

const onLoginPage = (u) => /\/(login|registration)(\b|$|\?)/.test(u);

async function login({ timeout_min = 15 }) {
  const c = await getContext({ headless: false });
  const p = c.pages()[0] || await c.newPage();
  await gotoRetry(p, BASE + '/login');
  const until = Date.now() + timeout_min * 60000;
  while (Date.now() < until) {
    if (ctx !== c) return { success: false, error: 'Окно браузера закрыто до входа' };
    clearTimeout(idleTimer);
    if (!onLoginPage(p.url()) && /dobropost\.com/.test(p.url())) { await p.waitForTimeout(3000); await c.close(); ctx = null; return { success: true, loggedIn: true }; }
    await new Promise(r => setTimeout(r, 2000));
  }
  return { success: false, error: 'Вход не выполнен за отведённое время' };
}

async function status() {
  const p = await page();
  await gotoRetry(p, BASE + '/');
  await p.waitForTimeout(2500);
  return { success: true, loggedIn: !onLoginPage(p.url()), url: p.url(), profile: PROFILE };
}

// ---------- API кабинета (токен берём из localStorage сессии) ----------
const API = 'https://api.dobropost.com/api';
const CREATED_LOG = path.join(HOME, 'created.json');
const readLog = () => { try { return JSON.parse(fs.readFileSync(CREATED_LOG, 'utf8')); } catch { return []; } };
const writeLog = (rec) => { const l = readLog(); l.push(rec); fs.writeFileSync(CREATED_LOG, JSON.stringify(l.slice(-1000), null, 1)); };

async function cabinet(pathname = '/dashboard') {
  const p = await page();
  await gotoRetry(p, BASE + pathname);
  await p.waitForTimeout(2500);
  if (onLoginPage(p.url())) throw new Error('DobroPost просит вход. Вызови dp_login.');
  return p;
}

async function apiGet(p, url) {
  return p.evaluate(async (url) => {
    const raw = localStorage.getItem('sklad-token') || '';
    let t = raw; try { const j = JSON.parse(raw); t = j.token || j.accessToken || raw; } catch { }
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + t } });
    return { status: r.status, text: await r.text() };
  }, url);
}

// Статусы «ожидаются» как в кабинете (products?section=waiting)
const WAITING = '12,13,10,5,9';
async function goods({ status_ids = WAITING, limit = 100 } = {}) {
  const p = await cabinet('/dashboard');
  const r = await apiGet(p, `${API}/client/my-goods?version=v3&offset=${limit}&page=1&statusId=${status_ids}`);
  if (r.status !== 200) throw new Error(`my-goods HTTP ${r.status}`);
  const j = JSON.parse(r.text);
  return { success: true, total: j.totalElements, items: (j.data || []).slice(0, limit) };
}

/** Локальный путь или URL картинки → JPEG/PNG до 2 МБ. */
async function prepPhoto(photo) {
  let src = photo;
  if (/^https?:\/\//.test(photo) || /^\/\//.test(photo)) {
    const r = await fetch(photo.startsWith('//') ? 'https:' + photo : photo, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`Не скачал фото: HTTP ${r.status}`);
    src = path.join(os.tmpdir(), `dp-photo-${Date.now()}`);
    fs.writeFileSync(src, Buffer.from(await r.arrayBuffer()));
  }
  src = src.replace(/^~(?=\/)/, os.homedir());
  if (!fs.existsSync(src)) throw new Error(`Нет файла ${src}`);
  const out = path.join(os.tmpdir(), `dp-photo-${Date.now()}.jpg`);
  if (process.platform === 'darwin') execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '1200', src, '--out', out], { stdio: 'ignore' }); // macOS: в JPEG, ≤1200px
  else execFileSync(process.env.DP_PYTHON || 'python3', ['-c', 'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGB");im.thumbnail((1200,1200));im.save(sys.argv[2],"JPEG",quality=80)', src, out], { stdio: 'ignore' }); // Linux: Pillow
  if (fs.statSync(out).size > 2 * 1024 * 1024) throw new Error('Фото больше 2 МБ даже после сжатия');
  return out;
}

/** Закрыть всплывающие MUI-окна (пояснения склада, промо). Возвращает их тексты. */
async function closeModals(p) {
  const notes = [];
  for (let i = 0; i < 4; i++) {
    const modal = p.locator('.MuiModal-root[role=presentation]').last();
    if (!(await modal.count()) || !(await modal.isVisible().catch(() => false))) break;
    const text = (await modal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const btns = await modal.locator('button').allInnerTexts().catch(() => []);
    if (process.env.DP_DEBUG) console.error('MODAL', text.slice(0, 400), '| BTNS', JSON.stringify(btns));
    notes.push(text.slice(0, 300));
    const yes = modal.locator('button').filter({ hasText: /понятно|соглас|подтверд|продолжить|^ок$|хорошо|выбрать|закрыть/i }).first();
    if (await yes.count()) await yes.click({ force: true }); else await p.keyboard.press('Escape');
    await p.waitForTimeout(700);
  }
  return notes;
}

async function createItem({ track, name, url, price_cny, qty = 1, photo, comment = '', with_check = false, one_click_parcel = false, dry_run = false }) {
  track = String(track || '').trim();
  if (!/^[A-Za-z0-9-]{6,40}$/.test(track)) throw new Error('Нужен трек-номер продавца (латиница/цифры)');
  if (!name || name.trim().split(/\s+/).length < 4) throw new Error('name: описание по-русски, минимум 4 слова (например «джинсы мужские чёрные клёш»)');
  if (name.length > 60) throw new Error('name: не больше 60 символов');
  if (!url) throw new Error('Нужна ссылка на товар');
  if (!photo) throw new Error('Нужно фото товара (URL или путь)');
  if (!dry_run && readLog().some(x => x.track === track && x.url === url)) throw new Error(`Карточка с треком ${track} и этой ссылкой уже заводилась (см. ${CREATED_LOG})`);
  const file = await prepPhoto(photo);
  let modalNote = [];
  const p = await cabinet('/product/create?section=waiting');
  await p.locator('input[name="incomingDeclaration"]').waitFor({ timeout: 20000 });
  await p.locator('input[name="incomingDeclaration"]').fill(track);
  await p.locator('input[name="goods.0.description"]').fill(name.trim());
  await p.locator('input[name="goods.0.infoUrl"]').fill(url);
  if (price_cny != null) await p.locator('input[name="goods.0.price"]').fill(String(price_cny));
  await p.locator('input[name="goods.0.qty"]').fill(String(qty));
  if (comment) await p.locator('textarea[name="goods.0.commentProduct"]').fill(comment.slice(0, 500));
  await p.locator('input[name="goods.0.photoUrl"]').setInputFiles(file);
  await p.waitForTimeout(2500); // загрузка фото
  modalNote = await closeModals(p);
  await p.locator('button').filter({ hasText: with_check ? /С проверкой/ : /Без проверки/ }).first().click();
  modalNote = modalNote.concat(await closeModals(p));
  await p.locator('button').filter({ hasText: one_click_parcel ? /^Создать посылку в один клик/ : /Не нужна посылка в один клик/ }).first().click();
  await p.waitForTimeout(800);
  modalNote = modalNote.concat(await closeModals(p));
  const shot = path.join(HOME, `card-${track}${dry_run ? '-dry' : ''}.png`);
  await p.screenshot({ path: shot, fullPage: true });
  const errors = await p.$$eval('[class*=error], [class*=Error], .invalid-feedback', es => es.map(e => (e.innerText || '').trim()).filter(Boolean)).catch(() => []);
  if (dry_run) return { success: true, dry_run: true, screenshot: shot, errors, modalNote };
  let resp = null;
  const onResp = async (r) => { if (/api\.dobropost\.com\/api\/.*(goods|product)/i.test(r.url()) && r.request().method() === 'POST') { resp = { status: r.status(), text: (await r.text().catch(() => '')).slice(0, 500) }; } };
  p.on('response', onResp);
  try {
    await p.locator('button').filter({ hasText: /^\s*СОЗДАТЬ ТОВАР\s*$/i }).last().click();
    for (let i = 0; i < 30 && !resp; i++) await p.waitForTimeout(500);
  } finally { p.off('response', onResp); }
  await p.waitForTimeout(2000);
  const after = await p.$$eval('[class*=error], [class*=Error], .invalid-feedback', es => es.map(e => (e.innerText || '').trim()).filter(Boolean)).catch(() => []);
  const ok = !!resp && resp.status >= 200 && resp.status < 300;
  if (ok) writeLog({ at: new Date().toISOString(), track, name, url, price_cny, qty });
  return { success: ok, track, api: resp, page: p.url(), errors: after, screenshot: shot };
}

// ---------- калькулятор доставки ----------
// Тарифы и цены услуг — из API кабинета (то же, что видит sklad.dobropost.com/calc).
// Объёмный вес по их правилам: 1 м³ = 167 кг (учитывается только на «Экспрессе»).
async function cbrRates() {
  try { const r = await fetch('https://www.cbr-xml-daily.ru/daily_json.js'); const v = (await r.json()).Valute; return { EUR: v.EUR.Value, CNY: v.CNY.Value / v.CNY.Nominal }; }
  catch { return null; }
}
const priceInName = (n) => Number((String(n).match(/(\d+)\s*₽/) || [])[1] || 0);

async function calc({ weight_kg, length_cm, width_cm, height_cm, item_price_rub, item_price_cny, items = 1, city = 'Москв', crate = false, with_check = false }) {
  if (!(weight_kg > 0)) throw new Error('Нужен weight_kg (вес с упаковкой)');
  const p = await cabinet('/dashboard');
  const t = await apiGet(p, `${API}/delivery-transport/calculate?offset=100`);
  if (t.status !== 200) throw new Error(`tariffs HTTP ${t.status}`);
  const svc = {};
  for (const n of [1, 2]) { const r = await apiGet(p, `${API}/additional-service/e-object-type/${n}`); if (r.status === 200) for (const x of JSON.parse(r.text).data || []) svc[x.id] = { name: x.title || x.name, price: priceInName([x.name, x.title, x.description].join(' ')) }; }
  const cityRe = new RegExp(city.replace(/[.*+?^${}()|[\]\\]/g, ''), 'i');
  const msk = /москв/i.test(city);
  const tariffs = JSON.parse(t.text).data.filter(x => x.isActive && (cityRe.test(x.title) || (msk && /MSK/.test(x.title))));
  const vol = length_cm && width_cm && height_cm ? Math.round(length_cm * width_cm * height_cm / 1e6 * 167 * 10) / 10 : null;
  const rates = await cbrRates();
  const priceRub = item_price_rub ?? (item_price_cny && rates ? Math.round(item_price_cny * rates.CNY) : null);
  const extras = [];
  if (crate) extras.push({ name: svc[15]?.name || 'Обрешётка посылки', rub: svc[15]?.price ?? 299 });
  if (with_check || items > 1) extras.push({ name: (svc[1]?.name || 'Проверка товара') + (items > 1 && !with_check ? ' — обязательна при 2+ товарах' : ''), rub: (svc[1]?.price ?? 100) * items });
  const extrasRub = extras.reduce((a, x) => a + x.rub, 0);
  let customs = null;
  if (priceRub && rates) {
    const eur = priceRub / rates.EUR / Math.max(items, 1); // лимит 200 € — на каждый товар
    const over = Math.max(0, eur - 200) * Math.max(items, 1);
    customs = { itemEur: Math.round(eur), overEur: Math.round(over), approxRub: Math.round(over * 0.3 * rates.EUR), note: 'по сайту DobroPost: 20% НДС + 10% пошлины с превышения 200 € на товар; оценка' };
  }
  const warnings = [];
  if (weight_kg > 31) warnings.push('Больше 31 кг на посылку — DobroPost считает это коммерческой партией, нужно делить на несколько посылок');
  const options = tariffs.map(x => {
    const dt = x.deliveryTariff; const per = dt.pricePerUnit; const min = dt.minTariffPerMeasureQty || 1;
    const express = x.type === 'EXPRESS';
    const charge = Math.max(min, express && vol ? Math.max(weight_kg, vol) : weight_kg);
    const heavyOk = x.type !== 'HEAVY' || (weight_kg >= 5 && weight_kg <= 30 && items === 1);
    const delivery = Math.round(charge * per);
    return {
      tariff: x.title, type: x.type, days: `${x.minPeriod}-${x.maxPeriod}`, rubPerKg: per, chargeableKg: charge,
      delivery, total: delivery + extrasRub + (customs?.approxRub || 0), available: heavyOk,
      ...(heavyOk ? {} : { why: '«Тяжёлая посылка» — только 5–30 кг и один товар' }),
      lastMile: [...new Set((x.lastMileTariffs || []).filter(l => l.lastMileOperator?.status !== 'INACTIVE').map(l => `${l.lastMileOperator?.name || l.name} (${l.lastMileDeliveryMethod?.name || ''})`))],
    };
  }).sort((a, b) => (b.available - a.available) || a.total - b.total);
  return {
    success: true, currency: 'RUB', weightKg: weight_kg, volumeWeightKg: vol, itemPriceRub: priceRub, extras, customs, warnings, options,
    insurance: 'Бесплатная, но по оферте п. 7.1.3 компенсация не больше 7 990 ₽ за товар; за бой при плохой упаковке не отвечают (п. 8.2)',
    rates: rates ? { EUR: Math.round(rates.EUR * 100) / 100, CNY: Math.round(rates.CNY * 1000) / 1000 } : null,
  };
}

const tools = [
  { name: 'dp_status', description: 'Залогинен ли профиль DobroPost.', inputSchema: { type: 'object', properties: {} } },
  { name: 'dp_login', description: 'Открыть окно браузера для входа в личный кабинет DobroPost (логин и пароль вводит пользователь). Нужен один раз.', inputSchema: { type: 'object', properties: { timeout_min: { type: 'number' } } } },
  { name: 'dp_goods', description: 'Товары в кабинете DobroPost (по умолчанию «Ожидаются»). status_ids — коды статусов через запятую.',
    inputSchema: { type: 'object', properties: { status_ids: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'dp_create_item', description: 'Завести карточку входящей посылки («Товары» → «Ожидаются» → «Создать товар»): трек продавца, название по-русски (4+ слов, ≤60 символов), ссылка, цена за шт в ¥, количество, фото (URL/путь). Без проверки и без «посылки в один клик» по умолчанию. dry_run=true — только заполнить и сделать скриншот. Дубли по треку+ссылке не создаёт.',
    inputSchema: { type: 'object', properties: { track: { type: 'string' }, name: { type: 'string' }, url: { type: 'string' }, price_cny: { type: 'number' }, qty: { type: 'number' }, photo: { type: 'string' }, comment: { type: 'string' }, with_check: { type: 'boolean' }, one_click_parcel: { type: 'boolean' }, dry_run: { type: 'boolean' } }, required: ['track', 'name', 'url', 'photo'] } },
  { name: 'dp_calc', description: 'Калькулятор доставки DobroPost из Китая: все действующие тарифы для города (по умолчанию Москва) — цена по весу (на «Экспрессе» с объёмным весом 1 м³ = 167 кг), допуслуги (обрешётка 299 ₽, проверка товара), оценка таможни сверх 200 € на товар, ограничения (31 кг, «Тяжёлая» 5–30 кг), условия страховки. Цена товара — в ₽ или ¥ (по курсу ЦБ).',
    inputSchema: { type: 'object', properties: { weight_kg: { type: 'number', description: 'Вес с упаковкой' }, length_cm: { type: 'number' }, width_cm: { type: 'number' }, height_cm: { type: 'number' }, item_price_rub: { type: 'number' }, item_price_cny: { type: 'number' }, items: { type: 'number', description: 'Сколько товаров в посылке' }, city: { type: 'string', description: 'Часть названия города, по умолчанию «Москв»' }, crate: { type: 'boolean', description: 'Деревянная обрешётка' }, with_check: { type: 'boolean' } }, required: ['weight_kg'] } },
];
const handlers = { dp_status: status, dp_login: login, dp_goods: goods, dp_create_item: createItem, dp_calc: calc };

const server = new Server({ name: 'mcp-dobropost', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    const h = handlers[name]; if (!h) throw new Error(`Неизвестный инструмент ${name}`);
    return { content: [{ type: 'text', text: JSON.stringify(await h(args), null, 2) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: e.message }) }], isError: true };
  }
});

if (process.argv[2] === 'cli') {
  const res = await handlers[process.argv[3]](JSON.parse(process.argv[4] || '{}'));
  console.log(JSON.stringify(res, null, 2)); await ctx?.close(); process.exit(0);
} else {
  await server.connect(new StdioServerTransport());
}
