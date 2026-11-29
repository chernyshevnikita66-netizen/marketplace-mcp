/**
 * Core types for Avito scraper
 */
export interface SearchFilters {
    query: string;
    priceMin?: number;
    priceMax?: number;
    locationId?: number;
    categoryId?: number;
    page?: number;
    sort?: 'date' | 'price_asc' | 'price_desc' | 'default';
}
export interface SearchResult {
    id: string;
    title: string;
    price: number;
    currency?: string;
    location: string;
    url: string;
    imageUrl?: string;
    description?: string;
    publishedAt?: string;
}
export interface ItemDetails extends SearchResult {
    fullDescription: string;
    images: string[];
    seller: {
        name: string;
        rating?: number;
        registeredAt?: string;
        url?: string;
    };
    specifications?: Record<string, string>;
    viewsCount?: number;
    contactInfo?: {
        phone?: string;
        showPhone?: boolean;
    };
}
export type ProxyType = 'http' | 'https' | 'socks4' | 'socks5';
export interface ProxyConfig {
    type: ProxyType;
    host: string;
    port: number;
    username?: string;
    password?: string;
}
export interface ProxyStats {
    total: number;
    active: number;
    failed: number;
    successRate: Record<string, number>;
}
export type ProxyRotationStrategy = 'sequential' | 'random' | 'round-robin';
export interface ProxyOptions {
    enabled: boolean;
    listFile?: string;
    rotation?: ProxyRotationStrategy;
    rotateOnError?: boolean;
    rotateEveryN?: number;
    maxRetries?: number;
    healthCheck?: boolean;
}
export interface ScraperOptions {
    headless?: boolean;
    timeout?: number;
    retries?: number;
    delayMs?: [number, number];
    userAgent?: string;
    proxy?: ProxyOptions;
    captchaTimeoutMs?: number;
    captchaPollMs?: number;
    manualCaptchaFallback?: boolean;
}
export interface ICaptchaSolver {
    solve(page: any, captchaType: string): Promise<boolean>;
    isEnabled(): boolean;
}
export interface IOutputPlugin {
    write(data: any): Promise<void>;
    writeStream(data: AsyncIterator<any>): Promise<void>;
}
export declare class ScraperError extends Error {
    code: string;
    details?: any | undefined;
    constructor(message: string, code: string, details?: any | undefined);
}
export declare class CaptchaError extends ScraperError {
    constructor(message: string, details?: any);
}
export declare class ProxyError extends ScraperError {
    constructor(message: string, details?: any);
}
//# sourceMappingURL=types.d.ts.map