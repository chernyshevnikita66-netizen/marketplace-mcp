/**
 * Main Avito scraper
 */
import type { SearchFilters, SearchResult, ItemDetails, ScraperOptions } from './types.js';
export declare class AvitoScraper {
    private browser;
    private parser;
    private options;
    private proxyManager;
    constructor(options?: ScraperOptions);
    /**
     * Initialize scraper
     */
    initialize(): Promise<void>;
    /**
     * Search for items
     */
    search(filters: SearchFilters): Promise<SearchResult[]>;
    /**
     * Resolve a captcha that was detected on the page.
     *
     * - headed mode: show the popup in the window and wait for the user to solve it.
     * - headless mode + manualCaptchaFallback: restart the browser in headed mode
     *   (so the user can actually see it), navigate back to the URL, then show the
     *   popup and wait.
     *
     * @returns the page on which the captcha is considered solved.
     * @throws CaptchaError if the captcha is not solved in time or fallback is off.
     */
    private resolveCaptcha;
    /**
     * Show the captcha popup in the window and poll until the user solves it,
     * or until the timeout expires.
     */
    private waitForCaptchaResolution;
    /**
     * Show a popup in the browser window asking the user to solve the captcha.
     * The banner is small, pinned to a corner and does NOT block the page —
     * pointer-events pass through so the user can see and interact with the
     * captcha behind it.
     */
    private showCaptchaPopup;
    /**
     * Update the popup timer text.
     */
    private updateCaptchaPopup;
    /**
     * Remove the captcha popup from the page.
     */
    private hideCaptchaPopup;
    /**
     * TEMPORARY diagnostic tool: navigate to the page in the shared browser and
     * return raw DOM structure diagnostics (marker inventory, first item HTML,
     * body text) so we can reverse-engineer current Avito selectors.
     */
    debugDom(url: string): Promise<any>;
    /**
     * Get item details
     */
    getItemDetails(url: string): Promise<ItemDetails>;
    /**
     * Search all pages (generator)
     */
    searchAllPages(filters: SearchFilters): AsyncGenerator<SearchResult, void, undefined>;
    /**
     * Close browser
     */
    close(): Promise<void>;
    /**
     * Check if scraper is initialized
     */
    isInitialized(): boolean;
    /**
     * Set headless mode (used to reset after a captcha fallback restart).
     */
    setHeadless(headless: boolean): void;
}
//# sourceMappingURL=scraper.d.ts.map