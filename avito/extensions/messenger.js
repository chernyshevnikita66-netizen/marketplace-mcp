/**
 * Переписка в Авито под аккаунтом пользователя (браузер MCP + куки ~/.avito-mcp-state.json).
 * Лежит вне dist/, чтобы пересборка tsc не затёрла. Селекторы сняты 24.11.2026.
 */
import fs from 'fs';
import { similarity } from './throttle.js';

const BASE = 'https://www.avito.ru';
const SENT_LOG = (process.env.HOME || '') + '/.avito-mcp-sent.json';
// Лимит только на НОВЫЕ чаты (первое сообщение продавцу). Ответы в существующих диалогах — без лимита.
const NEW_CHATS_PER_DAY = Number(process.env.AVITO_NEW_CHATS_PER_DAY || 25);
const GAP_MIN_S = 60, GAP_MAX_S = 180; // случайная пауза между новыми чатами

const SEL = {
  writeBtn: '[data-marker="messenger-button/button"]',
  input: '[data-marker="reply/input"]',
  send: '[data-marker="reply/send"]',
  pageLink: '[data-marker="mini-messenger/messenger-page-link"]',
  message: '[data-marker="message"]',
  channel: '[data-marker="channels/channelLink"]',
};

async function open(scraper, url) {
  if (!scraper.browser.isInitialized()) await scraper.initialize();
  let page = await scraper.browser.getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);
  try { if (await scraper.parser.detectCaptcha(page)) page = await scraper.resolveCaptcha(page, url); }
  catch (e) { if (e.message?.includes('Captcha')) throw e; }
  return page;
}

async function isLoggedIn(scraper) {
  const cookies = await scraper.browser.context.cookies(BASE);
  return cookies.some(c => c.name === 'auth') && cookies.some(c => c.name === 'sessid');
}

async function requireLogin(scraper) {
  if (!scraper.browser.isInitialized()) await scraper.initialize();
  if (!(await isLoggedIn(scraper))) throw new Error('Не залогинен в Авито: сначала вызови avito_login');
}

function loadLog() {
  let log = [];
  try { log = JSON.parse(fs.readFileSync(SENT_LOG, 'utf8')); } catch { }
  const day = new Date().toISOString().slice(0, 10);
  // старые записи без kind считаем новыми чатами
  const newToday = log.filter(r => r.at.startsWith(day) && (r.kind || 'new') === 'new').length;
  const lastNew = [...log].reverse().find(r => (r.kind || 'new') === 'new');
  const nextNewAt = lastNew?.nextNewAt ? new Date(lastNew.nextNewAt).getTime() : 0;
  return { log, newToday, nextNewAt };
}

function writeLog(log, rec) {
  log.push(rec);
  fs.writeFileSync(SENT_LOG, JSON.stringify(log.slice(-1000), null, 1));
}

/** Проверка лимитов для нового чата; бросает понятную ошибку. */
// Против спама: новый чат не должен повторять текст, уже разосланный за последние 24 ч
const DUP_THRESHOLD = Number(process.env.AVITO_DUP_THRESHOLD || 0.6);
export function checkNotDuplicate(text) {
  const day = Date.now() - 24 * 3600 * 1000;
  for (const r of loadLog().log) {
    if (r.kind !== 'new' || !r.text || new Date(r.at).getTime() < day) continue;
    const sim = similarity(text, r.text);
    if (sim >= DUP_THRESHOLD) throw new Error(`Текст на ${Math.round(sim * 100)}% совпадает с сообщением, отправленным ${r.at} (${r.url}). Перефразируй: другой порядок вопросов и формулировки.`);
  }
}
export function checkNewChatAllowed() {
  const { newToday, nextNewAt } = loadLog();
  if (newToday >= NEW_CHATS_PER_DAY) throw new Error(`Лимит новых чатов на сегодня исчерпан: ${newToday}/${NEW_CHATS_PER_DAY} (AVITO_NEW_CHATS_PER_DAY). Ответы в существующих чатах — без лимита.`);
  const wait = Math.ceil((nextNewAt - Date.now()) / 1000);
  if (wait > 0) { const e = new Error(`Пауза между новыми чатами: повтори через ${wait} с`); e.retryAfterSec = wait; throw e; }
}

