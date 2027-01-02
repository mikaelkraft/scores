/**
 * proxyManager.js
 * Intelligent Proxy Rotation & Anti-Scraping Shield
 * Dynamically rotates requests across residential, datacenter, and rotating proxy gateways
 * for upstream providers (Besoccer, SofaScore, LiveScore, SportScore).
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');

class ProxyManager {
    constructor() {
        this.proxies = [];
        this.currentIndex = 0;
        this.proxyStats = new Map(); // proxy -> { successes, failures, lastUsed, isBanned }
        // IPcraze REST API rotating proxy control plane (server-side only)
        this.ipcrazeApiBase = '';
        this.ipcrazeApiKey = '';
        this.ipcrazeMode = 'fallback'; // 'fallback' | 'lease' | 'always' | 'relay'
        this.ipcrazeCountry = '';
        this.ipcrazeBackoffUntil = 0;
        this.ipcrazeConsecutive503 = 0;
        this.ipcrazeAuthWarned = false;
        this.ipcrazeLastError = '';
        this.ipcrazeLastUpstreamStatus = null;
        this.leasedProxies = []; // [{ proxy_id, proxy_url, leasedAt }]
        this.domainBackoff = new Map(); // host -> { failures, until }
        this.ipcrazeStats = { successes: 0, failures: 0, evictions: 0, relays: 0, leases: 0 };
        this.initFromEnv();
    }

    initFromEnv() {
        const raw = process.env.SCRAPER_PROXIES || process.env.PROXY_URL || process.env.HTTP_PROXY || process.env.HTTPS_PROXY || '';
        if (raw) {
            const list = raw.split(',').map(p => p.trim()).filter(Boolean);
            this.setProxies(list);
        }
        this.configureIPcraze({
            apiBase: process.env.IPCRAZE_API_BASE || (process.env.IPCRAZE_API_KEY ? 'https://ipcraze.mynorra.xyz/api/v1' : ''),
            apiKey: process.env.IPCRAZE_API_KEY || '',
            mode: process.env.IPCRAZE_MODE || 'fallback',
            country: process.env.IPCRAZE_COUNTRY || ''
        });
    }

    configureIPcraze({ apiBase = '', apiKey = '', mode = 'fallback', country = '' } = {}) {
        let cleanBase = String(apiBase || '').trim().replace(/\/+$/, '');
        // Auto-append /api/v1 if operator enters bare origin like https://ipcraze.mynorra.xyz
        if (cleanBase && !/\/api\/v\d+$/i.test(cleanBase)) {
            cleanBase = `${cleanBase}/api/v1`;
        }
        const cleanKey = String(apiKey || '').trim();
        // Accept all valid IPcraze key prefixes (ipa_*, ipc_*, or master PROXY_POOL_API_KEY)
        this.ipcrazeApiBase = cleanBase || (cleanKey ? 'https://ipcraze.mynorra.xyz/api/v1' : '');
        this.ipcrazeApiKey = cleanKey;
        const normalizedMode = String(mode || 'fallback').trim().toLowerCase();
        this.ipcrazeMode = ['fallback', 'lease', 'always', 'relay'].includes(normalizedMode) ? normalizedMode : 'fallback';
        this.ipcrazeCountry = String(country || '').trim().toUpperCase();
        this.ipcrazeBackoffUntil = 0;
        this.ipcrazeConsecutive503 = 0;
        this.ipcrazeAuthWarned = false;
        this.ipcrazeLastError = '';
        this.ipcrazeLastUpstreamStatus = null;
        this.leasedProxies = [];
        this.domainBackoff = new Map();
        if (this.hasIPcraze()) {
            console.log(`🛡️ [ProxyManager] IPcraze REST API enabled (${this.ipcrazeApiBase}, mode=${this.ipcrazeMode}${this.ipcrazeCountry ? `, country=${this.ipcrazeCountry}` : ''}).`);
        }
    }

    hasIPcraze() {
        return Boolean(this.ipcrazeApiKey && this.ipcrazeApiBase);
    }

    isIPcrazeAvailable() {
        return this.hasIPcraze() && Date.now() >= this.ipcrazeBackoffUntil;
    }

    isAntiBotDomain(targetUrl) {
        return /\b(sportscore|sofascore|besoccer|forebet|flashscore|transfermarkt)\b/i.test(String(targetUrl || ''));
    }

    _getTargetHost(targetUrl) {
        try {
            return new URL(targetUrl).hostname.toLowerCase();
        } catch {
            return '';
        }
    }

    _isDomainBackedOff(targetUrl) {
        const host = this._getTargetHost(targetUrl);
        if (!host) return false;
        const entry = this.domainBackoff.get(host);
        if (!entry) return false;
        if (entry.until > 0) {
            if (Date.now() < entry.until) return true;
            this.domainBackoff.delete(host);
        }
        return false;
    }

    _recordDomainUpstreamStatus(targetUrl, statusCode) {
        const host = this._getTargetHost(targetUrl);
        if (!host) return;
        if (statusCode === 200) {
            this.domainBackoff.delete(host);
            return;
        }
        if (statusCode === 403 || statusCode === 429) {
            const entry = this.domainBackoff.get(host) || { failures: 0, until: 0 };
            entry.failures += 1;
            if (entry.failures >= 3) {
                // Pause routing THIS target host through IPcraze for 10m instead of mass-evicting healthy proxies
                entry.until = Date.now() + 10 * 60 * 1000;
                console.warn(`⚠️ [ProxyManager] Target ${host} returned HTTP ${statusCode} ${entry.failures}x via IPcraze; cooling off proxy routing for ${host} (10m).`);
            }
            this.domainBackoff.set(host, entry);
        }
    }

    /**
     * Low-level JSON request to IPcraze REST API with Bearer auth + 429 Retry-After & 503 backoff.
     */
    _ipcrazeRequest(endpointPath, { method = 'POST', body = null, timeoutMs = 6000 } = {}) {
        return new Promise((resolve, reject) => {
            if (!this.hasIPcraze()) return reject(new Error('IPcraze not configured'));
            try {
                const fullUrl = `${this.ipcrazeApiBase}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
                const parsed = new URL(fullUrl);
                const mod = parsed.protocol === 'http:' ? http : https;
                const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
                const req = mod.request({
                    hostname: parsed.hostname,
                    port: Number(parsed.port) || (parsed.protocol === 'http:' ? 80 : 443),
                    path: `${parsed.pathname}${parsed.search}`,
                    method,
                    headers: {
                        'Authorization': `Bearer ${this.ipcrazeApiKey}`,
                        'Accept': 'application/json',
                        'Accept-Encoding': 'gzip, deflate',
                        'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                        ...(payload ? {
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(payload)
                        } : {})
                    },
                    timeout: timeoutMs
                }, (res) => {
                    let stream = res;
                    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                    if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
                    else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
                    else if (enc === 'br' && zlib.createBrotliDecompress) stream = res.pipe(zlib.createBrotliDecompress());

                    let raw = '';
                    stream.on('data', chunk => { raw += chunk; });
                    stream.on('end', () => {
                        const status = res.statusCode || 0;
                        if (status === 429) {
                            const retryAfterSec = Math.max(5, Math.min(300, parseInt(res.headers['retry-after'] || '15', 10) || 15));
                            this.ipcrazeBackoffUntil = Date.now() + retryAfterSec * 1000;
                            this.ipcrazeLastError = `HTTP 429 (retry-after ${retryAfterSec}s)`;
                            return reject(new Error(`IPcraze rate limited (429), backing off ${retryAfterSec}s`));
                        }
                        if (status === 503) {
                            this.ipcrazeConsecutive503 += 1;
                            const delaySec = Math.min(60, 10 * Math.pow(2, this.ipcrazeConsecutive503 - 1));
                            this.ipcrazeBackoffUntil = Date.now() + delaySec * 1000;
                            this.ipcrazeLastError = `HTTP 503 (pool replenishing, ${delaySec}s backoff)`;
                            return reject(new Error(`IPcraze pool replenishing (503), backing off ${delaySec}s`));
                        }
                        if (status === 401 || status === 402 || status === 403) {
                            this.ipcrazeBackoffUntil = Date.now() + 5 * 60 * 1000;
                            this.ipcrazeLastError = status === 401
                                ? 'IPcraze HTTP 401 (invalid or revoked API key)'
                                : (status === 402
                                    ? 'IPcraze HTTP 402 (plan expired)'
                                    : 'IPcraze HTTP 403 (key lacks scope or hit admin-only route)');
                            if (!this.ipcrazeAuthWarned) {
                                this.ipcrazeAuthWarned = true;
                                console.warn(`⚠️ [ProxyManager] ${this.ipcrazeLastError}; pausing IPcraze for 5m.`);
                            }
                            return reject(new Error(this.ipcrazeLastError));
                        }
                        if (status < 200 || status >= 300) {
                            this.ipcrazeLastError = `HTTP ${status}`;
                            return reject(new Error(`IPcraze HTTP ${status}: ${raw.slice(0, 200)}`));
                        }
                        this.ipcrazeConsecutive503 = 0;
                        this.ipcrazeLastError = '';
                        try {
                            resolve(JSON.parse(raw));
                        } catch (e) {
                            reject(new Error(`IPcraze invalid JSON response: ${e.message}`));
                        }
                    });
                    stream.on('error', reject);
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(new Error(`IPcraze timeout (${timeoutMs}ms)`)); });
                if (payload) req.write(payload);
                req.end();
            } catch (err) {
                reject(err);
            }
        });
    }

    async ipcrazePoolHealth(timeoutMs = 5000) {
        return this._ipcrazeRequest('/pool', { method: 'GET', timeoutMs });
    }

    async ipcrazeLease({ protocols = ['socks5', 'https', 'http', 'socks4'], anonymity, country, sessionId, timeoutMs = 4500 } = {}) {
        // Deduplicate concurrent cold-cache /proxies/lease calls so a burst of requests sends only 1 lease call
        if (this._leaseInFlight) return this._leaseInFlight;
        const body = {
            protocols,
            ...(anonymity ? { anonymity } : {}),
            ...((country || this.ipcrazeCountry) ? { country: country || this.ipcrazeCountry } : {}),
            ...(sessionId ? { session_id: sessionId } : {})
        };
        this._leaseInFlight = (async () => {
            try {
                const data = await this._ipcrazeRequest('/proxies/lease', { method: 'POST', body, timeoutMs });
                this.ipcrazeStats.leases += 1;
                if (data?.proxy_url && /^(https?|socks[45]):\/\//i.test(data.proxy_url)) {
                    const lease = {
                        proxy_id: String(data.proxy_id || data.proxy_url),
                        proxy_url: String(data.proxy_url),
                        protocol: String(data.protocol || '').toLowerCase(),
                        leasedAt: Date.now()
                    };
                    this.leasedProxies = [
                        lease,
                        ...this.leasedProxies.filter(p => p.proxy_id !== lease.proxy_id)
                    ].slice(0, 6);
                    return lease;
                }
                return data;
            } finally {
                this._leaseInFlight = null;
            }
        })();
        return this._leaseInFlight;
    }

    async ipcrazeEvict(proxyId, reason = 'upstream_blocked') {
        if (!proxyId) return null;
        this.leasedProxies = this.leasedProxies.filter(p => p.proxy_id !== proxyId && p.proxy_url !== proxyId);
        if (!this.hasIPcraze()) return null;
        this.ipcrazeStats.evictions += 1;
        return this._ipcrazeRequest('/proxies/evict', {
            method: 'POST',
            body: { proxy_id: String(proxyId), reason: String(reason || 'upstream_blocked') },
            timeoutMs: 3500
        }).catch(() => null);
    }

    async ipcrazeRelay(targetUrl, {
        method = 'GET',
        headers = {},
        body,
        maxAttempts = 4,
        timeoutSec = 7,
        protocols = ['http', 'https', 'socks5', 'socks4'],
        retryOnStatus = [403, 429, 502, 503],
        includeBody = true,
        maxBodyBytes = 262144,
        anonymity,
        country,
        sessionId
    } = {}) {
        const safeTimeoutSec = Math.max(1, Math.min(15, Math.round(timeoutSec || 7)));
        const reqBody = {
            target_url: targetUrl,
            method,
            headers: {
                'Accept': 'application/json, text/plain, */*',
                'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                ...headers
            },
            ...(body !== undefined ? { body } : {}),
            max_attempts: Math.max(1, Math.min(5, maxAttempts || 4)),
            timeout_sec: safeTimeoutSec,
            protocols,
            include_body: Boolean(includeBody),
            ...(includeBody && maxBodyBytes ? { max_body_bytes: maxBodyBytes } : {}),
            ...(Array.isArray(retryOnStatus) && retryOnStatus.length ? { retry_on_status: retryOnStatus } : {}),
            ...(anonymity ? { anonymity } : {}),
            ...((country || this.ipcrazeCountry) ? { country: country || this.ipcrazeCountry } : {}),
            ...(sessionId ? { session_id: sessionId } : {})
        };
        this.ipcrazeStats.relays += 1;
        return this._ipcrazeRequest('/relay', {
            method: 'POST',
            body: reqBody,
            timeoutMs: (safeTimeoutSec + 4) * 1000
        });
    }

    _getCachedIPcrazeLease() {
        const now = Date.now();
        this.leasedProxies = this.leasedProxies.filter(p => (now - p.leasedAt) < 300 * 1000);
        if (!this.leasedProxies.length) return null;
        // Rotate leased pool
        const lease = this.leasedProxies.shift();
        this.leasedProxies.push(lease);
        return lease;
    }

    async _fetchJsonViaIPcraze(targetUrl, { headers = {}, timeoutMs = 6000, sessionId, country, leaseOnly = false } = {}) {
        if (!this.isIPcrazeAvailable()) return null;

        const tryRelay = async () => {
            try {
                const relayRes = await this.ipcrazeRelay(targetUrl, {
                    headers,
                    maxAttempts: 4,
                    retryOnStatus: [403, 429, 502, 503],
                    includeBody: true,
                    maxBodyBytes: 262144,
                    timeoutSec: Math.max(2, Math.min(12, Math.ceil(timeoutMs / 1000))),
                    country,
                    sessionId
                });
                const upstreamCode = Number(relayRes?.status_code || 0);
                this.ipcrazeLastUpstreamStatus = upstreamCode || null;
                const rawBody = (typeof relayRes?.body === 'string' && relayRes.body.length > 0)
                    ? relayRes.body
                    : relayRes?.body_preview;
                if (upstreamCode === 200 && typeof rawBody === 'string' && rawBody.trim()) {
                    const parsed = JSON.parse(rawBody);
                    this.ipcrazeStats.successes += 1;
                    this._recordDomainUpstreamStatus(targetUrl, 200);
                    return parsed;
                }
                // Upstream target 403/429 inside a 200 OK /relay response is a target-site block on public exit IPs,
                // NOT a dead proxy. Do NOT mass-evict healthy IPcraze proxies (IPcraze /relay handles retry_on_status
                // & its own dead-proxy eviction internally). Cool off this target domain instead.
                this._recordDomainUpstreamStatus(targetUrl, upstreamCode);
                this.ipcrazeStats.failures += 1;
            } catch {
                this.ipcrazeStats.failures += 1;
            }
            return null;
        };

        const tryLeaseTunnel = async () => {
            let lease = this._getCachedIPcrazeLease();
            if (!lease) {
                try {
                    const fresh = await this.ipcrazeLease({
                        protocols: ['socks5', 'https', 'http'],
                        country,
                        sessionId,
                        timeoutMs: Math.min(3500, timeoutMs)
                    });
                    if (fresh?.proxy_url && /^(https?|socks[45]):\/\//i.test(fresh.proxy_url)) {
                        lease = fresh;
                    }
                } catch {
                    return null;
                }
            }
            if (!lease?.proxy_url) return null;
            try {
                const res = /^socks[45]:\/\//i.test(lease.proxy_url)
                    ? await this._socksProxyGet(lease.proxy_url, targetUrl, { headers, timeoutMs })
                    : await this._connectProxyGet(lease.proxy_url, targetUrl, { headers, timeoutMs });
                this.ipcrazeLastUpstreamStatus = res.statusCode || null;
                if (res.statusCode === 200) {
                    const parsed = JSON.parse(res.body);
                    this.ipcrazeStats.successes += 1;
                    this._recordDomainUpstreamStatus(targetUrl, 200);
                    return parsed;
                }
                this.ipcrazeStats.failures += 1;
                // Do NOT evict healthy proxies on upstream target HTTP 403/429/5xx — only cool off the target host.
                this._recordDomainUpstreamStatus(targetUrl, res.statusCode);
            } catch (err) {
                this.ipcrazeStats.failures += 1;
                // Evict ONLY on genuine dead tunnel / socket / connection failures.
                const msg = String(err?.message || '');
                if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|SOCKS5 connect rejected|Proxy CONNECT failed/i.test(msg)) {
                    this.ipcrazeEvict(lease.proxy_id, msg.slice(0, 60) || 'tunnel_error');
                }
            }
            return null;
        };

        // Unless mode is explicitly 'relay', always prefer /proxies/lease direct tunnel first
        // so target response bandwidth bypasses the IPcraze Render Free host completely.
        if (this.ipcrazeMode === 'relay' && !leaseOnly) {
            return tryRelay();
        }
        const viaLease = await tryLeaseTunnel();
        if (viaLease !== null) return viaLease;
        if (leaseOnly) return null;
        return this.isIPcrazeAvailable() ? tryRelay() : null;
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
     * Pure-Node SOCKS5 TCP/TLS tunnel GET (supports IPcraze's HTTPS-capable socks5 proxies for untruncated JSON).
     */
    _socksProxyGet(proxyUrl, targetUrl, { headers = {}, timeoutMs = 6000 } = {}) {
        return new Promise((resolve, reject) => {
            let socket = null;
            let settled = false;
            const done = (err, val) => {
                if (settled) return;
                settled = true;
                if (err) {
                    if (socket && !socket.destroyed) socket.destroy();
                    return reject(err);
                }
                resolve(val);
            };
            try {
                const pUrl = new URL(proxyUrl);
                const tUrl = new URL(targetUrl);
                const targetPort = Number(tUrl.port) || (tUrl.protocol === 'http:' ? 80 : 443);
                const proxyPort = Number(pUrl.port) || 1080;
                const hasAuth = Boolean(pUrl.username || pUrl.password);
                socket = net.connect({ host: pUrl.hostname, port: proxyPort });
                socket.setTimeout(timeoutMs, () => done(new Error(`SOCKS5 timeout (${timeoutMs}ms)`)));
                socket.on('error', (err) => done(err));

                let step = 'greeting';
                let buf = Buffer.alloc(0);

                const sendConnectRequest = () => {
                    step = 'connect';
                    const hostBuf = Buffer.from(tUrl.hostname, 'utf8');
                    const reqBuf = Buffer.alloc(7 + hostBuf.length);
                    reqBuf[0] = 0x05; // VER 5
                    reqBuf[1] = 0x01; // CMD CONNECT
                    reqBuf[2] = 0x00; // RSV
                    reqBuf[3] = 0x03; // ATYP DOMAINNAME
                    reqBuf[4] = hostBuf.length;
                    hostBuf.copy(reqBuf, 5);
                    reqBuf.writeUInt16BE(targetPort, 5 + hostBuf.length);
                    socket.write(reqBuf);
                };

                const startHttpOverTunnel = () => {
                    socket.removeAllListeners('data');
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
                            if (socket && !socket.destroyed) socket.end();
                            done(null, { statusCode: res.statusCode, headers: res.headers, body });
                        });
                        stream.on('error', (err) => done(err));
                    };

                    if (tUrl.protocol === 'https:') {
                        const tlsSocket = tls.connect({ socket, servername: tUrl.hostname });
                        const innerReq = https.request({ ...reqOpts, createConnection: () => tlsSocket }, onResponse);
                        innerReq.on('error', (err) => done(err));
                        innerReq.on('timeout', () => innerReq.destroy(new Error(`SOCKS5 HTTPS timeout (${timeoutMs}ms)`)));
                        innerReq.end();
                    } else {
                        const innerReq = http.request({ ...reqOpts, createConnection: () => socket }, onResponse);
                        innerReq.on('error', (err) => done(err));
                        innerReq.on('timeout', () => innerReq.destroy(new Error(`SOCKS5 HTTP timeout (${timeoutMs}ms)`)));
                        innerReq.end();
                    }
                };

                socket.on('connect', () => {
                    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
                });

                socket.on('data', (chunk) => {
                    buf = Buffer.concat([buf, chunk]);
                    if (step === 'greeting' && buf.length >= 2) {
                        const method = buf[1];
                        buf = buf.slice(2);
                        if (method === 0x00) {
                            sendConnectRequest();
                        } else if (method === 0x02 && hasAuth) {
                            step = 'auth';
                            const u = Buffer.from(decodeURIComponent(pUrl.username || ''), 'utf8');
                            const p = Buffer.from(decodeURIComponent(pUrl.password || ''), 'utf8');
                            const authBuf = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
                            socket.write(authBuf);
                        } else {
                            done(new Error(`SOCKS5 unsupported auth method: ${method}`));
                        }
                    } else if (step === 'auth' && buf.length >= 2) {
                        const status = buf[1];
                        buf = buf.slice(2);
                        if (status !== 0x00) return done(new Error('SOCKS5 auth failed'));
                        sendConnectRequest();
                    } else if (step === 'connect' && buf.length >= 4) {
                        if (buf[1] !== 0x00) return done(new Error(`SOCKS5 connect rejected (code ${buf[1]})`));
                        const atyp = buf[3];
                        let needed = 10;
                        if (atyp === 0x01) needed = 10;
                        else if (atyp === 0x04) needed = 22;
                        else if (atyp === 0x03) needed = buf.length >= 5 ? 7 + buf[4] : 9999;
                        if (buf.length >= needed) {
                            step = 'ready';
                            startHttpOverTunnel();
                        }
                    }
                });
            } catch (err) {
                done(err);
            }
        });
    }

    /**
     * Fetch JSON using configured rotating proxy (static SCRAPER_PROXIES or IPcraze REST API),
     * automatically falling back between proxy and direct HTTPS for maximum speed & resilience.
     */
    async fetchJson(targetUrl, { headers = {}, timeoutMs = 6000, useProxy = true, sessionId, country, preferProxy, raceProxy = false } = {}) {
        // 1. Static rotating proxy pool (SCRAPER_PROXIES / PROXY_URL) if configured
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

        // 2. IPcraze REST API (proxy-first for anti-bot domains or always/lease/relay mode;
        //    automatic failover after direct error/block in default 'fallback' mode)
        const ipcrazeReady = useProxy && this.isIPcrazeAvailable() && !this._isDomainBackedOff(targetUrl);
        const ipcrazeFirst = ipcrazeReady && (
            preferProxy === true ||
            this.ipcrazeMode === 'always' ||
            this.ipcrazeMode === 'lease' ||
            this.ipcrazeMode === 'relay' ||
            this.isAntiBotDomain(targetUrl)
        );

        // 2a. Fast race mode for live telemetry/events: race Direct + IPcraze concurrently
        if (raceProxy && ipcrazeReady && !ipcrazeFirst) {
            const directBranch = this._directGet(targetUrl, { headers, timeoutMs }).then((res) => {
                if (res.statusCode === 200) return JSON.parse(res.body);
                throw new Error(`HTTP ${res.statusCode} fetching ${targetUrl}`);
            });
            const proxyBranch = this._fetchJsonViaIPcraze(targetUrl, {
                headers,
                timeoutMs: Math.max(timeoutMs, 4200),
                sessionId,
                country,
                leaseOnly: true
            }).then((data) => {
                if (data !== null) return data;
                throw new Error(`IPcraze returned null for ${targetUrl}`);
            });
            try {
                return await Promise.any([directBranch, proxyBranch]);
            } catch (aggErr) {
                throw aggErr?.errors?.[0] || aggErr;
            }
        }

        if (ipcrazeFirst) {
            const viaIPcraze = await this._fetchJsonViaIPcraze(targetUrl, { headers, timeoutMs, sessionId, country });
            if (viaIPcraze !== null) return viaIPcraze;
        }

        // 3. Direct HTTPS fetch
        let directErr = null;
        try {
            const directRes = await this._directGet(targetUrl, { headers, timeoutMs });
            if (directRes.statusCode === 200) {
                return JSON.parse(directRes.body);
            }
            directErr = new Error(`HTTP ${directRes.statusCode} fetching ${targetUrl}`);
        } catch (err) {
            directErr = err;
        }

        // 4. Automatic IPcraze failover if direct was blocked/failed (403/429/5xx/timeout) and we haven't tried IPcraze yet
        if (ipcrazeReady && !ipcrazeFirst) {
            const viaIPcraze = await this._fetchJsonViaIPcraze(targetUrl, { headers, timeoutMs, sessionId, country });
            if (viaIPcraze !== null) return viaIPcraze;
        }

        throw directErr || new Error(`Failed fetching ${targetUrl}`);
    }

    /**
     * Fetch raw text/HTML/XML/RSS using configured rotating proxy (static SCRAPER_PROXIES or IPcraze REST API),
     * automatically falling back between direct HTTPS and proxy on any blockade (403/429/5xx/timeout).
     */
    async fetchText(targetUrl, { headers = {}, timeoutMs = 6000, useProxy = true, sessionId, country, preferProxy } = {}) {
        const textHeaders = {
            'Accept': 'application/rss+xml, application/xml, text/xml, text/html, text/plain, */*',
            ...headers
        };
        const isProxyOkStatus = (code) => code >= 200 && code < 300;
        const looksBlocked = (body) => /just a moment|cf-browser-verification|captcha|access denied/i.test(String(body || '').slice(0, 1200));

        const proxy = (useProxy && this.hasProxies()) ? this.getNextProxy() : null;
        if (proxy) {
            try {
                const res = this.isRelayTemplate(proxy)
                    ? await this._directGet(this.buildRelayUrl(proxy, targetUrl), { headers: textHeaders, timeoutMs })
                    : await this._connectProxyGet(proxy, targetUrl, { headers: textHeaders, timeoutMs });
                if (isProxyOkStatus(res.statusCode) && !looksBlocked(res.body)) {
                    this.recordSuccess(proxy);
                    return String(res.body || '');
                }
                this.recordFailure(proxy);
            } catch {
                this.recordFailure(proxy);
            }
        }

        const ipcrazeReady = useProxy && this.isIPcrazeAvailable() && !this._isDomainBackedOff(targetUrl);
        const ipcrazeFirst = ipcrazeReady && (
            preferProxy === true ||
            this.ipcrazeMode === 'always' ||
            this.ipcrazeMode === 'relay' ||
            this.isAntiBotDomain(targetUrl)
        );

        const tryIPcrazeText = async () => {
            try {
                if (this.ipcrazeMode === 'lease') {
                    const lease = await this._leaseIPcrazeProxy({ sessionId, country });
                    if (lease?.proxyUrl) {
                        try {
                            const r = await this._connectProxyGet(lease.proxyUrl, targetUrl, { headers: textHeaders, timeoutMs });
                            if (isProxyOkStatus(r.statusCode) && !looksBlocked(r.body)) return String(r.body || '');
                            if (r.statusCode === 403 || r.statusCode === 429) {
                                this._recordDomainFailure(targetUrl, r.statusCode);
                                this._evictIPcrazeProxy(lease.proxyId).catch(() => {});
                            }
                        } catch {
                            this._evictIPcrazeProxy(lease.proxyId).catch(() => {});
                        }
                    }
                }
                const relayUrl = `${this.ipcrazeBaseUrl}/relay`;
                const relayRes = await this._directPost(relayUrl, {
                    url: targetUrl,
                    method: 'GET',
                    headers: textHeaders,
                    retry_on_status: [403, 429, 502, 503],
                    max_attempts: 4
                }, {
                    headers: this._getIPcrazeAuthHeaders(),
                    timeoutMs: Math.max(timeoutMs, 7500)
                });
                if (relayRes.statusCode === 200) {
                    const envelope = JSON.parse(relayRes.body);
                    const upCode = Number(envelope?.status_code ?? envelope?.status ?? 200);
                    const upBody = typeof envelope?.body === 'string' ? envelope.body : (typeof envelope?.data === 'string' ? envelope.data : '');
                    if (isProxyOkStatus(upCode) && upBody && !looksBlocked(upBody)) {
                        return upBody;
                    }
                    if (upCode === 403 || upCode === 429) {
                        this._recordDomainFailure(targetUrl, upCode);
                    }
                }
            } catch (_) {}
            return null;
        };

        if (ipcrazeFirst) {
            const viaProxy = await tryIPcrazeText();
            if (viaProxy !== null) return viaProxy;
        }

        let directErr = null;
        try {
            const directRes = await this._directGet(targetUrl, { headers: textHeaders, timeoutMs });
            if (isProxyOkStatus(directRes.statusCode) && !looksBlocked(directRes.body)) {
                return String(directRes.body || '');
            }
            directErr = new Error(`HTTP ${directRes.statusCode} fetching ${targetUrl}`);
        } catch (err) {
            directErr = err;
        }

        if (ipcrazeReady && !ipcrazeFirst) {
            const viaProxy = await tryIPcrazeText();
            if (viaProxy !== null) return viaProxy;
        }

        throw directErr || new Error(`Failed fetching text from ${targetUrl}`);
    }

    /**
     * Direct HTTP/HTTPS POST returning raw response text (handles gzip/deflate/br).
     */
    _directPost(targetUrl, bodyPayload, { headers = {}, timeoutMs = 7000 } = {}) {
        return new Promise((resolve, reject) => {
            try {
                const parsed = new URL(targetUrl);
                const mod = parsed.protocol === 'http:' ? http : https;
                const bodyStr = typeof bodyPayload === 'string' ? bodyPayload : JSON.stringify(bodyPayload ?? {});
                const contentType = headers['Content-Type'] || headers['content-type'] || 'application/json';
                const req = mod.request({
                    hostname: parsed.hostname,
                    port: Number(parsed.port) || (parsed.protocol === 'http:' ? 80 : 443),
                    path: `${parsed.pathname}${parsed.search}`,
                    method: 'POST',
                    headers: {
                        'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                        'Accept': 'application/json, text/plain, */*',
                        'Accept-Encoding': 'gzip, deflate',
                        'Content-Type': contentType,
                        'Content-Length': Buffer.byteLength(bodyStr),
                        ...headers
                    },
                    timeout: timeoutMs
                }, (res) => {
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
                req.on('timeout', () => { req.destroy(new Error(`POST timeout after ${timeoutMs}ms`)); });
                req.write(bodyStr);
                req.end();
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * POST JSON/form payload via IPcraze /relay (when configured & not backed off for this host),
     * with automatic direct HTTPS POST fallback.
     */
    async postJson(targetUrl, bodyPayload, { headers = {}, timeoutMs = 7000, useProxy = true, sessionId, country, preferProxy } = {}) {
        const bodyStr = typeof bodyPayload === 'string' ? bodyPayload : JSON.stringify(bodyPayload ?? {});
        const reqHeaders = {
            'Content-Type': 'application/json',
            ...headers
        };
        const ipcrazeReady = useProxy && this.isIPcrazeAvailable() && !this._isDomainBackedOff(targetUrl);
        const ipcrazeFirst = ipcrazeReady && (
            preferProxy === true ||
            this.ipcrazeMode === 'always' ||
            this.ipcrazeMode === 'relay' ||
            this.ipcrazeMode === 'lease'
        );

        const tryRelayPost = async () => {
            try {
                const relayRes = await this.ipcrazeRelay(targetUrl, {
                    method: 'POST',
                    headers: reqHeaders,
                    body: bodyStr,
                    maxAttempts: 4,
                    retryOnStatus: [403, 429, 502, 503],
                    includeBody: true,
                    maxBodyBytes: 262144,
                    timeoutSec: Math.max(2, Math.min(12, Math.ceil(timeoutMs / 1000))),
                    country,
                    sessionId
                });
                const upstreamCode = Number(relayRes?.status_code || 0);
                this.ipcrazeLastUpstreamStatus = upstreamCode || null;
                const rawBody = (typeof relayRes?.body === 'string' && relayRes.body.length > 0)
                    ? relayRes.body
                    : relayRes?.body_preview;
                if (upstreamCode >= 200 && upstreamCode < 300 && typeof rawBody === 'string' && rawBody.trim()) {
                    const parsed = JSON.parse(rawBody);
                    this.ipcrazeStats.successes += 1;
                    this._recordDomainUpstreamStatus(targetUrl, 200);
                    return parsed;
                }
                this._recordDomainUpstreamStatus(targetUrl, upstreamCode);
                this.ipcrazeStats.failures += 1;
            } catch {
                this.ipcrazeStats.failures += 1;
            }
            return null;
        };

        if (ipcrazeFirst) {
            const viaRelay = await tryRelayPost();
            if (viaRelay !== null) return viaRelay;
        }

        let directErr = null;
        try {
            const directRes = await this._directPost(targetUrl, bodyStr, { headers: reqHeaders, timeoutMs });
            if (directRes.statusCode >= 200 && directRes.statusCode < 300) {
                return JSON.parse(directRes.body);
            }
            directErr = new Error(`HTTP ${directRes.statusCode} posting ${targetUrl}`);
        } catch (err) {
            directErr = err;
        }

        if (ipcrazeReady && !ipcrazeFirst) {
            const viaRelay = await tryRelayPost();
            if (viaRelay !== null) return viaRelay;
        }

        throw directErr || new Error(`Failed posting ${targetUrl}`);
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
            })),
            ipcraze: {
                configured: this.hasIPcraze(),
                apiBase: this.ipcrazeApiBase || null,
                mode: this.ipcrazeMode,
                country: this.ipcrazeCountry || null,
                available: this.isIPcrazeAvailable(),
                leasedCount: this.leasedProxies.length,
                backoffRemainingMs: Math.max(0, this.ipcrazeBackoffUntil - Date.now()),
                lastError: this.ipcrazeLastError || null,
                lastUpstreamStatus: this.ipcrazeLastUpstreamStatus || null,
                domainBackoffs: Array.from(this.domainBackoff.entries())
                    .filter(([, v]) => Date.now() < v.until)
                    .map(([host]) => host),
                ...this.ipcrazeStats
            }
        };
    }
}

const proxyManager = new ProxyManager();

module.exports = proxyManager;
