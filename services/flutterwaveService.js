const crypto = require('crypto');
const https = require('https');
const { URL } = require('url');
const { config } = require('../config/env');

class FlutterwaveService {
    constructor() {
        this.reloadConfig();
    }

    reloadConfig() {
        this.secretKey = String(process.env.FLUTTERWAVE_SECRET_KEY || config.FLUTTERWAVE_SECRET_KEY || '').trim();
        this.publicKey = String(process.env.FLUTTERWAVE_PUBLIC_KEY || config.FLUTTERWAVE_PUBLIC_KEY || '').trim();
        this.encryptionKey = String(process.env.FLUTTERWAVE_ENCRYPTION_KEY || config.FLUTTERWAVE_ENCRYPTION_KEY || '').trim();
        this.secretHash = String(
            process.env.FLUTTERWAVE_SECRET_HASH ||
            process.env.FLUTTERWAVE_WEBHOOK_HASH ||
            config.FLUTTERWAVE_SECRET_HASH ||
            ''
        ).trim();
        this.mode = String(process.env.FLUTTERWAVE_MODE || config.FLUTTERWAVE_MODE || 'live').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'live';
        const explicitBase = String(process.env.FLUTTERWAVE_BASE_URL || config.FLUTTERWAVE_BASE_URL || '').trim().replace(/\/+$/, '');
        this.baseUrl = explicitBase || 'https://api.flutterwave.com/v3';
    }

    getMode() {
        this.reloadConfig();
        return this.mode;
    }

    isConfigured() {
        this.reloadConfig();
        return Boolean(this.secretKey && (this.secretKey.startsWith('FLWSECK') || this.secretKey.length >= 20));
    }

    _requestJson(fullUrl, { method = 'GET', payload = null, timeoutMs = 15000 } = {}) {
        return new Promise((resolve, reject) => {
            try {
                const parsed = new URL(fullUrl);
                const bodyStr = payload ? JSON.stringify(payload) : null;
                const req = https.request({
                    hostname: parsed.hostname,
                    port: Number(parsed.port) || 443,
                    path: `${parsed.pathname}${parsed.search}`,
                    method,
                    headers: {
                        Authorization: `Bearer ${this.secretKey}`,
                        'Content-Type': 'application/json',
                        ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {})
                    },
                    timeout: timeoutMs
                }, (res) => {
                    let data = '';
                    res.on('data', chunk => { data += chunk; });
                    res.on('end', () => {
                        try {
                            const parsedBody = JSON.parse(data || '{}');
                            resolve({ statusCode: res.statusCode, body: parsedBody });
                        } catch (e) {
                            reject(new Error(`Failed to parse Flutterwave v3 response (HTTP ${res.statusCode}): ${data.slice(0, 200)}`));
                        }
                    });
                });
                req.on('error', reject);
                req.on('timeout', () => req.destroy(new Error(`Flutterwave v3 request timeout (${timeoutMs}ms)`)));
                if (bodyStr) req.write(bodyStr);
                req.end();
            } catch (err) {
                reject(err);
            }
        });
    }

    async initializePayment({ tx_ref, amount, currency = 'USD', customer, redirect_url, meta }) {
        if (!this.isConfigured()) {
            if (config.isProd) {
                throw new Error('Flutterwave v3 is not configured for production payments (missing FLUTTERWAVE_SECRET_KEY).');
            }
            const sep = String(redirect_url || '').includes('?') ? '&' : '?';
            return {
                status: 'success',
                message: 'Flutterwave sandbox session initialized (Mock Mode)',
                data: {
                    link: `${redirect_url}${sep}status=successful&tx_ref=${encodeURIComponent(tx_ref)}&transaction_id=mock_flw_${Date.now()}`
                }
            };
        }

        const payload = {
            tx_ref,
            amount: Number(Number(amount).toFixed(2)),
            currency: String(currency || 'USD').toUpperCase(),
            redirect_url,
            customer: {
                email: customer.email,
                name: customer.name || customer.email
            },
            customizations: {
                title: 'Scores by Norra AI - API Subscription',
                description: `Payment for ${meta?.plan || 'API'} subscription`,
                logo: 'https://scores.mynorra.xyz/favicon.svg'
            },
            meta: meta || {}
        };

        const { body } = await this._requestJson(`${this.baseUrl}/payments`, {
            method: 'POST',
            payload
        });
        return body;
    }

    /**
     * Flutterwave v3 verification: supports both numeric transaction_id (/transactions/:id/verify)
     * and tx_ref fallback (/transactions/verify_by_reference?tx_ref=...).
     */
    async verifyTransaction(transactionId, txRef = '') {
        if (!this.isConfigured()) {
            if (config.isProd) {
                throw new Error('Flutterwave v3 is not configured for production verification.');
            }
            return {
                status: 'success',
                mock: true,
                data: {
                    status: 'successful',
                    id: transactionId || txRef,
                    tx_ref: txRef || undefined,
                    amount: 49,
                    currency: 'USD'
                }
            };
        }

        const cleanId = String(transactionId || '').trim();
        const cleanRef = String(txRef || '').trim();
        if (cleanId.startsWith('mock_flw_')) {
            throw new Error('Mock transaction references are rejected when live Flutterwave credentials are active.');
        }

        const candidateUrls = [];
        if (cleanId && /^\d{4,32}$/.test(cleanId)) {
            candidateUrls.push(`${this.baseUrl}/transactions/${encodeURIComponent(cleanId)}/verify`);
        }
        const refLookup = cleanRef || (cleanId && /^[A-Za-z0-9_-]{4,100}$/.test(cleanId) ? cleanId : '');
        if (refLookup) {
            candidateUrls.push(`${this.baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(refLookup)}`);
        }

        if (!candidateUrls.length) {
            throw new Error('Missing valid Flutterwave transaction_id or tx_ref.');
        }

        let lastBody = null;
        for (const url of candidateUrls) {
            const { statusCode, body } = await this._requestJson(url, { method: 'GET' });
            lastBody = body;
            if (statusCode >= 200 && statusCode < 300 && body?.status === 'success' && body?.data) {
                return body;
            }
        }
        return lastBody || { status: 'error', message: 'Unable to verify Flutterwave transaction.' };
    }

    /**
     * Timing-safe Flutterwave webhook signature check.
     * Supports v3 `verif-hash` header (against FLUTTERWAVE_SECRET_HASH / FLUTTERWAVE_WEBHOOK_HASH / FLUTTERWAVE_ENCRYPTION_KEY)
     * as well as Base64 HMAC-SHA256 `flutterwave-signature`.
     */
    verifyWebhookSignature(rawBody = '', verifHashHeader = '', hmacSignatureHeader = '') {
        this.reloadConfig();
        const expected = this.secretHash || this.encryptionKey;
        if (!expected) return false;

        if (verifHashHeader) {
            const expectedBuf = Buffer.from(expected, 'utf8');
            const providedBuf = Buffer.from(String(verifHashHeader).trim(), 'utf8');
            if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
                return true;
            }
        }

        if (hmacSignatureHeader && rawBody) {
            const computed = crypto.createHmac('sha256', expected).update(String(rawBody), 'utf8').digest('base64');
            const expectedBuf = Buffer.from(computed, 'utf8');
            const providedBuf = Buffer.from(String(hmacSignatureHeader).trim(), 'utf8');
            if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
                return true;
            }
        }

        return false;
    }
}

module.exports = new FlutterwaveService();
