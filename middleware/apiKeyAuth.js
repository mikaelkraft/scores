const ApiKey = require('../models/apiKey');
const { config } = require('../config/env');

/** Plan catalogue used for defaults + free-tier league lock */
const PLAN_LIMITS = {
    free: {
        rateLimitPerMinute: 120,
        isAdFree: false,
        allowedLeagues: ['eng.1', 'esp.1', 'nga.1'],
        features: {
            liveScores: true,
            fixtures: true,
            standings: true,
            matchSummary: true,
            playByPlay: false,
            h2h: false,
            predictions: false,
            teamNews: false,
            clubIntelligence: false,
            marketValues: false,
            bookingCodes: false,
            trainingData: false,
            lineups: false,
            stats: false,
            historicalDays: 7,
            crestProxy: true,
            webhooks: false,
            customDomain: false
        }
    },
    starter: {
        rateLimitPerMinute: 500,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true,
            fixtures: true,
            standings: true,
            matchSummary: true,
            playByPlay: true,
            h2h: false,
            predictions: false,
            teamNews: true,
            clubIntelligence: false,
            marketValues: false,
            bookingCodes: true,
            trainingData: false,
            lineups: true,
            stats: true,
            historicalDays: 30,
            crestProxy: true,
            webhooks: false,
            customDomain: false
        }
    },
    pro: {
        rateLimitPerMinute: 1500,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true,
            fixtures: true,
            standings: true,
            matchSummary: true,
            playByPlay: true,
            h2h: true,
            predictions: true,
            teamNews: true,
            clubIntelligence: true,
            marketValues: true,
            bookingCodes: true,
            trainingData: true,
            lineups: true,
            stats: true,
            historicalDays: 365,
            crestProxy: true,
            webhooks: false,
            customDomain: false
        }
    },
    whitelabel: {
        rateLimitPerMinute: 5000,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true,
            fixtures: true,
            standings: true,
            matchSummary: true,
            playByPlay: true,
            h2h: true,
            predictions: true,
            teamNews: true,
            clubIntelligence: true,
            marketValues: true,
            bookingCodes: true,
            trainingData: true,
            lineups: true,
            stats: true,
            historicalDays: 3650,
            crestProxy: true,
            customDomain: true,
            webhooks: true
        }
    },
    enterprise: {
        rateLimitPerMinute: 5000,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true,
            fixtures: true,
            standings: true,
            matchSummary: true,
            playByPlay: true,
            h2h: true,
            predictions: true,
            teamNews: true,
            clubIntelligence: true,
            marketValues: true,
            bookingCodes: true,
            trainingData: true,
            lineups: true,
            stats: true,
            historicalDays: 3650,
            crestProxy: true,
            customDomain: true,
            webhooks: true
        }
    },
    admin: {
        rateLimitPerMinute: 0,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true, fixtures: true, standings: true, matchSummary: true,
            playByPlay: true, h2h: true, predictions: true, bookingCodes: true,
            teamNews: true, clubIntelligence: true, marketValues: true,
            trainingData: true, lineups: true, stats: true,
            historicalDays: 36500, crestProxy: true, customDomain: true, webhooks: true
        }
    },
    internal: {
        rateLimitPerMinute: 0,
        isAdFree: true,
        allowedLeagues: null,
        features: {
            liveScores: true, fixtures: true, standings: true, matchSummary: true,
            playByPlay: true, h2h: true, predictions: true, bookingCodes: true,
            teamNews: true, clubIntelligence: true, marketValues: true,
            trainingData: true, lineups: true, stats: true,
            historicalDays: 36500, crestProxy: true, customDomain: true, webhooks: true
        }
    }
};

function getPlanConfig(keyDoc) {
    if (!keyDoc) return PLAN_LIMITS.free;
    if (keyDoc.plan === 'admin' || keyDoc.plan === 'internal') return PLAN_LIMITS.admin;
    return PLAN_LIMITS[keyDoc.plan] || PLAN_LIMITS.free;
}

