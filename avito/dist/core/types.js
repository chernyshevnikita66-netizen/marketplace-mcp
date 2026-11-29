/**
 * Core types for Avito scraper
 */
// ==================== Errors ====================
export class ScraperError extends Error {
    code;
    details;
    constructor(message, code, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = 'ScraperError';
    }
}
export class CaptchaError extends ScraperError {
    constructor(message, details) {
        super(message, 'CAPTCHA_DETECTED', details);
        this.name = 'CaptchaError';
    }
}
export class ProxyError extends ScraperError {
    constructor(message, details) {
        super(message, 'PROXY_ERROR', details);
        this.name = 'ProxyError';
    }
}
//# sourceMappingURL=types.js.map