/** Печатает текст в открытое поле и жмёт отправку; ждёт появления своего сообщения. */
async function typeAndSend(page, text) {
  const input = page.locator(SEL.input).first();
  await input.waitFor({ timeout: 20000 });
  const before = (await readMessages(page)).filter(m => m.from === 'me').length;
  await input.fill(text);
  await page.waitForTimeout(800);
  // клик иногда «висит» на проверке актуальности, хотя сообщение уже ушло — доверяем проверке по истории ниже
  const probe = text.trim().slice(0, 30);
  const sentAlready = async () => (await readMessages(page)).filter(m => m.from === 'me').length > before;
  await page.locator(SEL.send).first().click({ timeout: 10000 }).catch(async () => {
    await page.waitForTimeout(1500);
    if (!(await sentAlready())) await page.locator(SEL.send).first().evaluate(el => el.click()).catch(() => {});
  });
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    const mine = (await readMessages(page)).filter(m => m.from === 'me');
    if (mine.length > before && mine.some(m => m.text.includes(probe))) return true;
  }
  return false;
}

/** Прикрепляет картинку/файл через reply/imageInput и отправляет; ждёт новую картинку в своих сообщениях. */
async function attachAndSend(page, filePath) {
  if (!fs.existsSync(filePath)) throw new Error('Файл не найден: ' + filePath);
  // Скрытый input не триггерит React — выбираем файл через кнопку-скрепку и filechooser (проверено 26.11.2026)
  // Считаем только свои сообщения-картинки со статусом «Доставлено» (превью — background, не <img>)
  const countImgs = () => page.$$eval(SEL.message, els => els.filter(el => /\bright-/.test(String(el.className || '')) && el.querySelector('[data-marker="messageImage"]') && el.querySelector('[data-marker="icon/messenger-statusDelivered"], [data-marker^="icon/messenger-statusRead"]')).length);
  const before = await countImgs();
  // Загрузка (POST .../images) стартует ПОСЛЕ «отправить», а сообщение в ленте появляется сразу —
  // если закрыть страницу до ответа сервера, картинка теряется (26.11.2026). Ждём ответ и статус «Доставлено».
  const [fc] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    page.locator('[data-marker="reply/attachImage"]').first().click({ timeout: 15000 }).catch(() => page.locator('[data-marker="reply/attachImage"]').first().evaluate(el => el.click())),
  ]);
  await fc.setFiles(filePath);
  const send = page.locator('[data-marker="attachmentPreview/sendButton"]').first();
  await send.waitFor({ timeout: 20000 });
  await page.waitForTimeout(3000);
  const uploaded = page.waitForResponse(r => /\/images(\?|$)/.test(r.url()) && r.request().method() === 'POST', { timeout: 90000 });
  await send.click({ timeout: 15000 }).catch(() => send.evaluate(el => el.click()));
  const up = await uploaded.catch(() => null);
  if (!up || !up.ok()) return false;
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(500);
    if ((await countImgs()) > before) { await page.waitForTimeout(3000); return (await countImgs()) > before; }
  }
  return false;
}

async function readMessages(page) {
  return page.$$eval(SEL.message, els => els.map(el => {
    const cls = String(el.className || '');
    const text = (el.querySelector('[data-marker="messageText"]') || el.querySelector('[data-marker="platformMessage/text"]') || el).innerText.trim();
    const from = el.querySelector('[data-marker="platformMessage/text"]') ? 'system' : /\bright-/.test(cls) ? 'me' : /\bleft-/.test(cls) ? 'them' : 'unknown';
    return { from, text };
  }));
}

export async function login(scraper, timeoutMs = 10 * 60 * 1000) {
  if (!scraper.browser.isInitialized()) await scraper.initialize();
  if (await isLoggedIn(scraper)) return { success: true, already: true };
  const page = await scraper.browser.getPage();
  await scraper.browser.setWindowState(page, 'normal');
  await page.goto(BASE + '/profile', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    if (await isLoggedIn(scraper)) {
      await page.waitForTimeout(3000);
      await scraper.browser.saveState();
      await scraper.browser.setWindowState(page, 'minimized');
      return { success: true };
    }
  }
  return { success: false, error: 'Не дождался входа за 10 минут' };
}