function getAllowedLeaguesForKey(keyDoc) {
    if (!keyDoc) return PLAN_LIMITS.free.allowedLeagues;
    if (keyDoc.plan === 'admin' || keyDoc.plan === 'internal') return null;
    if (Array.isArray(keyDoc.allowedLeagues) && keyDoc.allowedLeagues.length > 0) {
        return keyDoc.allowedLeagues;
    }
    return getPlanConfig(keyDoc).allowedLeagues; // null = unrestricted
}

function assertLeagueAccess(keyDoc, leagueSlug) {
    if (keyDoc?.plan === 'admin' || keyDoc?.plan === 'internal') return true;
    const allowed = getAllowedLeaguesForKey(keyDoc);
    if (!allowed) return true;
    if (!leagueSlug || leagueSlug === 'all') return false;
    return allowed.includes(String(leagueSlug).toLowerCase());
}

/** Returns true if the key's plan includes the named feature */
function hasFeature(keyDoc, featureName) {
    // Admin / Internal master keys have master bypass for ALL features
    if (keyDoc?.plan === 'admin' || keyDoc?.plan === 'internal') return true;
    // Unauthenticated public reads: treat as free (limited)
    const features = getPlanConfig(keyDoc).features || PLAN_LIMITS.free.features;
    return Boolean(features[featureName]);
}

/**
 * Detect whether the request originates from the application's own web UI
 * (e.g. browser user navigating the match drawer on scores.mynorra.xyz).
 */
function isWebClientRequest(req) {
    if (!req || !req.headers) return false;
    // Explicit header sent by internal frontend fetchJson
    if (req.headers['x-web-client'] === '1' || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return true;
    }
    // Sec-Fetch-Site: same-origin or same-site
    const sfs = req.headers['sec-fetch-site'];
    if (sfs === 'same-origin' || sfs === 'same-site') {
        return true;
    }
    // Matching Host and Referer/Origin
    const host = req.headers['host'];
    const referer = req.headers['referer'] || req.headers['origin'];
    if (host && referer) {
        try {
            const refUrl = new URL(referer);
            if (refUrl.host === host || host.includes(refUrl.host) || refUrl.host.includes(host)) {
                return true;
            }
        } catch {}
    }
    return false;
}

/**
 * Enforce a feature gate. Sends 403 and returns false when blocked.
 * When keyDoc is null (public), free-tier rules apply for gated premium features.
 */
function requireFeature(req, res, featureName, label) {
    const keyDoc = req.apiKey || null;
    // Master Admin / Internal keys always pass
    if (keyDoc?.plan === 'admin' || keyDoc?.plan === 'internal') return true;

    // Web UI visitors always have access to match drawer telemetry (H2H, predictions, play-by-play)
    if (isWebClientRequest(req) && ['h2h', 'predictions', 'playByPlay', 'matchSummary'].includes(featureName)) {
        return true;
    }

    // Public (no key) may use basic free features only
    if (!keyDoc && ['h2h', 'predictions', 'bookingCodes', 'playByPlay', 'trainingData', 'webhooks'].includes(featureName)) {
        res.status(401).json({
            error: `${label || featureName} requires an API key on Starter or higher.`,
            upgradeUrl: '/pricing',
            plansUrl: '/api/plans'
        });
        return false;
    }
    if (!hasFeature(keyDoc, featureName)) {
        const plan = keyDoc?.plan || 'free';
        res.status(403).json({
            error: `${label || featureName} is not included in the ${plan} plan. Upgrade to unlock.`,
            plan,
            feature: featureName,
            upgradeUrl: '/pricing',
            plansUrl: '/api/plans'
        });
        return false;
    }
    return true;
}


// In-memory cache for fast key validation and minimal DB round-trips
const keyCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

// Simple per-minute sliding window rate limiter per API key
const requestCounters = new Map();

// Batched ApiKey usage buffer (flushed via bulkWrite every 30s to save Atlas M0 write IOPS)
const usageBuffer = new Map();
const USAGE_FLUSH_INTERVAL_MS = 30 * 1000;

function recordApiKeyUsage(keyId) {
    if (!keyId || keyId === 'norra_master_internal_key') return;
    const idStr = String(keyId);
    const existing = usageBuffer.get(idStr);
    if (existing) {
        existing.count += 1;
        existing.lastUsedAt = new Date();
    } else {
        usageBuffer.set(idStr, { id: keyId, count: 1, lastUsedAt: new Date() });
    }
}

