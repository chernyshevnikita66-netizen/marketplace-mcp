/**
 * URL builder for Avito search
 */
const AVITO_BASE_URL = 'https://www.avito.ru';
export function buildSearchUrl(filters) {
    const { query, priceMin, priceMax, locationId, page, sort, region } = filters;
    // Base search URL
    // Регион: из запроса → AVITO_REGION → Москва+МО (дефолт)
    let url = `${AVITO_BASE_URL}/${region || process.env.AVITO_REGION || 'moskva_i_mo'}`;
    // Add query parameter
    const params = new URLSearchParams();
    if (query) {
        params.set('q', query);
    }
    // Price filters
    if (priceMin !== undefined) {
        params.set('pmin', priceMin.toString());
    }
    if (priceMax !== undefined) {
        params.set('pmax', priceMax.toString());
    }
    // Location (if specified)
    // Note: locationId might need different handling based on Avito's URL structure
    // Pagination
    if (page && page > 1) {
        params.set('p', page.toString());
    }
    // Sorting
    if (sort && sort !== 'default') {
        // Avito sorting parameters (need to verify actual values)
        const sortMap = {
            date: '104', // newest first
            price_asc: '1',
            price_desc: '2',
        };
        if (sortMap[sort]) {
            params.set('s', sortMap[sort]);
        }
    }
    const queryString = params.toString();
    return queryString ? `${url}?${queryString}` : url;
}
export function normalizeItemUrl(url) {
    // Ensure URL is absolute
    if (url.startsWith('/')) {
        return `${AVITO_BASE_URL}${url}`;
    }
    if (!url.startsWith('http')) {
        return `${AVITO_BASE_URL}/${url}`;
    }
    return url;
}
export function extractItemId(url) {
    // Extract item ID from URL
    // Example: https://www.avito.ru/item/12345678
    const match = url.match(/\/(\d+)(?:[?#]|$)/);
    return match ? match[1] : null;
}
//# sourceMappingURL=url-builder.js.map
// Авито иногда подмешивает в выдачу объявления из других регионов.
// Для региона «Москва и МО» отсеиваем всё, что явно не Москва/область.
const FOREIGN_CITIES = new Set(['sankt-peterburg', 'krasnodar', 'voronezh', 'kazan', 'ekaterinburg', 'novosibirsk',
    'nizhniy_novgorod', 'rostov-na-donu', 'samara', 'ufa', 'perm', 'chelyabinsk', 'omsk', 'volgograd', 'krasnoyarsk',
    'saratov', 'tyumen', 'tolyatti', 'izhevsk', 'barnaul', 'ulyanovsk', 'irkutsk', 'habarovsk', 'yaroslavl', 'vladivostok',
    'mahachkala', 'tomsk', 'orenburg', 'kemerovo', 'novokuznetsk', 'ryazan', 'astrahan', 'penza', 'lipetsk', 'tula',
    'kirov', 'cheboksary', 'kaliningrad', 'bryansk', 'kursk', 'ivanovo', 'magnitogorsk', 'tver', 'stavropol', 'belgorod',
    'sochi', 'kislovodsk', 'pyatigorsk', 'orel', 'vladimir', 'kaluga', 'smolensk', 'donetsk', 'simferopol', 'sevastopol']);
export function isInRegion(city, region) {
    if (!city || !region || region === 'rossiya') return true;
    if (region === 'moskva_i_mo' || region === 'moskovskaya_oblast') {
        if (city.startsWith('moskva') || city.startsWith('moskovskaya_oblast')) return true;
        if (/_oblast|_kray|_respublika|_ao$/.test(city)) return false;
        return !FOREIGN_CITIES.has(city);
    }
    if (region === 'moskva') return city.startsWith('moskva');
    return city === region || city.startsWith(region + '_');
}
