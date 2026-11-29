/**
 * Round-robin proxy rotation strategy
 * Distributes load evenly and tracks success rates
 */
import type { ProxyConfig } from '../../core/types.js';
import type { IProxyRotationStrategy } from './base.js';
export declare class RoundRobinRotation implements IProxyRotationStrategy {
    private proxyStats;
    private currentIndex;
    private maxConsecutiveFails;
    private failCooldownMs;
    constructor(proxies?: ProxyConfig[], maxConsecutiveFails?: number, failCooldownMs?: number);
    next(): ProxyConfig | null;
    markFailed(proxy: ProxyConfig): void;
    markSuccess(proxy: ProxyConfig): void;
    reset(): void;
    getAvailableCount(): number;
    addProxy(proxy: ProxyConfig): void;
    removeProxy(proxy: ProxyConfig): void;
    getStats(): Record<string, any>;
    private getAvailableProxies;
    private getProxyKey;
}
//# sourceMappingURL=round-robin.d.ts.map