async function flushApiKeyUsage() {
    if (usageBuffer.size === 0) return 0;
    const entries = Array.from(usageBuffer.values());
    usageBuffer.clear();
    const ops = entries.map((entry) => ({
        updateOne: {
            filter: { _id: entry.id },
            update: {
                $inc: { totalRequests: entry.count },
                $set: { lastUsedAt: entry.lastUsedAt }
            }
        }
    }));
    try {
        await ApiKey.bulkWrite(ops, { ordered: false });
        return ops.length;
    } catch (_) {
        return 0;
    }
}

const usageFlushTimer = setInterval(() => {
    flushApiKeyUsage().catch(() => {});
}, USAGE_FLUSH_INTERVAL_MS);
if (usageFlushTimer && typeof usageFlushTimer.unref === 'function') {
    usageFlushTimer.unref();
}

function isMasterAdminKey(rawKey) {
    if (!rawKey) return false;
    const cleanKey = String(rawKey).trim();
    const configuredMaster = process.env.NORRA_INTERNAL_API_KEY || (config?.isProd ? '' : config?.NORRA_INTERNAL_API_KEY);
    const cronToken = process.env.CRON_TOKEN;
    const cronSecret = process.env.CRON_SECRET;

    if (configuredMaster && cleanKey === configuredMaster) return true;
    if (cronToken && cleanKey === cronToken) return true;
    if (cronSecret && cleanKey === cronSecret) return true;

    // Never allow hardcoded fallback master/cron keys in production
    if (config?.isProd) return false;

    return cleanKey === 'norra_live_master_internal_access_2026' ||
           cleanKey === 'norra_master_admin_internal_sync' ||
           cleanKey === 'norra_cron_secret_token_2026';
}

function extractApiKey(req) {
    if (req.headers['x-api-key']) {
        return String(req.headers['x-api-key']).trim();
    }
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer norra_')) {
        return authHeader.substring(7).trim();
    }
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7).trim();
        if (token.startsWith('norra_') || token.includes('internal') || token.includes('admin') || isMasterAdminKey(token)) {
            return token;
        }
    }
    if (req.headers['x-norra-internal-key']) {
        return String(req.headers['x-norra-internal-key']).trim();
    }
    if (req.query && req.query.api_key) {
        return String(req.query.api_key).trim();
    }
    return null;
}

async function resolveApiKey(rawKey) {
    if (!rawKey) return null;

    // Check if this is the Norra Master Internal Key (Norra AI Sports Predictor access)
    if (isMasterAdminKey(rawKey)) {
        return {
            _id: 'norra_master_internal_key',
            key: rawKey,
            name: 'Norra AI Prediction Engine (Master Internal Access)',
            email: 'admin@mynorra.xyz',
            plan: 'internal',
            rateLimitPerMinute: 0, // 0 = unlimited
            isAdFree: true,
            active: true,
            allowedLeagues: null,
            features: {
                liveScores: true, fixtures: true, standings: true, matchSummary: true,
                playByPlay: true, h2h: true, predictions: true, bookingCodes: true,
                trainingData: true, lineups: true, stats: true,
                historicalDays: 36500, crestProxy: true, customDomain: true, webhooks: true
            }
        };
    }

    const cached = keyCache.get(rawKey);
    const now = Date.now();
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
        return cached.keyDoc;
    }

    try {
        const keyDoc = await ApiKey.findOne({ key: rawKey, active: true }).lean();
        if (keyDoc) {
            if (keyDoc.expiresAt && new Date(keyDoc.expiresAt).getTime() < now) {
                return null;
            }
            // Internal master and admin plans always have unlimited rate limits and unrestricted leagues
            if (keyDoc.plan === 'internal' || keyDoc.plan === 'admin') {
                keyDoc.rateLimitPerMinute = 0;
                keyDoc.allowedLeagues = null;
            }
            keyCache.set(rawKey, { keyDoc, timestamp: now });
            return keyDoc;
        }
    } catch (err) {
        console.error('Error querying API key:', err.message);
    }
    return null;
}

