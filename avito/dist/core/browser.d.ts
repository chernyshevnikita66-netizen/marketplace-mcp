/**
 * Browser manager with Playwright
 */
import { type Page } from 'playwright';
import type { ProxyConfig, ScraperOptions } from './types.js';
export declare class BrowserManager {
    private browser;
    private context;
    private page;
    private options;
    private proxyServer;
    constructor(options?: ScraperOptions);
    initialize(proxy?: ProxyConfig): Promise<void>;
    /**
     * Get a reusable page. Instead of opening a new browser window/tab on every
     * call (which looks suspicious to Avito and triggers captcha), reuse the same
     * page across requests. The page is created once and navigated repeatedly.
     */
    getPage(): Promise<Page>;
    /**
     * Fully shut down the current browser (if any) and start a fresh one.
     */
    private restartBrowser;
    close(): Promise<void>;
    isInitialized(): boolean;
}
//# sourceMappingURL=browser.d.ts.map