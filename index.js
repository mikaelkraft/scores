// Load environment configuration
const { loadEnvConfig, config } = require('./config/env');
const nodeEnv = loadEnvConfig();
// Board + "today" calendar is WAT — keep process TZ aligned unless operator overrides
if (!process.env.TZ) {
    process.env.TZ = (config && config.SERVER_TIMEZONE) || 'Africa/Lagos';
}

const express = require('express');
const path = require('path');
const fs = require('fs');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');

// Catch unhandled errors
process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err);
    console.error(err.stack);
    // Don't exit in dev
    // if (config.isProd) process.exit(1);
});
process.on('unhandledRejection', (err) => {
    console.error('❌ Unhandled Rejection:', err);
    console.error(err.stack);
    // Don't exit in dev
    // if (config.isProd) process.exit(1);
});

const app = express();
const PORT = config.PORT;

// Trust proxy - MUST be set when behind nginx/reverse proxy
// Fixes: ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
app.set('trust proxy', 1);

// Keep the machine-readable contract available in every environment. The
// interactive Swagger UI remains configurable because it carries more assets.
let swaggerUi, specs;
console.log(`🔍 ENABLE_SWAGGER value: ${config.ENABLE_SWAGGER}`);
try {
    const swagger = require('./swagger');
    specs = swagger.specs;
    if (config.ENABLE_SWAGGER) {
        swaggerUi = swagger.swaggerUi;
    }
    console.log(`✅ OpenAPI loaded: swaggerUi=${!!swaggerUi}, specs=${!!specs}`);
} catch(err) {
    console.error('❌ OpenAPI failed to load:', err.message);
}

// CORS - public read & commercial API endpoints must be reachable from browsers on other origins
const corsOrigins = config.getCorsOrigins();
const publicCorsOptions = {
    origin: corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'x-api-key', 'x-norra-internal-key', 'x-web-client'],
    credentials: false
};
app.use(cors(publicCorsOptions));

// Security middleware
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));

// Compression for faster responses
app.use(compression());

// Short-circuit common vulnerability/CMS/config scanner probes before rate-limiters or controllers
const SCANNER_PROBE_RE = /^\/(?:\.env|\.git|\.aws|\.ssh|\.htaccess|\.htpasswd|wp-login\.php|wp-admin|wp-content|xmlrpc\.php|phpmyadmin|pma|cgi-bin|actuator|vendor\/phpunit)/i;
app.use((req, res, next) => {
    if (SCANNER_PROBE_RE.test(req.path || '')) {
        return res.status(404).end();
    }
    next();
});

// Rate limiting - configurable per environment
const { extractApiKey, isMasterAdminKey } = require('./middleware/apiKeyAuth');

const shouldSkipRateLimit = (req) => {
    const rawKey = extractApiKey(req);
    if (isMasterAdminKey(rawKey)) return true;
    // Commercial API v1 requests carrying an API key are rate-limited per-tier inside
    // optionalApiKeyAuth / requireApiKey so Pro (1,500/m) and Whitelabel (5,000/m)
    // are not prematurely throttled by the global anonymous IP limiter.
    if (rawKey && req.path.startsWith('/api/v1/')) return true;
    return false;
};

