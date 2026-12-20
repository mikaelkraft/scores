const express = require('express');
const router = express.Router();
const bookingHookService = require('../services/bookingHookService');
const { extractApiKey, optionalApiKeyAuth, requireFeature } = require('../middleware/apiKeyAuth');
const ApiKey = require('../models/apiKey');
const SiteSetting = require('../models/siteSetting');

// In-memory daily quota store for IP addresses & keys (for web demo / free tier protection)
const quotaCache = new Map();

function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return req.socket?.remoteAddress || req.ip || '127.0.0.1';
}

function checkAndConsumeQuota(identifier, limit = 5) {
    const now = Date.now();
    let entry = quotaCache.get(identifier);
    if (!entry || now > entry.resetAt) {
        entry = { count: 0, resetAt: now + (24 * 60 * 60 * 1000) };
        quotaCache.set(identifier, entry);
    }
    if (entry.count >= limit) {
        return {
            allowed: false,
            count: entry.count,
            limit,
            remaining: 0,
            resetHours: Math.ceil((entry.resetAt - now) / (60 * 60 * 1000))
        };
    }
    entry.count += 1;
    return {
        allowed: true,
        count: entry.count,
        limit,
        remaining: limit - entry.count,
        resetHours: Math.ceil((entry.resetAt - now) / (60 * 60 * 1000))
    };
}

/**
 * GET /api/v1/booking/providers
 * Returns supported bookmakers and conversion capability
 */
router.get('/api/v1/booking/providers', (req, res) => {
    const proxyManager = require('../services/proxyManager');
    const proxyStatus = typeof proxyManager.getStatus === 'function' ? proxyManager.getStatus() : {};
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
        status: 'success',
        proxyActive: Boolean(proxyStatus.ipcrazeAvailable || proxyStatus.hasProxies),
        proxyMode: proxyStatus.ipcrazeMode || 'direct',
        providers: bookingHookService.getSupportedBookmakers()
    });
});

/**
 * GET /api/v1/booking/slip/:code
 * Retrieve a previously registered/converted slip by code
 */
router.get('/api/v1/booking/slip/:code', (req, res) => {
    const slip = bookingHookService.getRegisteredSlip(req.params.code);
    if (!slip) return res.status(404).json({ error: 'Booking slip not found or expired.' });
    return res.json({ status: 'success', code: String(req.params.code).toUpperCase(), ...slip });
});

/**
 * GET /api/v1/booking/predictions-redirect
 * Redirects or returns configuration for Norra AI Prediction Bot & engine
 */
router.get('/api/v1/booking/predictions-redirect', (req, res) => {
    const targetUrl = process.env.NORRA_PREDICTION_BOT_URL || 'https://t.me/NorraPredictionBot';
    if (req.query.format === 'json') {
        return res.json({
            status: 'success',
            botName: 'Norra AI Prediction Bot',
            redirectUrl: targetUrl,
            aiPlatformUrl: 'https://mynorra.xyz',
            description: 'Algorithmic betting tips, banker accumulators, and expected goals predictions powered by Norra AI.'
        });
    }
    return res.redirect(302, targetUrl);
});

/**
 * POST /api/v1/booking/generate
 * Hook to book selections and return booking slip
 */
router.post('/api/v1/booking/generate', optionalApiKeyAuth, async (req, res) => {
    if (!requireFeature(req, res, 'bookingCodes', 'Betting code generation')) return;
    try {
        const result = await bookingHookService.generateBookingCode(req.body);
        return res.json(result);
    } catch (err) {
        return res.status(err.statusCode || 400).json({
            error: err.message,
            code: err.code || 'CONVERSION_FAILED',
            proxyUsed: Boolean(err.proxyUsed)
        });
    }
});

/**
 * POST /api/v1/booking/convert
 * Hook to convert code between bookmakers with fair-use tier quota enforcement
 */
router.post('/api/v1/booking/convert', optionalApiKeyAuth, async (req, res) => {
    try {
        const settings = await SiteSetting.getGlobalSettings().catch(() => null);
        if (settings?.bookingSettings?.hookEnabled === false) {
            return res.status(403).json({ error: 'Universal Bet Booking Code Converter is currently disabled by administrator.' });
        }

        const rawKey = extractApiKey(req);
        let tier = 'web_free';
        let quota = null;

        if (rawKey) {
            const keyDoc = req.apiKey || req.apiKeyDoc || await ApiKey.findOne({ key: rawKey, active: true }).lean().catch(() => null);
            if (keyDoc) {
                tier = keyDoc.plan || 'free';
                if (tier === 'pro' || tier === 'whitelabel' || tier === 'enterprise' || tier === 'admin' || tier === 'internal') {
                    quota = { allowed: true, limit: 'unlimited', remaining: 999999 };
                } else if (tier === 'starter') {
                    // Starter tier: 500 conversions / day
                    quota = checkAndConsumeQuota(`key:${rawKey}`, 500);
                } else {
                    // Free Developer API keys do not include Booking Code Conversion (Starter+ feature per PLAN_LIMITS)
                    return res.status(403).json({
                        error: 'Booking code conversion is not included in the free developer plan. Upgrade to Starter ($10/mo) or higher to unlock.',
                        plan: tier,
                        feature: 'bookingCodes',
                        upgradeRequired: true,
                        requiredPlan: 'starter',
                        upgradeUrl: '/pricing',
                        plansUrl: '/api/plans'
                    });
                }
            }
        }

        if (!quota) {
            // Anonymous web visitor: 2 free conversions / day per user IP / and device
            const ip = getClientIp(req);
            const deviceId = req.headers['x-device-id'] || req.headers['x-fingerprint'] || req.cookies?.norra_device_id || '';
            const uaHash = Buffer.from(req.headers['user-agent'] || '').toString('base64').slice(0, 16);

            const ipQuota = checkAndConsumeQuota(`ip:${ip}`, 2);
            let devQuota = null;
            if (deviceId) {
                devQuota = checkAndConsumeQuota(`dev:${deviceId}`, 2);
            } else if (uaHash) {
                devQuota = checkAndConsumeQuota(`dev:${ip}:${uaHash}`, 2);
            }

            if (!ipQuota.allowed) {
                quota = ipQuota;
            } else if (devQuota && !devQuota.allowed) {
                quota = devQuota;
            } else {
                quota = {
                    allowed: true,
                    limit: 2,
                    remaining: Math.min(ipQuota.remaining, devQuota ? devQuota.remaining : ipQuota.remaining),
                    resetHours: ipQuota.resetHours
                };
            }
        }

        if (!quota.allowed) {
            return res.status(429).json({
                status: 'rate_limited',
                error: `Daily conversion limit reached (${quota.limit}/${quota.limit} free daily per IP/device). Upgrade to Starter ($10/mo) for 500 conversions/day or Pro ($29/mo) for unlimited conversions.`,
                quotaLimit: quota.limit,
                quotaRemaining: 0,
                tier,
                resetInHours: quota.resetHours,
                upgradeUrl: '/pricing'
            });
        }

        const result = await bookingHookService.convertBookingCode(req.body);
        result.tier = tier;
        result.quotaLimit = quota.limit;
        result.quotaRemaining = quota.remaining;

        return res.json(result);
    } catch (err) {
        return res.status(err.statusCode || 400).json({
            error: err.message,
            code: err.code || 'CONVERSION_FAILED',
            proxyUsed: Boolean(err.proxyUsed)
        });
    }
});

module.exports = app => {
    app.use(router);
};
