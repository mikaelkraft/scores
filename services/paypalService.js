const https = require('https');
const { URL } = require('url');
const { config } = require('../config/env');

class PayPalService {
    constructor() {
        this.reloadConfig();
    }

    reloadConfig() {
        this.clientId = String(process.env.PAYPAL_CLIENT_ID || config.PAYPAL_CLIENT_ID || '').trim();
        this.clientSecret = String(process.env.PAYPAL_CLIENT_SECRET || config.PAYPAL_CLIENT_SECRET || '').trim();
        this.mode = String(process.env.PAYPAL_MODE || config.PAYPAL_MODE || 'sandbox').trim().toLowerCase() === 'live' ? 'live' : 'sandbox';
        this.baseUrl = this.mode === 'live'
            ? 'https://api-m.paypal.com'
            : 'https://api-m.sandbox.paypal.com';
    }

    getMode() {
        this.reloadConfig();
        return this.mode;
    }

    isConfigured() {
        this.reloadConfig();
        return Boolean(this.clientId && this.clientSecret);
    }

    async getAccessToken() {
        if (!this.isConfigured()) return null;

        const auth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
        const payload = 'grant_type=client_credentials';

        return new Promise((resolve, reject) => {
            const parsed = new URL(`${this.baseUrl}/v1/oauth2/token`);
            const req = https.request({
                hostname: parsed.hostname,
                port: Number(parsed.port) || 443,
                path: `${parsed.pathname}${parsed.search}`,
                method: 'POST',
                headers: {
                    Authorization: `Basic ${auth}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: 15000
            }, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    try {
                        const parsedBody = JSON.parse(data || '{}');
                        if (res.statusCode < 200 || res.statusCode >= 300 || !parsedBody.access_token) {
                            return reject(new Error(parsedBody.error_description || parsedBody.error || `PayPal OAuth failed (HTTP ${res.statusCode})`));
                        }
                        resolve(parsedBody.access_token);
                    } catch (e) {
                        reject(e);
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('PayPal OAuth timeout')));
            req.write(payload);
            req.end();
        });
    }

    async createOrder({ amount, currency = 'USD', description = 'Norra AI Sports API', returnUrl, cancelUrl }) {
        if (!this.isConfigured()) {
            if (config.isProd) {
                throw new Error('PayPal is not configured for production payments.');
            }
            return {
                id: `mock_pp_order_${Date.now()}`,
                status: 'CREATED',
                approvalUrl: null,
                mock: true
            };
        }

        const token = await this.getAccessToken();
        const payloadObj = {
            intent: 'CAPTURE',
            purchase_units: [{
                description,
                amount: {
                    currency_code: String(currency || 'USD').toUpperCase(),
                    value: Number(amount).toFixed(2)
                }
            }],
            ...(returnUrl ? {
                application_context: {
                    brand_name: 'Scores by Norra AI',
                    user_action: 'PAY_NOW',
                    return_url: returnUrl,
                    cancel_url: cancelUrl || returnUrl
                }
            } : {})
        };
        const payload = JSON.stringify(payloadObj);

        return new Promise((resolve, reject) => {
            const parsed = new URL(`${this.baseUrl}/v2/checkout/orders`);
            const req = https.request({
                hostname: parsed.hostname,
                port: Number(parsed.port) || 443,
                path: `${parsed.pathname}${parsed.search}`,
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: 15000
            }, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    try {
                        const parsedBody = JSON.parse(data || '{}');
                        const approveLink = Array.isArray(parsedBody.links)
                            ? parsedBody.links.find(l => l.rel === 'approve' || l.rel === 'payer-action')?.href || null
                            : null;
                        resolve({ ...parsedBody, approvalUrl: approveLink });
                    } catch (e) {
                        reject(e);
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('PayPal createOrder timeout')));
            req.write(payload);
            req.end();
        });
    }

    async captureOrder(orderId) {
        if (!this.isConfigured()) {
            if (config.isProd) {
                throw new Error('PayPal is not configured for production capture.');
            }
            return {
                id: orderId,
                status: 'COMPLETED',
                mock: true
            };
        }
        if (String(orderId).startsWith('mock_pp_order_')) {
            throw new Error('Mock PayPal order IDs are rejected when live PayPal credentials are active.');
        }

        const token = await this.getAccessToken();
        return new Promise((resolve, reject) => {
            const parsed = new URL(`${this.baseUrl}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`);
            const req = https.request({
                hostname: parsed.hostname,
                port: Number(parsed.port) || 443,
                path: `${parsed.pathname}${parsed.search}`,
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                timeout: 15000
            }, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data || '{}'));
                    } catch (e) {
                        reject(e);
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('PayPal captureOrder timeout')));
            req.end();
        });
    }
}

module.exports = new PayPalService();