/** Отправить сообщение продавцу по ссылке на объявление. */
export async function sendMessage(scraper, { url, text, file_path, dryRun = false }) {
  if (!url?.includes('avito.ru')) throw new Error('Нужна ссылка на объявление avito.ru');
  if (!text?.trim()) throw new Error('Пустой текст');
  await requireLogin(scraper);

  const page = await open(scraper, url.split('?')[0]);
  const btn = page.locator(SEL.writeBtn).first();
  if (!(await btn.count())) throw new Error('На объявлении нет кнопки «Написать» (продавец отключил сообщения или объявление снято)');
  // На страницах услуг кнопка бывает «вне вьюпорта» (липкая панель) — тогда кликаем через JS
  await btn.click({ timeout: 8000 }).catch(() => btn.evaluate(el => el.click()));
  const opened = await page.locator(SEL.input).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
  if (!opened) {
    // Фолбэк: у части продавцов «Написать» не открывает чат — пишем в блок «Спросите у продавца»
    const ice = page.locator('[data-marker="icebreakers/textarea"]').first();
    if (!(await ice.count())) { await page.screenshot({ path: '/tmp/avito-send-fail.png' }).catch(() => {}); throw new Error('Чат не открылся и нет поля «Спросите у продавца» — скрин /tmp/avito-send-fail.png'); }
    checkNewChatAllowed(); checkNotDuplicate(text);
    if (dryRun) return { success: true, dryRun: true, kind: 'new_chat', via: 'icebreakers' };
    await ice.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await ice.click({ timeout: 8000 }).catch(() => ice.evaluate(el => el.focus()));
    await ice.fill(text);
    // Стрелка отправки — div с иконкой сразу после label[data-marker="icebreakers"]; Enter здесь переносит строку
    const sendIcon = page.locator('[data-marker="icebreakers/extended-input"] label[data-marker="icebreakers"] + div').first();
    if (await sendIcon.count()) await sendIcon.click({ timeout: 8000 }).catch(() => sendIcon.evaluate(el => el.click()));
    else await page.keyboard.press('Enter');
    const ok = await page.locator(SEL.input).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
    await page.waitForTimeout(2500);
    const hist = ok ? await readMessages(page) : [];
    const delivered = hist.some(m => m.from === 'me' && m.text?.includes(text.slice(0, 30)));
    const chatHref2 = await page.locator(SEL.pageLink).first().getAttribute('href').catch(() => null);
    const chatUrl2 = chatHref2 ? new URL(chatHref2, BASE).href : null;
    const { log: log2, newToday: nt2 } = loadLog();
    if (delivered) {
      const gap = GAP_MIN_S + Math.floor(Math.random() * (GAP_MAX_S - GAP_MIN_S + 1));
      writeLog(log2, { at: new Date().toISOString(), kind: 'new', url, chatUrl: chatUrl2, text, via: 'icebreakers', nextNewAt: new Date(Date.now() + gap * 1000).toISOString() });
    } else { await page.screenshot({ path: '/tmp/avito-send-fail.png' }).catch(() => {}); }
    await scraper.browser.saveState();
    return { success: delivered, kind: 'new_chat', via: 'icebreakers', chatUrl: chatUrl2, newChatsToday: nt2 + (delivered ? 1 : 0), newChatsLimit: NEW_CHATS_PER_DAY,
      ...(delivered ? {} : { error: 'Через «Спросите у продавца» сообщение не подтвердилось — проверь вручную, скрин /tmp/avito-send-fail.png' }) };
  }
  await page.waitForTimeout(2000); // даём подгрузиться истории, чтобы понять — новый чат или нет
  const history = await readMessages(page);
  const isNew = !history.some(m => m.from === 'me' || m.from === 'them');
  if (isNew) { checkNewChatAllowed(); checkNotDuplicate(text); }
  if (dryRun) return { success: true, dryRun: true, kind: isNew ? 'new_chat' : 'reply' };

  const delivered = await typeAndSend(page, text);
  const fileSent = delivered && file_path ? await attachAndSend(page, file_path) : undefined;
  const chatHref = await page.locator(SEL.pageLink).first().getAttribute('href').catch(() => null);
  const chatUrl = chatHref ? new URL(chatHref, BASE).href : null;
  const { log, newToday } = loadLog();
  if (delivered) {
    const gap = GAP_MIN_S + Math.floor(Math.random() * (GAP_MAX_S - GAP_MIN_S + 1));
    writeLog(log, { at: new Date().toISOString(), kind: isNew ? 'new' : 'reply', url, chatUrl, text,
      ...(isNew ? { nextNewAt: new Date(Date.now() + gap * 1000).toISOString() } : {}) });
  }
  await scraper.browser.saveState();
  return { success: delivered, kind: isNew ? 'new_chat' : 'reply', chatUrl, ...(file_path ? { fileSent } : {}),
    newChatsToday: newToday + (delivered && isNew ? 1 : 0), newChatsLimit: NEW_CHATS_PER_DAY,
    ...(delivered ? {} : { error: 'Сообщение не появилось в истории чата — проверь вручную' }) };
}