function checkRateLimit(key, maxLimit) {
    // If limit is 0 or negative, it signifies unlimited tier (admin/internal)
    if (!maxLimit || maxLimit <= 0 || maxLimit >= 50000) {
        return { allowed: true, remaining: 999999 };
    }

    const now = Date.now();
    const windowStart = now - 60000; // 1 minute
    let record = requestCounters.get(key);

    if (!record || record.resetAt < now) {
        record = { count: 1, resetAt: now + 60000 };
        requestCounters.set(key, record);
        return { allowed: true, remaining: maxLimit - 1 };
    }

    record.count += 1;
    if (record.count > maxLimit) {
        return { allowed: false, remaining: 0 };
    }
    return { allowed: true, remaining: maxLimit - record.count };
}

// Optional auth: Checks if an API key was provided without blocking if missing
async function optionalApiKeyAuth(req, res, next) {
    const rawKey = extractApiKey(req);
    if (!rawKey) {
        req.isAdFree = false;
        return next();
    }

    const keyDoc = await resolveApiKey(rawKey);
    if (keyDoc) {
        const isUnlimited = keyDoc.plan === 'admin' || keyDoc.plan === 'internal' || !keyDoc.rateLimitPerMinute || keyDoc.rateLimitPerMinute <= 0;
        const limit = isUnlimited ? 0 : (keyDoc.rateLimitPerMinute || 120);
        const { allowed, remaining } = checkRateLimit(keyDoc.key, limit);
        res.set('X-RateLimit-Limit', isUnlimited ? 'unlimited' : String(limit));
        res.set('X-RateLimit-Remaining', isUnlimited ? '999999' : String(Math.max(0, remaining)));
        if (!allowed && !isUnlimited) {
            return res.status(429).json({
                error: 'Rate limit exceeded for this API key tier. Please upgrade for higher throughput.',
                limit,
                retryAfter: '60 seconds',
                upgradeUrl: '/pricing'
            });
        }

        req.apiKey = keyDoc;
        req.isAdFree = Boolean(keyDoc.isAdFree);

        // Buffer usage increment in memory (flushed via bulkWrite every 30s)
        recordApiKeyUsage(keyDoc._id);
    } else {
        req.isAdFree = false;
    }
    return next();
}

// Strict auth: Requires a valid active API key
async function requireApiKey(req, res, next) {
    const rawKey = extractApiKey(req);
    if (!rawKey) {
        return res.status(401).json({
            error: 'API key required. Provide via x-api-key header or ?api_key= parameter.',
            plansUrl: '/api/plans'
        });
    }

    const keyDoc = await resolveApiKey(rawKey);
    if (!keyDoc) {
        return res.status(403).json({
            error: 'Invalid or expired API key.',
            plansUrl: '/api/plans'
        });
    }

    // Rate limiting check
    const isUnlimited = keyDoc.plan === 'admin' || keyDoc.plan === 'internal' || !keyDoc.rateLimitPerMinute || keyDoc.rateLimitPerMinute <= 0;
    const limit = isUnlimited ? 0 : (keyDoc.rateLimitPerMinute || 120);
    const { allowed, remaining } = checkRateLimit(keyDoc.key, limit);
    res.set('X-RateLimit-Limit', isUnlimited ? 'unlimited' : String(limit));
    res.set('X-RateLimit-Remaining', isUnlimited ? '999999' : String(Math.max(0, remaining)));

    if (!allowed && !isUnlimited) {
        return res.status(429).json({
            error: 'Rate limit exceeded for this API key tier. Please upgrade for higher throughput.',
            limit,
            retryAfter: '60 seconds',
            upgradeUrl: '/api/plans'
        });
    }

    req.apiKey = keyDoc;
    req.isAdFree = true; // Admin/internal or paying tiers get ad-free

    // Buffer usage increment in memory (flushed via bulkWrite every 30s)
    recordApiKeyUsage(keyDoc._id);

    return next();
}

module.exports = {
    extractApiKey,
    isMasterAdminKey,
    optionalApiKeyAuth,
    requireApiKey,
    keyCache,
    usageBuffer,
    recordApiKeyUsage,
    flushApiKeyUsage,
    PLAN_LIMITS,
    getPlanConfig,
    getAllowedLeaguesForKey,
    assertLeagueAccess,
    hasFeature,
    requireFeature,
    isWebClientRequest
};
