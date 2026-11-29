// Визуальный поиск: выдача Москва+МО с фото (скроллим, чтобы подгрузились картинки) → JSON.
import { execSync } from 'child_process';
import fs from 'fs';
import { BrowserManager } from '../dist/core/browser.js';
const [out, ...queries] = process.argv.slice(2);
execSync(new URL('../avito-tunnel.sh', import.meta.url).pathname);
const bm = new BrowserManager({ headless: false, timeout: 30000 });
await bm.initialize();
const page = await bm.getPage();
const all = {};
for (const q of queries) {
  await page.goto('https://www.avito.ru/moskva_i_mo/' + (process.env.CAT || 'mebel_i_interer') + '?q=' + encodeURIComponent(q), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(500); }
  const items = await page.$$eval('[data-marker="item"]', els => els.map(el => {
    const a = el.querySelector('[data-marker="item-title"]');
    const img = el.querySelector('img');
    const set = img?.getAttribute('srcset') || '';
    const big = set.split(',').map(s => s.trim().split(' ')[0]).filter(Boolean).pop();
    return { title: a?.getAttribute('title') || a?.innerText || '', url: a ? new URL(a.getAttribute('href'), location.origin).href.split('?')[0] : '',
      price: el.querySelector('[itemprop="price"]')?.getAttribute('content') || '', img: big || img?.getAttribute('src') || '' };
  }));
  for (const it of items) if (it.url && !all[it.url]) all[it.url] = { ...it, q };
  console.error(q, items.length);
}
fs.writeFileSync(out, JSON.stringify(Object.values(all), null, 1));
await bm.close();
process.exit(0);
