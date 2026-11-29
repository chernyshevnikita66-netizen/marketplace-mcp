/**
 * Визуальный поиск и пакетное чтение карточек.
 * avito_visual_search — несколько запросов → выдача с фото (скролл для ленивых картинок) →
 *   пронумерованные контактные листы (PIL, extensions/sheet.py) прямо в ответе MCP как картинки.
 * avito_get_details_many — краткие карточки по списку ссылок.
 * Лежит вне dist/, чтобы пересборка tsc не затёрла.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { isInRegion } from '../dist/utils/url-builder.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = path.join(os.homedir(), '.avito-mcp-visual');
const PY = process.env.AVITO_PYTHON || '/opt/homebrew/bin/python3';

async function getPage(scraper) {
  if (!scraper.browser.isInitialized()) await scraper.initialize();
  return scraper.browser.getPage();
}

async function collect(scraper, page, url, scrolls) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  try { if (await scraper.parser.detectCaptcha(page)) page = await scraper.resolveCaptcha(page, url); }
  catch (e) { if (e.message?.includes('Captcha')) throw e; }
  for (let i = 0; i < scrolls; i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(450); }
  return page.$$eval('[data-marker="item"]', els => els.map(el => {
    const a = el.querySelector('[data-marker="item-title"]');
    const img = el.querySelector('img');
    const set = img?.getAttribute('srcset') || '';
    const big = set.split(',').map(s => s.trim().split(' ')[0]).filter(Boolean).pop();
    const href = a ? new URL(a.getAttribute('href'), location.origin).href.split('?')[0] : '';
    return { title: a?.getAttribute('title') || a?.innerText || '', url: href, city: href.split('/')[3] || '',
      price: Number(el.querySelector('[itemprop="price"]')?.getAttribute('content') || 0), img: big || img?.getAttribute('src') || '' };
  }));
}

export async function visualSearch(scraper, args) {
  const queries = Array.isArray(args.queries) ? args.queries : [args.queries].filter(Boolean);
  if (!queries.length) throw new Error('Нужен хотя бы один запрос в queries');
  const region = args.region || process.env.AVITO_REGION || 'moskva_i_mo';
  const category = args.category ? '/' + args.category : '';
  const scrolls = args.scrolls ?? 12;
  const exclude = (args.exclude_words || []).map(w => w.toLowerCase());
  const maxSheets = args.max_sheets ?? 4;
  const page = await getPage(scraper);
  const all = new Map();
  const perQuery = {};
  for (const q of queries) {
    const params = new URLSearchParams({ q });
    if (args.price_min) params.set('pmin', String(args.price_min));
    if (args.price_max) params.set('pmax', String(args.price_max));
    const items = await collect(scraper, page, `https://www.avito.ru/${region}${category}?${params}`, scrolls);
    perQuery[q] = items.length;
    for (const it of items) {
      if (!it.url || all.has(it.url)) continue;
      if (!isInRegion(it.city, region)) continue;
      const t = it.title.toLowerCase();
      if (exclude.some(w => t.includes(w))) continue;
      all.set(it.url, { ...it, q });
    }
  }
  const dir = path.join(OUT_ROOT, new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify([...all.values()]));
  const res = JSON.parse(execFileSync(PY, [path.join(HERE, 'sheet.py'), dir], { encoding: 'utf8', timeout: 180000 }).trim().split('\n').pop());
  const indexed = JSON.parse(fs.readFileSync(path.join(dir, 'indexed.json'), 'utf8'));
  const lines = indexed.map(i => `${i.n} | ${i.price} ₽ | ${i.city} | ${i.title.slice(0, 80)} | ${i.url}`);
  const content = [{ type: 'text', text:
    `Регион: ${region}. Запросы: ${JSON.stringify(perQuery)}. Уникальных с фото: ${res.count}. Листов: ${res.sheets.length} (показано ${Math.min(maxSheets, res.sheets.length)}). Папка: ${dir}\n` +
    `Номер на фото = первый столбец списка.\n` + lines.join('\n') }];
  for (const s of res.sheets.slice(0, maxSheets)) content.push({ type: 'image', data: fs.readFileSync(s).toString('base64'), mimeType: 'image/jpeg' });
  if (res.sheets.length > maxSheets) content.push({ type: 'text', text: `Остальные листы на диске: ${res.sheets.slice(maxSheets).join(', ')}` });
  return { content };
}

export async function getDetailsMany(scraper, args) {
  const urls = args.urls || [];
  const out = [];
  for (const u of urls) {
    try {
      const d = await scraper.getItemDetails(u);
      out.push({ url: d.url || u, title: d.title, price: d.price, city: d.city, date: d.publishedAt, params: d.params,
        description: (d.fullDescription || '').slice(0, args.desc_chars ?? 800), seller: d.seller?.name, rating: d.seller?.rating,
        delivery: d.delivery, views: d.viewsCount });
    } catch (e) { out.push({ url: u, error: e.message }); }
  }
  return { success: true, count: out.length, items: out };
}

export const visualTools = [
  { name: 'avito_visual_search', description: 'Визуальный поиск: несколько запросов → объявления с фото → пронумерованные контактные листы (картинки) + список «номер | цена | город | название | ссылка». Для подбора по внешнему виду. По умолчанию Москва+МО, чужие регионы отсеиваются.',
    inputSchema: { type: 'object', properties: {
      queries: { type: 'array', items: { type: 'string' }, description: 'Поисковые запросы (несколько формулировок)' },
      region: { type: 'string', description: 'Слаг региона: moskva_i_mo (по умолчанию), moskva, rossiya…' },
      category: { type: 'string', description: 'Слаг категории, напр. remont_i_stroitelstvo, mebel_i_interer (опц.)' },
      price_min: { type: 'number' }, price_max: { type: 'number' },
      exclude_words: { type: 'array', items: { type: 'string' }, description: 'Отбросить объявления с этими словами в названии' },
      scrolls: { type: 'number', description: 'Сколько раз прокрутить выдачу (по умолчанию 12 ≈ 50 объявлений)' },
      max_sheets: { type: 'number', description: 'Сколько листов вернуть картинками (по 30 фото, по умолчанию 4)' },
    }, required: ['queries'] } },
  { name: 'avito_get_details_many', description: 'Карточки нескольких объявлений сразу: цена, параметры, описание (обрезано), продавец, доставка.',
    inputSchema: { type: 'object', properties: {
      urls: { type: 'array', items: { type: 'string' } },
      desc_chars: { type: 'number', description: 'Сколько символов описания вернуть (по умолчанию 800)' },
    }, required: ['urls'] } },
];

export async function handleVisualTool(name, args, scraper) {
  switch (name) {
    case 'avito_visual_search': return visualSearch(scraper, args);
    case 'avito_get_details_many': return getDetailsMany(scraper, args);
    default: return undefined;
  }
}
