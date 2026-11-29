/**
 * HTML parser for Avito pages
 */
import type { Page } from 'playwright';
import type { SearchResult, ItemDetails } from './types.js';
export declare class AvitoParser {
    /**
     * Parse search results from page
     */
    parseSearchResults(page: Page): Promise<SearchResult[]>;
    /**
     * Parse item details from page
     */
    parseItemDetails(page: Page): Promise<ItemDetails>;
    /**
     * Detect if captcha is present
     */
    detectCaptcha(page: Page): Promise<boolean>;
    /**
     * Check if we got blocked or redirected
     */
    isBlocked(page: Page): Promise<boolean>;
    /**
     * Wait for search results to load
     */
    waitForResults(page: Page, timeout?: number): Promise<boolean>;
}
//# sourceMappingURL=parser.d.ts.map