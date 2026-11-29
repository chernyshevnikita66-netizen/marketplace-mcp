/**
 * Proxy manager for loading and rotating proxies
 */
import type { ProxyConfig, ProxyRotationStrategy, ProxyStats } from './types.js';
export declare class ProxyManager {
    private strategy;
    private currentProxy;
    private rotationStrategy;
    private rotateEveryN;
    private requestCount;
    constructor(proxies?: ProxyConfig[], rotationStrategy?: ProxyRotationStrategy, rotateEveryN?: number);
    /**
     * Load proxies from file
     * Format: type://[username:password@]host:port
     * Example: socks5://user:pass@127.0.0.1:1080
     */
    loadFromFile(filePath: string): Promise<number>;
    /**
     * Parse proxy string
     * Supports: http://, https://, socks4://, socks5://
     * With or without auth: user:pass@host:port
     */
    private parseProxyString;
    /**
     * Get current or next proxy
     */
    getProxy(forceRotate?: boolean): ProxyConfig | null;
    /**
     * Mark current proxy as failed and rotate
     */
    markFailed(): void;
    /**
     * Mark current proxy as successful
     */
    markSuccess(): void;
    /**
     * Get statistics
     */
    getStats(): ProxyStats;
    /**
     * Reset rotation state
     */
    reset(): void;
    /**
     * Change rotation strategy
     */
    setRotationStrategy(strategy: ProxyRotationStrategy, proxies?: ProxyConfig[]): void;
    /**
     * Get all proxies from current strategy
     */
    private getAllProxies;
    /**
     * Create rotation strategy instance
     */
    private createStrategy;
    /**
     * Format proxy config to string
     */
    private formatProxyString;
}
//# sourceMappingURL=proxy-manager.d.ts.map