const rateLimitKeyGenerator = (req) => {
    // Azure / proxies sometimes yield "ip:port" which express-rate-limit rejects
    const raw = String(req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
        .split(',')[0]
        .trim();
    const host = raw.replace(/^\[|\]$/g, '');
    // Strip :port for IPv4; keep IPv6 as-is when bracketed
    if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(host)) return host.split(':')[0];
    return host || 'unknown';
};
const baseLimiter = rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW,
    max: config.RATE_LIMIT_MAX,
    message: {
        error: 'Too many requests, please try again later.',
        retryAfter: `${Math.ceil(config.RATE_LIMIT_WINDOW / 1000)} seconds`
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: rateLimitKeyGenerator,
    skip: shouldSkipRateLimit
});
const publicGetLimiter = rateLimit({
    windowMs: config.PUBLIC_RATE_LIMIT_WINDOW,
    max: config.PUBLIC_RATE_LIMIT_MAX,
    message: {
        error: 'Too many requests from this IP, please try again later.',
        retryAfter: `${Math.ceil(config.PUBLIC_RATE_LIMIT_WINDOW / 1000)} seconds`
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: rateLimitKeyGenerator,
    skip: shouldSkipRateLimit
});
const authSensitiveLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: {
        error: 'Too many authentication or checkout attempts. Please try again in 15 minutes.',
        retryAfter: '15 minutes'
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: rateLimitKeyGenerator,
    skip: (req) => isMasterAdminKey(extractApiKey(req))
});
app.use((req, res, next) => {
    if (req.path.startsWith('/get')) {
        return publicGetLimiter(req, res, next);
    }

    return baseLimiter(req, res, next);
});
app.use(['/api/account/login', '/api/account/register', '/api/account/forgot-password', '/api/account/reset-password', '/api/admin/login', '/api/payments'], authSensitiveLimiter);

// Logging
app.use(morgan(':date[iso] :method :url :status :res[content-length] - :response-time ms', {
    skip: (req, res) => config.isProd && res.statusCode < 400
}));

if (config.LOG_LEVEL === 'debug') {
    // Request logger - useful locally, too noisy under production traffic
    app.use((req, res, next) => {
        const start = Date.now();
        console.log(`📥 ${req.method} ${req.url} from ${req.ip}`);
        
        res.on('finish', () => {
            const duration = Date.now() - start;
            const statusIcon = res.statusCode >= 400 ? '❌' : '✅';
            console.log(`${statusIcon} ${req.method} ${req.url} → ${res.statusCode} (${duration}ms)`);
        });
        
        next();
    });
}

console.log(`🌍 Environment: ${config.NODE_ENV}`);
console.log(`📊 Rate Limit: ${config.RATE_LIMIT_MAX} req/${config.RATE_LIMIT_WINDOW}ms`);
console.log(`📊 Public /get Rate Limit: ${config.PUBLIC_RATE_LIMIT_MAX} req/${config.PUBLIC_RATE_LIMIT_WINDOW}ms`);
console.log(`🔗 CORS Origin: ${typeof corsOrigins === 'string' ? corsOrigins : corsOrigins.join(', ')}`);

app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '10kb' }));

// Strip MongoDB/NoSQL operator keys ($gt, $ne, $where, dotted paths) from user input
function stripNoSqlOperators(val, depth = 0) {
    if (!val || typeof val !== 'object' || depth > 6) return;
    if (Array.isArray(val)) {
        for (const item of val) stripNoSqlOperators(item, depth + 1);
        return;
    }
    for (const key of Object.keys(val)) {
        if (key.startsWith('$') || key.includes('.')) {
            delete val[key];
        } else {
            stripNoSqlOperators(val[key], depth + 1);
        }
    }
}
app.use((req, res, next) => {
    stripNoSqlOperators(req.body);
    stripNoSqlOperators(req.query);
    stripNoSqlOperators(req.params);
    next();
});

// JSON and health endpoints are useful to clients but should not compete with
// the human-facing league pages in search results.
app.use(['/get', '/health', '/api/health', '/openapi.json', '/service-info.json'], (req, res, next) => {
    const requestPath = req.originalUrl.split('?')[0];
    const discoveryResource = ['/openapi.json', '/service-info.json', '/get/soccer/meta'].includes(requestPath);
    res.set('X-Robots-Tag', discoveryResource ? 'noindex' : 'noindex, nofollow');
    next();
});

// The HTML file is a server-rendering template, not a public static asset.
app.get('/assets/index.html', (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    return res.status(404).type('text/plain').send('Not found');
});

