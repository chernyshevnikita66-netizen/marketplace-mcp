/**
 * Sequential proxy rotation strategy
 * Cycles through proxies one by one
 */
export class SequentialRotation {
    proxies = [];
    currentIndex = 0;
    failedProxies = new Set();
    constructor(proxies = []) {
        this.proxies = proxies;
    }
    next() {
        if (this.proxies.length === 0) {
            return null;
        }
        // Try to find a non-failed proxy
        const startIndex = this.currentIndex;
        let attempts = 0;
        while (attempts < this.proxies.length) {
            const proxy = this.proxies[this.currentIndex];
            const proxyKey = this.getProxyKey(proxy);
            // Move to next index
            this.currentIndex = (this.currentIndex + 1) % this.proxies.length;
            attempts++;
            // Skip failed proxies
            if (!this.failedProxies.has(proxyKey)) {
                return proxy;
            }
        }
        // All proxies are failed
        return null;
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
        this.currentIndex = 0;
        this.failedProxies.clear();
    }
    getAvailableCount() {
        return this.proxies.length - this.failedProxies.size;
    }
    addProxy(proxy) {
        this.proxies.push(proxy);
    }
    removeProxy(proxy) {
        const key = this.getProxyKey(proxy);
        this.proxies = this.proxies.filter((p) => this.getProxyKey(p) !== key);
    }
    getProxyKey(proxy) {
        return `${proxy.type}://${proxy.host}:${proxy.port}`;
    }
}
//# sourceMappingURL=sequential.js.map