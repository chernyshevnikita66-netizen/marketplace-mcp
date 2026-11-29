/**
 * Sequential proxy rotation strategy
 * Cycles through proxies one by one
 */
import type { ProxyConfig } from '../../core/types.js';
import type { IProxyRotationStrategy } from './base.js';
export declare class SequentialRotation implements IProxyRotationStrategy {
    private proxies;
    private currentIndex;
    private failedProxies;
    constructor(proxies?: ProxyConfig[]);
    next(): ProxyConfig | null;
    markFailed(proxy: ProxyConfig): void;
    markSuccess(proxy: ProxyConfig): void;
    reset(): void;
    getAvailableCount(): number;
    addProxy(proxy: ProxyConfig): void;
    removeProxy(proxy: ProxyConfig): void;
    private getProxyKey;
}
//# sourceMappingURL=sequential.d.ts.map