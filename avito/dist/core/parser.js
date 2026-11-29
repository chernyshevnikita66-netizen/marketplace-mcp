/**
 * HTML parser for Avito pages
 */
import { normalizeItemUrl } from '../utils/url-builder.js';
export class AvitoParser {
    /**
     * Parse search results from page
     */
    async parseSearchResults(page) {
        const results = await page.evaluate(() => {
            // @ts-ignore - runs in browser context
            const items = [];
            // Avito uses data-marker attribute for items
            // Selectors may need adjustment based on actual HTML structure
            const itemElements = document.querySelectorAll('[data-marker="item"]');
            itemElements.forEach((element) => {
                try {
                    // Title
                    const titleEl = element.querySelector('[itemprop="name"]');
                    const title = titleEl?.textContent?.trim() || '';
                    // Price
                    const priceEl = element.querySelector('[itemprop="price"]');
                    const priceAttr = priceEl?.getAttribute('content');
                    const price = priceAttr ? parseInt(priceAttr, 10) : 0;
                    // URL
                    const linkEl = element.querySelector('a[itemprop="url"]');
                    const url = linkEl?.getAttribute('href') || '';
                    // Image
                    const imageEl = element.querySelector('img[itemprop="image"]');
                    const imgAny = imageEl || element.querySelector('img');
                    const srcset = imgAny?.getAttribute('srcset') || '';
                    const bigFromSet = srcset.split(',').map(s => s.trim().split(' ')[0]).filter(Boolean).pop();
                    const imageUrl = bigFromSet || imgAny?.getAttribute('src') || imgAny?.getAttribute('data-src') || '';
                    // Location
                    const locationEl = element.querySelector('[data-geo-name]');
                    const location = locationEl?.textContent?.trim() || '';
                    // Description
                    const descEl = element.querySelector('[class*="description"]');
                    const description = descEl?.textContent?.trim() || '';
                    // Date
                    const dateEl = element.querySelector('[data-marker="item-date"]');
                    const publishedAt = dateEl?.textContent?.trim() || '';
                    // Extract ID from data attribute or URL
                    const itemId = element.getAttribute('data-item-id') ||
                        url.match(/\/(\d+)(?:[?#]|$)/)?.[1] ||
                        '';
                    if (title && url) {
                        items.push({
                            id: itemId,
                            title,
                            price,
                            currency: 'RUB',
                            location,
                            url,
                            imageUrl,
                            description,
                            publishedAt,
                        });
                    }
                }
                catch (error) {
                    console.error('Ошибка при парсинге объявления:', error);
                }
            });
            return items;
        });
        // Normalize URLs
        // Чистим ссылку от трекинговых ?context=… и берём город из пути URL
        return results.map((item) => {
            const url = normalizeItemUrl(item.url).split('?')[0];
            const city = url.split('/')[3] || '';
            return { ...item, url, location: item.location || city, city };
        });
    }
    /**
     * Parse item details from page
     */
    async parseItemDetails(page) {
        // Разметка Авито на 24.11.2026 (data-marker item-view/*). Ждём описание — оно грузится не сразу.
        await page.locator('[data-marker="item-view/item-description"], [data-marker="item-view/item-params"]').first().waitFor({ timeout: 15000 }).catch(() => { });
        const details = await page.evaluate(() => {
            const q = (m) => document.querySelector(`[data-marker="${m}"]`);
            const txt = (el) => (el?.innerText || '').trim();
            const title = txt(q('item-view/title-info'));
            const priceText = txt(q('item-view/item-price'));
            const price = parseInt(priceText.replace(/\D/g, ''), 10) || 0;
            const fullDescription = txt(q('item-view/item-description')) || txt(document.querySelector('[itemprop="description"]'));
            const params = {};
            const paramsBox = q('item-view/item-params');
            paramsBox?.querySelectorAll('li').forEach((li) => {
                const t = li.innerText.trim(); const i = t.indexOf(':');
                if (i > 0) params[t.slice(0, i).trim()] = t.slice(i + 1).trim();
            });
            const images = [];
            document.querySelectorAll('[data-marker="item-view/main-gallery"] img, [data-marker="image-frame/image-wrapper"] img').forEach((img) => {
                const src = img.getAttribute('src') || img.getAttribute('data-src');
                if (src && !images.includes(src)) images.push(src);
            });
            const sellerBox = txt(q('item-view/seller-info'));
            const rating = document.querySelector('[data-marker="sellerRate"] ~ * , [itemprop="ratingValue"]')?.getAttribute('content') || '';
            const address = txt(document.querySelector('[itemprop="address"]')) || txt(document.querySelector('[class*="item-address"]'));
            const views = parseInt(txt(q('item-view/total-views')).replace(/\D/g, ''), 10) || 0;
            const itemId = window.location.pathname.match(/_(\d+)(?:[?#/]|$)/)?.[1] || '';
            const city = window.location.pathname.split('/')[1] || '';
            return {
                id: itemId, title, price, currency: 'RUB', city, location: address,
                url: window.location.href.split('?')[0],
                imageUrl: images[0] || '',
                description: fullDescription.substring(0, 200), fullDescription,
                params: Object.keys(params).length ? params : (txt(paramsBox) || undefined),
                publishedAt: txt(q('item-view/item-date')).replace(/^·\s*/, ''),
                delivery: txt(q('item-view/item-view-contacts')).match(/Доставка[^₽]*₽/)?.[0] || '',
                images: images.slice(0, 10),
                seller: { name: txt(q('seller-info/name')) || 'Unknown', rating, info: sellerBox.replace(/\s+/g, ' ').slice(0, 200) },
                viewsCount: views,
            };
        });
        return details;
    }
    /**
     * Detect if captcha is present
     */
    async detectCaptcha(page) {
        const captchaSelectors = [
            'iframe[src*="captcha"]',
            'iframe[src*="hcaptcha"]',
            '[class*="captcha"]',
            '#captcha',
            '[data-marker="captcha"]',
            '[data-marker="shield"]',
        ];
        for (const selector of captchaSelectors) {
            const element = await page.$(selector);
            if (element) {
                return true;
            }
        }
        // Check page title
        const title = await page.title();
        if (title.toLowerCase().includes('captcha')) {
            return true;
        }
        // Avito firewall page: "Доступ ограничен: проблема с IP" + captcha
        const bodyText = (await page.evaluate(() => document.body?.innerText || '')) || '';
        if (bodyText.includes('Доступ ограничен') || bodyText.includes('проблема с IP')) {
            return true;
        }
        return false;
    }
    /**
     * Check if we got blocked or redirected
     */
    async isBlocked(page) {
        const url = page.url();
        const title = await page.title();
        // Check for common blocking indicators
        if (url.includes('/blocked') ||
            url.includes('/error') ||
            title.toLowerCase().includes('blocked') ||
            title.toLowerCase().includes('access denied')) {
            return true;
        }
        // Avito firewall: "Доступ ограничен: проблема с IP"
        const bodyText = (await page.evaluate(() => document.body?.innerText || '')) || '';
        if (bodyText.includes('Доступ ограничен') || bodyText.includes('проблема с IP')) {
            return true;
        }
        return false;
    }
    /**
     * Wait for search results to load
     */
    async waitForResults(page, timeout = 10000) {
        try {
            await page.waitForSelector('[data-marker="item"]', { timeout });
            return true;
        }
        catch {
            return false;
        }
    }
}
//# sourceMappingURL=parser.js.map