/**
 * Random proxy rotation strategy
 * Selects a random proxy from available pool
 */
export class RandomRotation {
    proxies = [];
    failedProxies = new Set();
    constructor(proxies = []) {
        this.proxies = proxies;
    }
    next() {
        const available = this.getAvailableProxies();
        if (available.length === 0) {
            return null;
        }
        // Select random proxy
        const randomIndex = Math.floor(Math.random() * available.length);
        return available[randomIndex];
    }
    markFailed(proxy) {
        const key = this.getProxyKey(proxy);
        this.failedProxies.add(key);
        console.error(`Прокси помечен как нерабочий: ${key}`);
    }
    markSuccess(proxy) {
        const key = this.getProxyKey(proxy);
        this.failedProxies.delete(key);
    }
    reset() {
        this.failedProxies.clear();
    }
    getAvailableCount() {
        return this.getAvailableProxies().length;
    }
    addProxy(proxy) {
        this.proxies.push(proxy);
    }
    removeProxy(proxy) {
        const key = this.getProxyKey(proxy);
        this.proxies = this.proxies.filter((p) => this.getProxyKey(p) !== key);
    }
    getAvailableProxies() {
        return this.proxies.filter((p) => !this.failedProxies.has(this.getProxyKey(p)));
    }
    getProxyKey(proxy) {
        return `${proxy.type}://${proxy.host}:${proxy.port}`;
    }
}
//# sourceMappingURL=random.js.map