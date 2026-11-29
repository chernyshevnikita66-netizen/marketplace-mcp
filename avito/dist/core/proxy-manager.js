/**
 * Proxy manager for loading and rotating proxies
 */
import { readFile } from 'fs/promises';
import { SequentialRotation } from '../plugins/proxy/sequential.js';
import { RandomRotation } from '../plugins/proxy/random.js';
import { RoundRobinRotation } from '../plugins/proxy/round-robin.js';
export class ProxyManager {
    strategy;
    currentProxy = null;
    rotationStrategy;
    rotateEveryN;
    requestCount = 0;
    constructor(proxies = [], rotationStrategy = 'sequential', rotateEveryN = 0) {
        this.rotationStrategy = rotationStrategy;
        this.rotateEveryN = rotateEveryN;
        this.strategy = this.createStrategy(rotationStrategy, proxies);
    }
    /**
     * Load proxies from file
     * Format: type://[username:password@]host:port
     * Example: socks5://user:pass@127.0.0.1:1080
     */
    async loadFromFile(filePath) {
        try {
            const content = await readFile(filePath, 'utf-8');
            const lines = content.split('\n');
            let loadedCount = 0;
            for (const line of lines) {
                const trimmed = line.trim();
                // Skip empty lines and comments
                if (!trimmed || trimmed.startsWith('#')) {
                    continue;
                }
                const proxy = this.parseProxyString(trimmed);
                if (proxy) {
                    this.strategy.addProxy(proxy);
                    loadedCount++;
                }
                else {
                    console.error(`Не удалось распарсить прокси: ${trimmed}`);
                }
            }
            console.error(`Загружено ${loadedCount} прокси из ${filePath}`);
            return loadedCount;
        }
        catch (error) {
            console.error(`Не удалось загрузить прокси из ${filePath}:`, error);
            return 0;
        }
    }
    /**
     * Parse proxy string
     * Supports: http://, https://, socks4://, socks5://
     * With or without auth: user:pass@host:port
     */
    parseProxyString(proxyString) {
        try {
            // Match pattern: protocol://[username:password@]host:port
            const regex = /^(https?|socks[45]):\/\/(?:([^:]+):([^@]+)@)?([^:]+):(\d+)$/;
            const match = proxyString.match(regex);
            if (!match) {
                return null;
            }
            const [, type, username, password, host, port] = match;
            return {
                type: type,
                host,
                port: parseInt(port, 10),
                username: username || undefined,
                password: password || undefined,
            };
        }
        catch (error) {
            return null;
        }
    }
    /**
     * Get current or next proxy
     */
    getProxy(forceRotate = false) {
        // Check if rotation needed
        const shouldRotate = forceRotate ||
            !this.currentProxy ||
            (this.rotateEveryN > 0 && this.requestCount >= this.rotateEveryN);
        if (shouldRotate) {
            this.currentProxy = this.strategy.next();
            this.requestCount = 0;
            if (this.currentProxy) {
                const proxyStr = this.formatProxyString(this.currentProxy);
                console.error(`Используем прокси: ${proxyStr}`);
            }
        }
        this.requestCount++;
        return this.currentProxy;
    }
    /**
     * Mark current proxy as failed and rotate
     */
    markFailed() {
        if (this.currentProxy) {
            this.strategy.markFailed(this.currentProxy);
            // Force rotation on next getProxy call
            this.currentProxy = null;
            this.requestCount = 0;
        }
    }
    /**
     * Mark current proxy as successful
     */
    markSuccess() {
        if (this.currentProxy) {
            this.strategy.markSuccess(this.currentProxy);
        }
    }
    /**
     * Get statistics
     */
    getStats() {
        const availableCount = this.strategy.getAvailableCount();
        // Get detailed stats if available (round-robin)
        let successRate = {};
        if ('getStats' in this.strategy && typeof this.strategy.getStats === 'function') {
            const detailedStats = this.strategy.getStats();
            successRate = Object.keys(detailedStats).reduce((acc, key) => {
                acc[key] = detailedStats[key].successRate;
                return acc;
            }, {});
        }
        return {
            total: availableCount,
            active: availableCount,
            failed: 0, // Could track this if needed
            successRate,
        };
    }
    /**
     * Reset rotation state
     */
    reset() {
        this.strategy.reset();
        this.currentProxy = null;
        this.requestCount = 0;
    }
    /**
     * Change rotation strategy
     */
    setRotationStrategy(strategy, proxies) {
        const currentProxies = proxies || this.getAllProxies();
        this.rotationStrategy = strategy;
        this.strategy = this.createStrategy(strategy, currentProxies);
        this.currentProxy = null;
        this.requestCount = 0;
    }
    /**
     * Get all proxies from current strategy
     */
    getAllProxies() {
        // This is a bit hacky, but works for our strategies
        const proxies = [];
        const tempStrategy = this.strategy;
        // Extract proxies by trying to get next until we cycle through all
        for (let i = 0; i < 1000; i++) {
            // arbitrary limit
            const proxy = tempStrategy.next();
            if (!proxy)
                break;
            const proxyKey = `${proxy.type}://${proxy.host}:${proxy.port}`;
            if (!proxies.some((p) => `${p.type}://${p.host}:${p.port}` === proxyKey)) {
                proxies.push(proxy);
            }
            if (proxies.length > 100)
                break; // safety limit
        }
        return proxies;
    }
    /**
     * Create rotation strategy instance
     */
    createStrategy(type, proxies) {
        switch (type) {
            case 'random':
                return new RandomRotation(proxies);
            case 'round-robin':
                return new RoundRobinRotation(proxies);
            case 'sequential':
            default:
                return new SequentialRotation(proxies);
        }
    }
    /**
     * Format proxy config to string
     */
    formatProxyString(proxy) {
        const auth = proxy.username && proxy.password ? `${proxy.username}:***@` : '';
        return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
    }
}
//# sourceMappingURL=proxy-manager.js.map