/**
 * Random proxy rotation strategy
 * Selects a random proxy from available pool
 */
import type { ProxyConfig } from '../../core/types.js';
import type { IProxyRotationStrategy } from './base.js';
export declare class RandomRotation implements IProxyRotationStrategy {
    private proxies;
    private failedProxies;
    constructor(proxies?: ProxyConfig[]);
    next(): ProxyConfig | null;
    markFailed(proxy: ProxyConfig): void;
    markSuccess(proxy: ProxyConfig): void;
    reset(): void;
    getAvailableCount(): number;
    addProxy(proxy: ProxyConfig): void;
    removeProxy(proxy: ProxyConfig): void;
    private getAvailableProxies;
    private getProxyKey;
}
//# sourceMappingURL=random.d.ts.map