/** Ответ в существующий чат по его ссылке — без лимита. */
export async function reply(scraper, { chat_url, text, file_path }) {
  if (!chat_url?.includes('/profile/messenger/channel/')) throw new Error('Нужна ссылка вида https://www.avito.ru/profile/messenger/channel/...');
  if (!text?.trim() && !file_path) throw new Error('Пустой текст');
  await requireLogin(scraper);
  const page = await open(scraper, chat_url);
  await page.locator(SEL.input).first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  const history = await readMessages(page);
  if (!history.some(m => m.from === 'me' || m.from === 'them')) throw new Error('В этом чате ещё нет переписки — первое сообщение отправляй через avito_send_message (с лимитом новых чатов)');
  const delivered = text?.trim() ? await typeAndSend(page, text) : true;
  const fileSent = delivered && file_path ? await attachAndSend(page, file_path) : undefined;
  if (delivered) { const { log } = loadLog(); writeLog(log, { at: new Date().toISOString(), kind: 'reply', chatUrl: chat_url, text, ...(file_path ? { file: file_path, fileSent } : {}) }); }
  await scraper.browser.saveState();
  return { success: delivered, kind: 'reply', chatUrl: chat_url, ...(file_path ? { fileSent } : {}), ...(delivered ? {} : { error: 'Сообщение не появилось в истории чата — проверь вручную' }) };
}

/** Список чатов. */
export async function listChats(scraper, { limit = 30 } = {}) {
  await requireLogin(scraper);
  const page = await open(scraper, BASE + '/profile/messenger');
  await page.locator(SEL.channel).first().waitFor({ timeout: 20000 }).catch(() => { });
  // Список виртуализирован/подгружается при скролле: крутим, пока растёт и не набрали limit
  for (let i = 0, prev = -1; i < 40; i++) {
    const n = await page.locator(SEL.channel).count();
    if (n >= limit || n === prev) break;
    prev = n;
    await page.locator(SEL.channel).last().scrollIntoViewIfNeeded().catch(() => { });
    await page.mouse.wheel(0, 3000).catch(() => { });
    await page.waitForTimeout(1200);
  }
  const chats = await page.$$eval(SEL.channel, as => as.map(a => {
    const q = (m) => a.querySelector(`[data-marker="channels/${m}"]`)?.innerText.trim() || '';
    return { chatUrl: new URL(a.getAttribute('href'), location.origin).href, user: q('user-title'), item: q('item-title'),
      price: q('item-price'), lastMessage: q('last-message'), raw: a.innerText.replace(/\s+/g, ' ').trim().slice(0, 200) };
  }));
  return { success: true, count: Math.min(chats.length, limit), chats: chats.slice(0, limit) };
}

