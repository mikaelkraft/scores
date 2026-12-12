/**
 * proxyManager.js
 * Intelligent Proxy Rotation & Anti-Scraping Shield
 * Dynamically rotates requests across residential, datacenter, and rotating proxy gateways
 * for upstream providers (Besoccer, SofaScore, LiveScore, SportScore).
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');

class ProxyManager {
    constructor() {
        this.proxies = [];
        this.currentIndex = 0;
        this.proxyStats = new Map(); // proxy -> { successes, failures, lastUsed, isBanned }
        this.initFromEnv();
    }

    initFromEnv() {
        const raw = process.env.SCRAPER_PROXIES || process.env.PROXY_URL || process.env.HTTP_PROXY || process.env.HTTPS_PROXY || '';
        if (raw) {
            const list = raw.split(',').map(p => p.trim()).filter(Boolean);
            this.setProxies(list);
        }
    }

    setProxies(proxyList) {
        if (!Array.isArray(proxyList)) return;
        this.proxies = proxyList.filter(p => typeof p === 'string' && (p.startsWith('http://') || p.startsWith('https://')));
        this.currentIndex = 0;
        this.proxies.forEach(p => {
            if (!this.proxyStats.has(p)) {
                this.proxyStats.set(p, { successes: 0, failures: 0, lastUsed: 0, isBanned: false });
            }
        });
        if (this.proxies.length > 0) {
            console.log(`🛡️ [ProxyManager] Initialized with ${this.proxies.length} rotating proxies.`);
        }
    }

    hasProxies() {
        return this.proxies.length > 0;
    }

    isRelayTemplate(proxyUrl) {
        return typeof proxyUrl === 'string' && (
            proxyUrl.includes('{url}') ||
            /[?&](?:url|target|u)=$/i.test(proxyUrl)
        );
    }

    buildRelayUrl(proxyUrl, targetUrl) {
        if (proxyUrl.includes('{url}')) {
            return proxyUrl.replace(/\{url\}/g, encodeURIComponent(targetUrl));
        }
        return `${proxyUrl}${encodeURIComponent(targetUrl)}`;
    }

    getNextProxy() {
        if (!this.hasProxies()) return null;
        
        // Find an unbanned proxy using round-robin
        const total = this.proxies.length;
        for (let i = 0; i < total; i++) {
            const proxy = this.proxies[this.currentIndex];
            this.currentIndex = (this.currentIndex + 1) % total;
            
            const stats = this.proxyStats.get(proxy);
            if (stats && stats.isBanned) {
                // If banned for more than 10 minutes, give it another chance
                if (Date.now() - stats.lastUsed > 10 * 60 * 1000) {
                    stats.isBanned = false;
                    stats.failures = 0;
                    return proxy;
                }
                continue;
            }
            return proxy;
        }

        // If all are marked banned, reset the least recently used one
        const fallback = this.proxies[0];
        const fStats = this.proxyStats.get(fallback);
        if (fStats) {
            fStats.isBanned = false;
            fStats.failures = 0;
        }
        return fallback;
    }

    recordSuccess(proxy) {
        if (!proxy) return;
        const stats = this.proxyStats.get(proxy);
        if (stats) {
            stats.successes += 1;
            stats.failures = 0;
            stats.lastUsed = Date.now();
        }
    }

    recordFailure(proxy) {
        if (!proxy) return;
        const stats = this.proxyStats.get(proxy);
        if (stats) {
            stats.failures += 1;
            stats.lastUsed = Date.now();
            if (stats.failures >= 5) {
                stats.isBanned = true;
                console.warn(`⚠️ [ProxyManager] Proxy ${proxy.split('@').pop()} banned after ${stats.failures} consecutive failures.`);
            }
        }
    }

    /**
     * Direct HTTP/HTTPS GET returning raw response text (handles gzip/deflate/br + redirects).
     */
    _directGet(targetUrl, { headers = {}, timeoutMs = 6000, maxRedirects = 3 } = {}) {
        return new Promise((resolve, reject) => {
            try {
                const parsed = new URL(targetUrl);
                const mod = parsed.protocol === 'http:' ? http : https;
                const req = mod.get(targetUrl, {
                    headers: {
                        'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                        'Accept': 'application/json, text/plain, */*',
                        'Accept-Encoding': 'gzip, deflate',
                        ...headers
                    },
                    timeout: timeoutMs
                }, (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
                        res.resume();
                        const nextUrl = new URL(res.headers.location, targetUrl).toString();
                        return this._directGet(nextUrl, { headers, timeoutMs, maxRedirects: maxRedirects - 1 }).then(resolve, reject);
                    }
                    let stream = res;
                    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                    if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
                    else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
                    else if (enc === 'br' && zlib.createBrotliDecompress) stream = res.pipe(zlib.createBrotliDecompress());

                    let body = '';
                    stream.on('data', chunk => { body += chunk; });
                    stream.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
                    stream.on('error', reject);
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(new Error(`Timeout after ${timeoutMs}ms`)); });
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * HTTP/HTTPS CONNECT tunnel GET through a standard proxy URL (http://user:pass@host:port).
     */
    _connectProxyGet(proxyUrl, targetUrl, { headers = {}, timeoutMs = 6000 } = {}) {
        return new Promise((resolve, reject) => {
            try {
                const pUrl = new URL(proxyUrl);
                const tUrl = new URL(targetUrl);
                const targetPort = Number(tUrl.port) || (tUrl.protocol === 'http:' ? 80 : 443);
                const proxyPort = Number(pUrl.port) || (pUrl.protocol === 'https:' ? 443 : 80);
                const proxyMod = pUrl.protocol === 'https:' ? https : http;

                const proxyAuth = (pUrl.username || pUrl.password)
                    ? 'Basic ' + Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')
                    : null;

                const connectHeaders = {
                    Host: `${tUrl.hostname}:${targetPort}`,
                    ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {})
                };

                const connectReq = proxyMod.request({
                    host: pUrl.hostname,
                    port: proxyPort,
                    method: 'CONNECT',
                    path: `${tUrl.hostname}:${targetPort}`,
                    headers: connectHeaders,
                    timeout: timeoutMs
                });

                connectReq.on('connect', (connectRes, socket) => {
                    if (connectRes.statusCode !== 200) {
                        socket.destroy();
                        return reject(new Error(`Proxy CONNECT failed (${connectRes.statusCode})`));
                    }

                    const reqOpts = {
                        host: tUrl.hostname,
                        port: targetPort,
                        path: `${tUrl.pathname}${tUrl.search}`,
                        method: 'GET',
                        headers: {
                            Host: tUrl.host,
                            'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                            'Accept': 'application/json, text/plain, */*',
                            'Accept-Encoding': 'gzip, deflate',
                            ...headers
                        },
                        timeout: timeoutMs
                    };

                    const onResponse = (res) => {
                        let stream = res;
                        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                        if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
                        else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
                        else if (enc === 'br' && zlib.createBrotliDecompress) stream = res.pipe(zlib.createBrotliDecompress());

                        let body = '';
                        stream.on('data', chunk => { body += chunk; });
                        stream.on('end', () => {
                            socket.end();
                            resolve({ statusCode: res.statusCode, headers: res.headers, body });
                        });
                        stream.on('error', (err) => { socket.destroy(); reject(err); });
                    };

                    if (tUrl.protocol === 'https:') {
                        const tlsSocket = tls.connect({ socket, servername: tUrl.hostname });
                        const innerReq = https.request({ ...reqOpts, createConnection: () => tlsSocket }, onResponse);
                        innerReq.on('error', (err) => { tlsSocket.destroy(); reject(err); });
                        innerReq.on('timeout', () => { innerReq.destroy(new Error(`Proxy request timeout (${timeoutMs}ms)`)); });
                        innerReq.end();
                    } else {
                        const innerReq = http.request({ ...reqOpts, createConnection: () => socket }, onResponse);
                        innerReq.on('error', (err) => { socket.destroy(); reject(err); });
                        innerReq.on('timeout', () => { innerReq.destroy(new Error(`Proxy request timeout (${timeoutMs}ms)`)); });
                        innerReq.end();
                    }
                });

                connectReq.on('error', reject);
                connectReq.on('timeout', () => { connectReq.destroy(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`)); });
                connectReq.end();
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * Fetch JSON using configured rotating proxy (CONNECT tunnel or relay URL template),
     * automatically falling back to direct HTTPS if proxy fails or no proxy is configured.
     */
    async fetchJson(targetUrl, { headers = {}, timeoutMs = 6000, useProxy = true } = {}) {
        const proxy = (useProxy && this.hasProxies()) ? this.getNextProxy() : null;
        if (proxy) {
            try {
                const res = this.isRelayTemplate(proxy)
                    ? await this._directGet(this.buildRelayUrl(proxy, targetUrl), { headers, timeoutMs })
                    : await this._connectProxyGet(proxy, targetUrl, { headers, timeoutMs });
                if (res.statusCode === 200) {
                    const parsed = JSON.parse(res.body);
                    this.recordSuccess(proxy);
                    return parsed;
                }
                this.recordFailure(proxy);
            } catch {
                this.recordFailure(proxy);
            }
        }
        const directRes = await this._directGet(targetUrl, { headers, timeoutMs });
        if (directRes.statusCode !== 200) {
            throw new Error(`HTTP ${directRes.statusCode} fetching ${targetUrl}`);
        }
        return JSON.parse(directRes.body);
    }

    getStats() {
        return {
            totalProxies: this.proxies.length,
            activeProxies: this.proxies.filter(p => !this.proxyStats.get(p)?.isBanned).length,
            pool: Array.from(this.proxyStats.entries()).map(([p, s]) => ({
                proxy: p.split('@').pop(),
                successes: s.successes,
                failures: s.failures,
                isBanned: s.isBanned
            }))
        };
    }
}

const proxyManager = new ProxyManager();

module.exports = proxyManager;