// Uploaded custom favicon (Admin Branding) wins over static defaults
let cachedFaviconUrl = { url: '', ts: 0 };
async function resolveCustomFavicon(req, res, next) {
    try {
        if (Date.now() - cachedFaviconUrl.ts > 60000) {
            const SiteSetting = require('./models/siteSetting');
            const doc = await SiteSetting.findOne().select('faviconUrl headerLogoUrl').lean().catch(() => null);
            const url = String(doc?.faviconUrl || '').trim()
                || String(doc?.headerLogoUrl || '').trim();
            cachedFaviconUrl = { url, ts: Date.now() };
        }
        if (cachedFaviconUrl.url && !cachedFaviconUrl.url.startsWith(req.path)) {
            res.set('Cache-Control', 'public, max-age=300');
            return res.redirect(302, cachedFaviconUrl.url);
        }
    } catch (_) {}
    return next();
}
app.get(['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], resolveCustomFavicon);

// Crawlers, browsers and social scrapers expect these at the site root (fallback after custom branding).
const ROOT_ASSETS = {
    '/sw.js': 'sw.js',
    '/favicon.ico': 'favicon.ico',
    '/favicon.svg': 'favicon.svg',
    '/apple-touch-icon.png': 'apple-touch-icon.png',
    '/apple-touch-icon-precomposed.png': 'apple-touch-icon.png',
    '/og-image.png': 'og-image.png',
    '/robots.txt': 'robots.txt'
};
for (const [route, file] of Object.entries(ROOT_ASSETS)) {
    app.get(route, (req, res) => {
        res.set('Cache-Control', config.isProd ? 'public, max-age=604800' : 'no-store');
        return res.sendFile(path.join(__dirname, 'public', file));
    });
}

// Icons referenced as /assets/icons/* (files live in public/assets/icons and public/icons)
app.use('/assets/icons', express.static(path.join(__dirname, 'public', 'assets', 'icons'), {
    maxAge: config.isProd ? '7d' : 0
}));
app.use('/icons', express.static(path.join(__dirname, 'public', 'icons'), {
    maxAge: config.isProd ? '7d' : 0
}));
app.use('/assets', express.static(path.join(__dirname, 'public'), {
    index: false,
    maxAge: 0,
    setHeaders: (res, filePath) => {
        const normalized = String(filePath || '').replace(/\\/g, '/');
        if (normalized.includes('/public/crests/')) {
            res.set('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (normalized.endsWith('.js') || normalized.endsWith('.css')) {
            res.set('Cache-Control', 'public, max-age=0, must-revalidate');
        }
    }
}));

app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads'), {
    maxAge: config.isProd ? '30d' : 0,
    setHeaders: (res) => {
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    }
}));

const { sendBrandedHtmlFile } = require('./services/htmlBrandingInjector');

// Commercial Pricing Page
app.get(['/pricing', '/pricing/'], (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'pricing', 'index.html'));
});

// Developer Documentation Portal
app.get(['/docs', '/docs/'], (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'docs', 'index.html'));
});

// Customer Account Portal
app.get(['/account', '/account/'], (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'account', 'index.html'));
});

// Admin Dashboard
app.get(['/admin', '/admin/'], (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'admin', 'index.html'));
});

// Real White-Label Live Scores Embed & Drop-In JS Widget SDK (cross-origin embeddable)
app.get(['/embed', '/embed/', '/embed/scores', '/embed/scores/'], (req, res) => {
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    return res.sendFile(path.join(__dirname, 'public', 'embed', 'index.html'));
});

app.get('/widget.js', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.sendFile(path.join(__dirname, 'public', 'widget.js'));
});

// Legal Pages (Terms & Privacy)
app.get('/terms', (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'terms.html'));
});

app.get('/privacy', (req, res) => {
    return sendBrandedHtmlFile(res, path.join(__dirname, 'public', 'privacy.html'));
});

