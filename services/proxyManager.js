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
        this.leasedProxies = []; // [{ proxy_id, proxy_url, leasedAt }]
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
            apiBase: process.env.IPCRAZE_API_BASE || (process.env.IPCRAZE_API_KEY ? 'https://ipcraze.onrender.com/api/v1' : ''),
            apiKey: process.env.IPCRAZE_API_KEY || '',
            mode: process.env.IPCRAZE_MODE || 'fallback',
            country: process.env.IPCRAZE_COUNTRY || ''
        });
    }

    configureIPcraze({ apiBase = '', apiKey = '', mode = 'fallback', country = '' } = {}) {
        const cleanBase = String(apiBase || '').trim().replace(/\/+$/, '');
        const cleanKey = String(apiKey || '').trim();
        this.ipcrazeApiBase = cleanBase || (cleanKey ? 'https://ipcraze.onrender.com/api/v1' : '');
        this.ipcrazeApiKey = cleanKey;
        const normalizedMode = String(mode || 'fallback').trim().toLowerCase();
        this.ipcrazeMode = ['fallback', 'lease', 'always', 'relay'].includes(normalizedMode) ? normalizedMode : 'fallback';
        this.ipcrazeCountry = String(country || '').trim().toUpperCase();
        this.ipcrazeBackoffUntil = 0;
        this.ipcrazeConsecutive503 = 0;
        this.ipcrazeAuthWarned = false;
        this.ipcrazeLastError = '';
        this.leasedProxies = [];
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
        return /\b(sportscore|sofascore|besoccer|forebet|flashscore)\b/i.test(String(targetUrl || ''));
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
                        if (status === 401 || status === 402) {
                            this.ipcrazeBackoffUntil = Date.now() + 5 * 60 * 1000;
                            this.ipcrazeLastError = status === 401 ? 'HTTP 401 (invalid or revoked IPcraze API key)' : 'HTTP 402 (IPcraze plan expired)';
                            if (!this.ipcrazeAuthWarned) {
                                this.ipcrazeAuthWarned = true;
                                console.warn(`⚠️ [ProxyManager] IPcraze auth/plan error (HTTP ${status}); pausing IPcraze for 5m.`);
                            }
                            return reject(new Error(`IPcraze HTTP ${status}`));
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
        const body = {
            protocols,
            ...(anonymity ? { anonymity } : {}),
            ...((country || this.ipcrazeCountry) ? { country: country || this.ipcrazeCountry } : {}),
            ...(sessionId ? { session_id: sessionId } : {})
        };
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

    async ipcrazeRelay(targetUrl, { method = 'GET', headers = {}, body, maxAttempts = 2, timeoutSec = 6, protocols = ['http', 'https', 'socks5'], anonymity, country, sessionId } = {}) {
        const safeTimeoutSec = Math.max(1, Math.min(15, Math.round(timeoutSec || 6)));
        const reqBody = {
            target_url: targetUrl,
            method,
            headers: {
                'Accept': 'application/json, text/plain, */*',
                'User-Agent': 'NorraScores/2.2 (+https://scores.mynorra.xyz)',
                ...headers
            },
            ...(body !== undefined ? { body } : {}),
            max_attempts: Math.max(1, Math.min(5, maxAttempts || 2)),
            timeout_sec: safeTimeoutSec,
            protocols,
            ...(anonymity ? { anonymity } : {}),
            ...((country || this.ipcrazeCountry) ? { country: country || this.ipcrazeCountry } : {}),
            ...(sessionId ? { session_id: sessionId } : {})
        };
        this.ipcrazeStats.relays += 1;
        return this._ipcrazeRequest('/relay', {
            method: 'POST',
            body: reqBody,
            timeoutMs: (safeTimeoutSec + 3) * 1000
        });
    }

    _getCachedIPcrazeLease() {
        const now = Date.now();
        this.leasedProxies = this.leasedProxies.filter(p => (now - p.leasedAt) < 90 * 1000);
        if (!this.leasedProxies.length) return null;
        // Rotate leased pool
        const lease = this.leasedProxies.shift();
        this.leasedProxies.push(lease);
        return lease;
    }

    async _fetchJsonViaIPcraze(targetUrl, { headers = {}, timeoutMs = 6000, sessionId, country } = {}) {
        if (!this.isIPcrazeAvailable()) return null;

        // Mode 1: Direct /relay when explicitly requested
        if (this.ipcrazeMode === 'relay') {
            try {
                const relayRes = await this.ipcrazeRelay(targetUrl, {
                    headers,
                    timeoutSec: Math.max(2, Math.min(12, Math.ceil(timeoutMs / 1000))),
                    country,
                    sessionId
                });
                const rawBody = relayRes?.body ?? relayRes?.body_preview;
                if (relayRes?.status_code === 200 && typeof rawBody === 'string' && rawBody.trim()) {
                    const parsed = JSON.parse(rawBody);
                    this.ipcrazeStats.successes += 1;
                    return parsed;
                }
                if (relayRes?.proxy_id && (relayRes?.status_code === 403 || relayRes?.status_code === 429)) {
                    this.ipcrazeEvict(relayRes.proxy_id, `upstream_${relayRes.status_code}_blocked`);
                }
                this.ipcrazeStats.failures += 1;
            } catch {
                this.ipcrazeStats.failures += 1;
            }
            return null;
        }

        // Mode 2: Leased SOCKS5/HTTPS/HTTP proxy tunnel (untruncated full JSON body + instant eviction on failure)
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
                // Fall through to /relay below
            }
        }

        if (lease?.proxy_url) {
            try {
                const res = /^socks[45]:\/\//i.test(lease.proxy_url)
                    ? await this._socksProxyGet(lease.proxy_url, targetUrl, { headers, timeoutMs })
                    : await this._connectProxyGet(lease.proxy_url, targetUrl, { headers, timeoutMs });
                if (res.statusCode === 200) {
                    const parsed = JSON.parse(res.body);
                    this.ipcrazeStats.successes += 1;
                    return parsed;
                }
                this.ipcrazeStats.failures += 1;
                if (res.statusCode === 403 || res.statusCode === 429 || res.statusCode >= 500) {
                    this.ipcrazeEvict(lease.proxy_id, `upstream_${res.statusCode}_blocked`);
                }
            } catch (err) {
                this.ipcrazeStats.failures += 1;
                this.ipcrazeEvict(lease.proxy_id, err?.message?.slice(0, 60) || 'tunnel_error');
            }
        }

        // Secondary IPcraze fallback: single-call POST /relay (handles socks5/elite pool automatically)
        if (this.isIPcrazeAvailable()) {
            try {
                const relayRes = await this.ipcrazeRelay(targetUrl, {
                    headers,
                    maxAttempts: 2,
                    timeoutSec: Math.max(2, Math.min(10, Math.ceil(timeoutMs / 1000))),
                    country,
                    sessionId
                });
                const rawBody = relayRes?.body ?? relayRes?.body_preview;
                if (relayRes?.status_code === 200 && typeof rawBody === 'string' && rawBody.trim()) {
                    const parsed = JSON.parse(rawBody);
                    this.ipcrazeStats.successes += 1;
                    return parsed;
                }
            } catch {
                this.ipcrazeStats.failures += 1;
            }
        }
        return null;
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
    async fetchJson(targetUrl, { headers = {}, timeoutMs = 6000, useProxy = true, sessionId, country, preferProxy } = {}) {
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
        const ipcrazeReady = useProxy && this.isIPcrazeAvailable();
        const ipcrazeFirst = ipcrazeReady && (
            preferProxy === true ||
            this.ipcrazeMode === 'always' ||
            this.ipcrazeMode === 'lease' ||
            this.ipcrazeMode === 'relay' ||
            this.isAntiBotDomain(targetUrl)
        );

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
                ...this.ipcrazeStats
            }
        };
    }
}

const proxyManager = new ProxyManager();

module.exports = proxyManager;