/** Сообщения одного чата. */
export async function readChat(scraper, { chat_url }) {
  if (!chat_url?.includes('/profile/messenger/channel/')) throw new Error('Нужна ссылка вида https://www.avito.ru/profile/messenger/channel/...');
  await requireLogin(scraper);
  const page = await open(scraper, chat_url);
  await page.locator(SEL.message).first().waitFor({ timeout: 20000 }).catch(() => { });
  const header = await page.locator('[data-marker="desktop-messenger"]').first().innerText().catch(() => '');
  return { success: true, chatUrl: chat_url, messages: await readMessages(page), header: header.replace(/\s+/g, ' ').slice(0, 300) };
}


// ---------- Реестр чатов: что ждёт ответа, что закрыто ----------
const CHATS_DB = (process.env.HOME || '') + '/.avito-chats.json';
function loadDb() { try { return JSON.parse(fs.readFileSync(CHATS_DB, 'utf8')); } catch { return {}; } }
function saveDb(db) { fs.writeFileSync(CHATS_DB, JSON.stringify(db, null, 1)); }
const tsMs = (t) => (t > 1e15 ? Math.floor(t / 1e4) : t > 1e12 ? t : t * 1000); // Авито отдаёт 1/10 мкс

async function rpc(page, method, params) {
  const r = await page.evaluate(async ([method, params]) => {
    const res = await fetch('/web/1/socket/fallback', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }) });
    return { status: res.status, text: await res.text() };
  }, [method, params]);
  if (r.status !== 200) throw new Error(`Авито ${method}: HTTP ${r.status} ${r.text.slice(0, 160)}`);
  const j = JSON.parse(r.text);
  if (j.error) throw new Error(`Авито ${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
  return j.result;
}

/** Все чаты через внутренний JSON-RPC (страницами по 50). */
async function fetchAllChats(scraper, { max = 300 } = {}) {
  await requireLogin(scraper);
  const page = await open(scraper, BASE + '/profile/messenger');
  const out = new Map(); let offset;
  for (let i = 0; i < 12 && out.size < max; i++) {
    const res = await rpc(page, 'avito.getChats.v5', { limit: 50, filters: {}, ...(offset ? { offsetTimestamp: offset } : {}) });
    const before = out.size;
    for (const c of res.channels || []) out.set(c.channelId, c);
    if (!res.hasMore || out.size === before || !res.channels?.length) break;
    offset = res.channels[res.channels.length - 1].updated;
    await page.waitForTimeout(800 + Math.random() * 700);
  }
  const chans = [...out.values()];
  // Свой id — тот, что есть в users каждого чата
  const freq = {};
  for (const c of chans) for (const u of c.users || []) freq[u.id] = (freq[u.id] || 0) + 1;
  const myId = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0];
  return chans.map(c => {
    const lm = c.lastMessage || {};
    const text = lm.body?.text || (lm.type && lm.type !== 'text' ? `[${lm.type}]` : '');
    return {
      chatId: c.channelId, chatUrl: `${BASE}/profile/messenger/channel/${c.channelId}`,
      user: c.info?.name || '', item: c.context?.value?.title || '', price: c.context?.value?.price ?? null,
      itemUrl: c.context?.value?.urlPath ? BASE + c.context.value.urlPath : '',
      lastFrom: lm.fromUid ? (lm.fromUid === myId ? 'me' : 'them') : 'system',
      lastText: text.replace(/\s+/g, ' ').slice(0, 300), lastAt: new Date(tsMs(lm.created || c.updated)).toISOString(),
      unread: c.isRead === false, readOnly: !!c.readOnly,
    };
  });
}

/** Что требует внимания: ждут нас / молчат после нашего сообщения. Закрытые пропускаем. */
export async function pending(scraper, { silent_hours = 24, include_closed = false, days = 7, limit = 40 } = {}) {
  const chats = await fetchAllChats(scraper);
  const db = loadDb(); const now = Date.now();
  const needReply = [], silent = [], reopened = [];
  for (const c of chats) {
    if (c.chatId.startsWith('a2u-')) continue; // поддержка Авито
    const rec = db[c.chatId] || (db[c.chatId] = { status: 'open', firstSeen: new Date().toISOString() });
    Object.assign(rec, { user: c.user, item: c.item, price: c.price, lastFrom: c.lastFrom, lastAt: c.lastAt, lastText: c.lastText.slice(0, 160) });
    // Закрытый чат оживает, если продавец написал после закрытия
    if (rec.status === 'closed' && c.lastFrom === 'them' && rec.closedAt && c.lastAt > rec.closedAt) { rec.status = 'open'; rec.reopenedAt = new Date().toISOString(); reopened.push(c.chatId); }
    if (rec.status === 'closed' && !include_closed) continue;
    if (now - new Date(c.lastAt).getTime() > days * 864e5) continue;
    const row = { chatUrl: c.chatUrl, user: c.user.slice(0, 40), item: c.item.slice(0, 50), price: c.price, last: c.lastText.slice(0, 140), at: c.lastAt.slice(0, 16), ...(c.unread ? { unread: true } : {}), ...(rec.note ? { note: rec.note } : {}) };
    if (c.lastFrom === 'them') needReply.push(row);
    else if (c.lastFrom === 'me' && now - new Date(c.lastAt).getTime() > silent_hours * 3600e3) silent.push(row);
  }
  saveDb(db);
  const total = chats.length, closed = Object.values(db).filter(r => r.status === 'closed').length;
  const byAt = (a, b) => (a.at < b.at ? 1 : -1);
  needReply.sort(byAt); silent.sort(byAt);
  return { success: true, totalChats: total, closedChats: closed, windowDays: days, reopened, needReplyCount: needReply.length, silentCount: silent.length, needReply: needReply.slice(0, limit), silent: silent.slice(0, limit) };
}

/** Закрыть чат: (опц.) вежливая фраза продавцу + статус closed. */
export async function closeChat(scraper, { chat_url, text, note }) {
  if (!chat_url?.includes('/profile/messenger/channel/')) throw new Error('Нужна ссылка вида https://www.avito.ru/profile/messenger/channel/...');
  let sent;
  if (text?.trim()) sent = await reply(scraper, { chat_url, text });
  if (sent && !sent.success) return { success: false, error: 'Фраза не отправилась, чат не закрыт', sent };
  const id = chat_url.split('/').pop().split('?')[0];
  const db = loadDb();
  db[id] = { ...(db[id] || {}), status: 'closed', closedAt: new Date().toISOString(), ...(note ? { note } : {}) };
  saveDb(db);
  return { success: true, chatId: id, status: 'closed', ...(sent ? { sent: true } : {}) };
}

/** Пометка/открытие чата без отправки. */
export async function markChat(_s, { chat_url, chat_urls, status = 'open', note, older_than_days }) {
  const db = loadDb();
  if (older_than_days) {
    const cut = Date.now() - older_than_days * 864e5; let n = 0;
    for (const [id, r] of Object.entries(db)) if (r.status !== 'closed' && r.lastAt && new Date(r.lastAt).getTime() < cut) { r.status = 'closed'; r.closedAt = new Date().toISOString(); r.note = r.note || note || `авто: тишина > ${older_than_days} дн`; n++; }
    saveDb(db); return { success: true, closedCount: n };
  }
  if (chat_urls?.length) { for (const u of chat_urls) { const id = u.split('/').pop().split('?')[0]; db[id] = { ...(db[id] || {}), status, ...(note !== undefined ? { note } : {}), ...(status === 'closed' ? { closedAt: new Date().toISOString() } : {}) }; } saveDb(db); return { success: true, count: chat_urls.length, status }; }
  const id = chat_url.split('/').pop().split('?')[0];
  db[id] = { ...(db[id] || {}), status, ...(note !== undefined ? { note } : {}), ...(status === 'closed' ? { closedAt: new Date().toISOString() } : {}) };
  saveDb(db);
  return { success: true, chatId: id, ...db[id] };
}

export const messengerTools = [
  { name: 'avito_pending', description: 'Все чаты разом (через API Авито, не только 10 верхних): needReply — последнее сообщение от продавца, silent — мы писали последними и тишина дольше silent_hours. Закрытые (avito_close) пропускаются; если закрытому продавец написал снова — чат сам открывается (reopened).',
    inputSchema: { type: 'object', properties: { silent_hours: { type: 'number', description: 'Через сколько часов тишины чат попадает в silent (по умолчанию 24)' }, days: { type: 'number', description: 'Окно: только чаты с активностью за N дней (по умолчанию 7)' }, limit: { type: 'number', description: 'Макс. строк в каждом списке (по умолчанию 40)' }, include_closed: { type: 'boolean' } } } },
  { name: 'avito_close', description: 'Закрыть чат: необязательная короткая фраза продавцу (например «Спасибо, пока неактуально») + статус closed, чат больше не показывается в avito_pending. Текст фразы — только после подтверждения пользователя.',
    inputSchema: { type: 'object', properties: { chat_url: { type: 'string' }, text: { type: 'string', description: 'Необязательно: что написать перед закрытием' }, note: { type: 'string', description: 'Пометка для себя: почему закрыт' } }, required: ['chat_url'] } },
  { name: 'avito_mark', description: 'Сменить статус без отправки сообщений (open/closed) и/или пометку: один чат (chat_url), пачка (chat_urls) или массово закрыть всё, где тишина дольше older_than_days. Закрытый чат сам откроется, если продавец напишет.',
    inputSchema: { type: 'object', properties: { chat_url: { type: 'string' }, chat_urls: { type: 'array', items: { type: 'string' } }, status: { type: 'string', enum: ['open', 'closed'] }, note: { type: 'string' }, older_than_days: { type: 'number' } } } },
  { name: 'avito_login', description: 'Открыть окно браузера для входа в аккаунт Авито (пользователь вводит телефон и SMS сам). Нужен один раз; куки сохраняются.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'avito_send_message', description: 'Отправить сообщение продавцу по ссылке на объявление от аккаунта пользователя. ВЫЗЫВАТЬ ТОЛЬКО после того, как пользователь явно подтвердил точный текст и объявление. Если переписки ещё не было — это новый чат: лимит новых чатов в день и случайная пауза 1–3 мин между ними (ошибка вернёт retryAfterSec). Если диалог уже есть — без лимита.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Ссылка на объявление' }, text: { type: 'string', description: 'Точный текст сообщения' }, file_path: { type: 'string', description: 'Необязательно: абсолютный путь к картинке (PNG/JPG), отправится следом за текстом' } }, required: ['url', 'text'] } },
  { name: 'avito_reply', description: 'Ответить в существующий чат по ссылке на чат (без лимита). ВЫЗЫВАТЬ ТОЛЬКО после того, как пользователь подтвердил текст.',
    inputSchema: { type: 'object', properties: { chat_url: { type: 'string', description: 'Ссылка на чат из avito_list_chats' }, text: { type: 'string', description: 'Точный текст сообщения (можно пустой, если только файл)' }, file_path: { type: 'string', description: 'Необязательно: абсолютный путь к картинке (PNG/JPG), отправится следом за текстом' } }, required: ['chat_url'] } },
  { name: 'avito_list_chats', description: 'Список чатов в Авито-мессенджере: собеседник, объявление, цена, последнее сообщение, ссылка на чат.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Сколько чатов вернуть (по умолчанию 30)' } } } },
  { name: 'avito_read_chat', description: 'Прочитать сообщения одного чата (from: me/them/system).',
    inputSchema: { type: 'object', properties: { chat_url: { type: 'string', description: 'Ссылка на чат из avito_list_chats' } }, required: ['chat_url'] } },
];

export async function handleMessengerTool(name, args, scraper) {
  switch (name) {
    case 'avito_login': return login(scraper);
    case 'avito_send_message': return sendMessage(scraper, args);
    case 'avito_reply': return reply(scraper, args);
    case 'avito_list_chats': return listChats(scraper, args);
    case 'avito_read_chat': return readChat(scraper, args);
    case 'avito_pending': return pending(scraper, args);
    case 'avito_close': return closeChat(scraper, args);
    case 'avito_mark': return markChat(scraper, args);
    default: return undefined;
  }
}