// Standalone APK and Android App Package Download
// Mount dynamic handler BEFORE static /download so Admin's custom apkUrl redirect takes precedence.
app.get(['/download/norrascore.apk', '/downloads/norrascore.apk', '/download/app.apk', '/download', '/downloads'], async (req, res) => {
    try {
        const SiteSetting = require('./models/siteSetting');
        const settings = await SiteSetting.getGlobalSettings().catch(() => null);
        const customUrl = settings?.appSettings?.apkUrl || process.env.APK_DOWNLOAD_URL;
        if (customUrl && /^https?:\/\//i.test(customUrl)) {
            return res.redirect(customUrl);
        }

        const apkPath = path.join(__dirname, 'public', 'download', 'norrascore.apk');
        if (fs.existsSync(apkPath) && fs.statSync(apkPath).size > 10000) {
            res.setHeader('Content-Type', 'application/vnd.android.package-archive');
            res.setHeader('Content-Disposition', 'attachment; filename="norrascore.apk"');
            return res.sendFile(apkPath);
        }

        return res.status(200).type('text/html; charset=utf-8').send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Install NorraScore App</title>
    <style>
        body { background:#0a1226; color:#f8fafc; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:20px; box-sizing:border-box; }
        .card { background:#111d38; border:1px solid rgba(255,255,255,0.1); border-radius:14px; padding:28px 24px; text-align:center; max-width:440px; width:100%; box-shadow:0 10px 25px rgba(0,0,0,0.5); }
        .btn { display:inline-block; background:#2563eb; color:#fff; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:700; font-size:14px; margin-top:16px; }
        .btn:hover { background:#1d4ed8; }
    </style>
</head>
<body>
    <div class="card">
        <div style="font-size:36px; margin-bottom:12px;">📱</div>
        <h3 style="margin:0 0 10px; font-size:18px;">Install Official NorraScore App</h3>
        <p style="font-size:13px; color:#94a3b8; line-height:1.5; margin:0 0 16px;">The standalone APK package URL can be configured directly in the Admin Console. You can also install the full instant app on your phone with offline cache and sub-second live match alerts right now!</p>
        <a class="btn" href="/?install=pwa">⚡ Launch &amp; Add to Home Screen</a>
    </div>
</body>
</html>`);
    } catch (err) {
        console.error('❌ Error in APK download endpoint:', err);
        return res.status(500).type('text/plain').send('Download error');
    }
});

app.use('/download', express.static(path.join(__dirname, 'public', 'download'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
            res.set('Content-Disposition', 'attachment; filename="norrascore.apk"');
        }
    }
}));

// OpenAPI is a bounded discovery document for API clients and answer engines.
if (specs) {
    app.get('/openapi.json', (req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        return res.json(specs);
    });
}

// Swagger Documentation
if (swaggerUi && specs) {
    app.use('/api-docs', (req, res, next) => {
        res.set('Cache-Control', 'no-store, max-age=0');
        next();
    }, swaggerUi.serve, swaggerUi.setup(null, {
        customCss: '.swagger-ui .topbar { display: none }',
        customSiteTitle: 'Norra AI Live Football Scores API Documentation',
        swaggerOptions: {
            url: '/openapi.json',
            displayRequestDuration: true,
            persistAuthorization: false
        }
    }));
    console.log('📚 Swagger UI available at /api-docs');
} else {
    console.log('⚠️ Swagger NOT mounted! swaggerUi:', !!swaggerUi, 'specs:', !!specs);
}

function computeAppReleaseInfo() {
    const crypto = require('crypto');
    const pkgVersion = require('./package.json').version;
    const hash = crypto.createHash('sha256');
    hash.update(pkgVersion);
    const envCommit = process.env.RELEASE_ID || process.env.SCM_COMMIT_ID || process.env.WEBSITE_COMMIT_HASH || '';
    if (envCommit) hash.update(String(envCommit));

    let latestMtimeMs = 0;
    const assetPaths = [
        path.join(__dirname, 'public', 'app.js'),
        path.join(__dirname, 'public', 'styles.css'),
        path.join(__dirname, 'public', 'index.html'),
        path.join(__dirname, 'public', 'sw.js')
    ];
    for (const filePath of assetPaths) {
        try {
            const stat = fs.statSync(filePath);
            latestMtimeMs = Math.max(latestMtimeMs, stat.mtimeMs);
            hash.update(fs.readFileSync(filePath));
        } catch {}
    }

    let apkReleaseId = null;
    let apkSizeBytes = 0;
    const apkPath = path.join(__dirname, 'public', 'download', 'norrascore.apk');
    try {
        const apkStat = fs.statSync(apkPath);
        apkSizeBytes = apkStat.size;
        latestMtimeMs = Math.max(latestMtimeMs, apkStat.mtimeMs);
        const apkHash = crypto.createHash('sha256').update(fs.readFileSync(apkPath)).digest('hex').slice(0, 12);
        apkReleaseId = apkHash;
        hash.update(apkHash);
    } catch {}

    return {
        version: pkgVersion,
        releaseId: hash.digest('hex').slice(0, 12),
        apkReleaseId,
        apkUrl: '/download/norrascore.apk',
        apkSizeBytes,
        message: 'A new NorraScore update with fixes and improvements is available.',
        updatedAt: new Date(latestMtimeMs || Date.now()).toISOString()
    };
}

let cachedAppReleaseInfo = null;
function getAppReleaseInfo() {
    if (!cachedAppReleaseInfo) {
        cachedAppReleaseInfo = computeAppReleaseInfo();
    }
    return cachedAppReleaseInfo;
}

app.get('/api/app-version', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    return res.json(getAppReleaseInfo());
});

app.get('/service-info.json', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
        name: 'Norra AI Live Football Scores & Commercial Sports API',
        version: require('./package.json').version,
        canonicalSite: config.PUBLIC_SITE_URL || 'https://scores.mynorra.xyz',
        dataSource: 'MongoDB',
        upstreamCalls: false,
        access: { price: 'freemium', apiKeyRequired: false, plans: '/api/plans', rateLimited: true },
        documentation: '/api-docs/',
        openapi: '/openapi.json',
        aiGuide: '/ai-data-guide.md',
        llms: '/llms.txt',
        llmsFull: '/llms-full.txt',
        coverage: '/get/soccer/meta',
        limitations: [
            'Values are stored snapshots and are not guaranteed to be real time.',
            'Missing data must not be inferred.',
            'This service does not provide video streaming or claim official league status.'
        ],
        attribution: {
            sourceCodeLicense: 'ISC',
            dataLicense: 'No separate football-data license is asserted.',
            preferredCitation: 'Link to the canonical match, club or competition page.'
        },
        endpoints: {
            leagues: '/get/soccer/leagues',
            scoreboard: '/get/soccer/{league}/scoreboard',
            clubs: '/get/soccer/{league}/clubs',
            standings: '/get/soccer/{league}/standings',
            matchSummary: '/get/soccer/{league}/summary?event={eventId}'
        }
    });
});

app.get('/ai-data-guide.md', (req, res) => {
    res.type('text/markdown');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.sendFile(path.join(__dirname, 'AI-DATA-GUIDE.md'));
});

app.get('/business-context.md', (req, res) => {
    res.type('text/markdown');
    res.set('Cache-Control', 'public, max-age=300');
    return res.sendFile(path.join(__dirname, 'BUSINESS-CONTEXT.md'));
});

require('./controllers/index')(app);

app.use((req, res, next) => {
    console.log(`⚠️ 404 Not Found: ${req.method} ${req.url} from ${req.ip}`);
    const erro = new Error('Route not found');
    erro.status = 404;
    next(erro);
});

app.use((error, req, res, next) => {
    console.error(`❌ Error ${error.status || 500}: ${error.message} | ${req.method} ${req.url}`);
    if (error.stack) console.error(error.stack);
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('Cache-Control', 'no-store');
    res.status(error.status || 500);
    return res.send({
        error: {
            message: error.message
        }
    })
});

const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server started on port ${PORT}`);
    // Slowloris / reverse-proxy idle-timeout hardening
    server.headersTimeout = 15000;
    server.requestTimeout = 30000;
    server.keepAliveTimeout = 65000;

    // Immediately register MongoDB 'connected' hook so Admin-saved IPcraze & Gateway env settings hydrate at t=0
    try {
        const { attachRuntimeSettingsHydration } = require('./services/runtimeSettingsService');
        attachRuntimeSettingsHydration();
    } catch (_) {}

    // Seed / Ensure Norra AI Master Admin Key exists in database
    const ApiKey = require('./models/apiKey');
    setTimeout(async () => {
        try {
            const masterKey = config.NORRA_INTERNAL_API_KEY || 'norra_live_master_internal_access_2026';
            await ApiKey.updateOne(
                { key: masterKey },
                {
                    $set: {
                        name: 'Norra AI Prediction Engine (Master Admin Key)',
                        email: 'admin@mynorra.xyz',
                        plan: 'admin',
                        rateLimitPerMinute: 0,
                        isAdFree: true,
                        active: true
                    }
                },
                { upsert: true }
            );
            console.log('🔑 Norra AI Master Admin API Key active and ready for decoupled sync.');
        } catch (e) {
            console.warn('Notice seeding master key:', e.message);
        }
    }, 2000);

    // Auto-sync live scores and world leagues in background (kickoff-aware + WAT UTC+1 daily schedule)
    const { syncAllLeagues, syncLiveScoreboards, syncLiveScoreInPlay, syncInGameStats, cleanupStuckMatchesAndPurgeNcaa, pruneOldTelemetryStorage, refreshDynamicLeagueRostersFromDb } = require('./services/soccerSyncService');
    const dailyBoardCache = require('./services/dailyBoardCache');

    // Initial live scoreboard and in-play ingestion on boot (5 seconds after server is accepting traffic)
    setTimeout(async () => {
        try {
            // Hydrate Admin-configured IPcraze Proxy & Payment Gateway settings from MongoDB on every connect/reconnect
            const { attachRuntimeSettingsHydration, hydrateRuntimeSettingsFromDb } = require('./services/runtimeSettingsService');
            attachRuntimeSettingsHydration();
            await hydrateRuntimeSettingsFromDb().catch(() => {});

            if (typeof refreshDynamicLeagueRostersFromDb === 'function') {
                await refreshDynamicLeagueRostersFromDb().catch(() => {});
            }
            await Promise.allSettled([
                syncLiveScoreboards(),
                syncLiveScoreInPlay()
            ]);
            console.log('⚡ [LiveSync] Initial live scoreboard ingestion complete.');

            // Immediate priority sync for African premier competitions and key regional leagues
            const { syncLeague, TARGET_LEAGUES } = require('./services/soccerSyncService');
            const prioritySlugs = ['nga.1', 'gha.1', 'ken.1', 'tza.1', 'egy.1', 'rsa.1', 'por.2', 'mex.w.1', 'esp.w.1'];
            const priorityDefs = prioritySlugs.map(s => TARGET_LEAGUES.find(l => l.slug === s)).filter(Boolean);
            Promise.allSettled(priorityDefs.map(l => syncLeague(l))).catch(() => {});
        } catch (e) {
            console.warn('Initial live sync notice:', e.message);
        }
    }, 5000);

    // Run database cleanup and auto-finalize in background 20 seconds after boot
    setTimeout(() => {
        if (typeof cleanupStuckMatchesAndPurgeNcaa === 'function') {
            cleanupStuckMatchesAndPurgeNcaa().catch(e => console.warn('Cleanup notice:', e.message));
        }
    }, 20000);

    // Kickoff-aware in-play scoreboard refresh: runs every 60s during active match windows, backs off to 5m when idle
    let lastIdlePollAt = 0;
    let liveSyncInFlight = false;
    const liveScoreInterval = setInterval(() => {
        if (liveSyncInFlight) return;
        const nowMs = Date.now();
        const isActiveWindow = dailyBoardCache.hasActiveMatchWindow(nowMs);
        if (!isActiveWindow && (nowMs - lastIdlePollAt < 5 * 60 * 1000)) {
            return;
        }
        if (!isActiveWindow) lastIdlePollAt = nowMs;

        liveSyncInFlight = true;
        Promise.allSettled([
            syncLiveScoreboards(),
            syncLiveScoreInPlay()
        ]).then(() => {
            return isActiveWindow ? syncInGameStats({ limit: 20, onlyLive: true }) : null;
        }).catch(e => {
            console.warn('Live infeed sync notice:', e.message);
        }).finally(() => {
            liveSyncInFlight = false;
        });
    }, 60 * 1000);
    if (liveScoreInterval && typeof liveScoreInterval.unref === 'function') {
        liveScoreInterval.unref();
    }

    // Scheduled WAT (UTC+1) daily fixture board discovery: 00:05 WAT (rollover), 09:00 WAT (morning additions), 14:00 WAT (afternoon check)
    function scheduleNextWatDailySync() {
        const { delayMs, label } = dailyBoardCache.getNextWatSyncDelayMs(Date.now());
        const timer = setTimeout(async () => {
            try {
                console.log(`🗓️ [DailySync ${label}] Refreshing full-day fixtures & render-ready board...`);
                dailyBoardCache.clearBoardCache();
                await Promise.allSettled([
                    syncLiveScoreboards(),
                    syncAllLeagues(),
                    syncInGameStats({ limit: 60, onlyLive: false })
                ]);
            } catch (e) {
                console.warn(`[DailySync ${label}] notice:`, e.message);
            } finally {
                scheduleNextWatDailySync();
            }
        }, delayMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
    }
    scheduleNextWatDailySync();

    // Initial deep league schedules sync after 60 seconds of server uptime
    const initialDeepTimer = setTimeout(() => {
        syncAllLeagues().catch(e => console.warn('[LiveSync] Background league sync notice:', e.message));
    }, 60 * 1000);
    if (initialDeepTimer && typeof initialDeepTimer.unref === 'function') initialDeepTimer.unref();

    // Daily procedural Atlas storage hygiene (preserves scores, stats, key_events, H2H & Norra AI training feeds)
    let dailyPruneInterval = null;
    if (typeof pruneOldTelemetryStorage === 'function') {
        const initialPruneTimer = setTimeout(() => {
            pruneOldTelemetryStorage().catch(() => {});
        }, 10 * 60 * 1000);
        if (initialPruneTimer && typeof initialPruneTimer.unref === 'function') initialPruneTimer.unref();

        dailyPruneInterval = setInterval(() => {
            pruneOldTelemetryStorage().catch(() => {});
        }, 24 * 60 * 60 * 1000);
        if (dailyPruneInterval && typeof dailyPruneInterval.unref === 'function') dailyPruneInterval.unref();
    }

    // Graceful shutdown: flush buffered ApiKey usage, clear timers, close HTTP & MongoDB cleanly
    let shuttingDown = false;
    async function gracefulShutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`🛑 Received ${signal}. Shutting down gracefully...`);
        clearInterval(liveScoreInterval);
        if (dailyPruneInterval) clearInterval(dailyPruneInterval);
        try {
            const { flushApiKeyUsage } = require('./middleware/apiKeyAuth');
            await flushApiKeyUsage();
        } catch (_) {}
        try {
            server.close(() => {});
        } catch (_) {}
        try {
            const mongoose = require('mongoose');
            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }
        } catch (_) {}
        process.exit(0);
    }
    process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.once('SIGINT', () => gracefulShutdown('SIGINT'));
});

module.exports = app;

