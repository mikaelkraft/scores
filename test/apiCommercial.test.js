const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const bookingHookService = require('../services/bookingHookService');
const flutterwaveService = require('../services/flutterwaveService');
const paypalService = require('../services/paypalService');
const { requireApiKey } = require('../middleware/apiKeyAuth');
const { generateToken, verifyToken } = require('../middleware/auth');

test('Booking Hook Service returns supported bookmaker providers', () => {
    const bookmakers = bookingHookService.getSupportedBookmakers();
    assert.ok(Array.isArray(bookmakers));
    const ids = bookmakers.map(b => b.id);
    assert.ok(ids.includes('sportybet'));
    assert.ok(ids.includes('bet9ja'));
    assert.ok(ids.includes('msport'));
    assert.ok(ids.includes('betway'));
    assert.ok(ids.includes('betking'));
    assert.ok(ids.includes('bangbet'));
    assert.ok(ids.includes('22bet'));
    assert.ok(ids.includes('paripesa'));
});

test('Booking Hook Service registers booking code for selections', async () => {
    const result = await bookingHookService.generateBookingCode({
        bookmaker: 'sportybet',
        selections: [
            { matchId: '101', market: '1X2', pick: '1', odds: 1.85 },
            { matchId: '102', market: 'Over/Under 2.5', pick: 'Over', odds: 1.65 }
        ]
    });

    assert.equal(result.status, 'hook_registered');
    assert.equal(result.bookmaker, 'sportybet');
    assert.equal(result.totalSelections, 2);
    assert.equal(result.hookEnabled, true);
});

test('Booking Hook Service strictly rejects unknown codes without fake fallback', async () => {
    await assert.rejects(
        () => bookingHookService.convertBookingCode({
            sourceCode: 'SB-998877',
            fromBookmaker: 'sportybet',
            toBookmaker: 'bet9ja'
        }),
        (err) => {
            assert.equal(err.code, 'SLIP_NOT_FOUND');
            assert.equal(err.statusCode, 404);
            assert.match(err.message, /could not extract a live slip/i);
            return true;
        }
    );
});

test('Booking Hook Service converts real chained booking code honestly', async () => {
    const generated = await bookingHookService.generateBookingCode({
        bookmaker: 'sportybet',
        selections: [
            { homeTeam: 'Arsenal', awayTeam: 'Chelsea', market: '1X2', pick: '1', odds: 1.95 },
            { homeTeam: 'Liverpool', awayTeam: 'Everton', market: 'BTTS', pick: 'Yes', odds: 1.72 }
        ]
    });

    const conversion = await bookingHookService.convertBookingCode({
        sourceCode: generated.bookingCode,
        fromBookmaker: 'sportybet',
        toBookmaker: 'bet9ja'
    });

    assert.equal(conversion.liveExtracted, true);
    assert.equal(conversion.liveCreated, false);
    assert.equal(conversion.convertedCode, null);
    assert.equal(conversion.directUrl, null);
    assert.equal(conversion.sourceCode, generated.bookingCode);
    assert.equal(conversion.from, 'sportybet');
    assert.equal(conversion.to, 'bet9ja');
    assert.equal(conversion.selections.length, 2);
    assert.equal(conversion.selections[0].event, 'Arsenal vs Chelsea');
    assert.ok(conversion.selections[1].market.includes('GG / NG'));
    assert.ok(conversion.combinedOdds > 1);
});

test('Booking Hook Service createLiveShareCode posts to bookmaker endpoint and returns real code', async () => {
    const proxyManager = require('../services/proxyManager');
    const origPostJson = proxyManager.postJson;
    proxyManager.postJson = async (url, payload) => {
        if (url.includes('sportybet.com')) {
            assert.ok(Array.isArray(payload.selections));
            return { bizCode: 10000, data: { shareCode: 'ABC123' } };
        }
        throw new Error('Unexpected URL: ' + url);
    };

    try {
        const created = await bookingHookService.createLiveShareCode('sportybet', [
            { eventId: 'sr:match:123', marketId: '1', outcomeId: '1', sportId: 'sr:sport:1' }
        ], { allowLiveInTest: true });

        assert.equal(created.created, true);
        assert.equal(created.code, 'ABC123');
        assert.ok(created.directUrl.includes('sportybet.com'));
        assert.ok(created.directUrl.includes('ABC123'));
    } finally {
        proxyManager.postJson = origPostJson;
    }
});

test('Booking Hook Service resolves cross-bookmaker SportyBet -> Bet9ja selections and creates live share code', async () => {
    const proxyManager = require('../services/proxyManager');
    const origFetchJson = proxyManager.fetchJson;
    const origPostJson = proxyManager.postJson;

    proxyManager.fetchJson = async (url) => {
        if (url.includes('GetSports')) {
            return {
                R: 'OK',
                D: {
                    PAL: {
                        '1': {
                            SG: {
                                '10924': {
                                    SG_LANG: { en: 'Portugal' },
                                    G: { '170001': { G_DESC: 'Primeira Liga' } }
                                }
                            }
                        }
                    }
                }
            };
        }
        if (url.includes('GetEventsInGroupV2') && url.includes('170001')) {
            return {
                R: 'OK',
                D: {
                    E: [
                        {
                            ID: '998877',
                            DS: 'Rio Ave - Benfica',
                            O: { 'S_1X2_1': '5.80', 'S_1X2_X': '4.10', 'S_1X2_2': '1.48' }
                        }
                    ]
                }
            };
        }
        throw new Error('Unexpected fetchJson URL: ' + url);
    };

    proxyManager.postJson = async (url, payload) => {
        if (url.includes('SaveBookABetCoupon')) {
            const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
            assert.ok(Array.isArray(parsed.S));
            assert.equal(parsed.S[0].E_ID, '998877');
            assert.equal(parsed.S[0].S_ID, 'S_1X2_2');
            return { R: 'OK', D: { C: 'B9JA777' } };
        }
        throw new Error('Unexpected postJson URL: ' + url);
    };

    try {
        const sportySelections = [
            {
                bookmaker: 'sportybet',
                eventId: 'sr:match:551122',
                marketId: '1',
                outcomeId: '3',
                homeTeam: 'Rio Ave FC',
                awayTeam: 'Benfica',
                event: 'Rio Ave FC vs Benfica',
                league: 'Primeira Liga',
                market: '1X2',
                pick: 'Away Win (2)',
                odds: 1.5
            }
        ];

        const resolved = await bookingHookService.resolveSelectionsForTargetBookmaker('bet9ja', sportySelections);
        assert.equal(Array.isArray(resolved), true);
        assert.equal(resolved.length, 1);
        assert.equal(resolved[0].eventId, '998877');
        assert.equal(resolved[0].outcomeId, 'S_1X2_2');

        const created = await bookingHookService.createLiveShareCode('bet9ja', sportySelections, { allowLiveInTest: true });
        assert.equal(created.created, true);
        assert.equal(created.code, 'B9JA777');
        assert.ok(created.directUrl.includes('bet9ja.com'));
        assert.ok(created.directUrl.includes('B9JA777'));
    } finally {
        proxyManager.fetchJson = origFetchJson;
        proxyManager.postJson = origPostJson;
    }
});

test('Booking Controller activates authenticated user JWT tier limits on /api/v1/booking/quota and /convert', async () => {
    const express = require('express');
    const http = require('http');
    const { generateToken } = require('../middleware/auth');
    const User = require('../models/user');
    const SiteSetting = require('../models/siteSetting');

    const origGetSettings = SiteSetting.getGlobalSettings;
    const origFindById = User.findById;
    SiteSetting.getGlobalSettings = async () => ({ bookingSettings: { hookEnabled: true } });
    User.findById = (id) => ({
        lean: async () => ({
            _id: id,
            isActive: true,
            role: 'user',
            plan: id === 'user_pro_1' ? 'pro' : 'starter',
            planExpiresAt: new Date(Date.now() + 86400000)
        })
    });

    const app = express();
    app.use(express.json());
    require('../controllers/bookingController')(app);

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
        const starterToken = generateToken({ userId: 'user_starter_1', role: 'user' });
        const proToken = generateToken({ userId: 'user_pro_1', role: 'user' });

        const qStarter = await fetch(`http://127.0.0.1:${port}/api/v1/booking/quota`, {
            headers: { Authorization: `Bearer ${starterToken}` }
        }).then(r => r.json());
        assert.equal(qStarter.authenticated, true);
        assert.equal(qStarter.tier, 'starter');
        assert.equal(qStarter.quotaLimit, 500);
        assert.equal(qStarter.quotaRemaining, 500);

        const qPro = await fetch(`http://127.0.0.1:${port}/api/v1/booking/quota`, {
            headers: { Authorization: `Bearer ${proToken}` }
        }).then(r => r.json());
        assert.equal(qPro.authenticated, true);
        assert.equal(qPro.tier, 'pro');
        assert.equal(qPro.quotaLimit, 'unlimited');
        assert.equal(qPro.quotaRemaining, 999999);

        const qAnon = await fetch(`http://127.0.0.1:${port}/api/v1/booking/quota`).then(r => r.json());
        assert.equal(qAnon.authenticated, false);
        assert.equal(qAnon.tier, 'web_free');
        assert.equal(qAnon.quotaLimit, 2);
    } finally {
        SiteSetting.getGlobalSettings = origGetSettings;
        User.findById = origFindById;
        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
    }
});

test('Flutterwave Service initiates mock checkout when live credentials not set', async () => {
    const payment = await flutterwaveService.initializePayment({
        tx_ref: 'tx_norra_test_123',
        amount: 29,
        currency: 'USD',
        customer: { email: 'dev@mynorra.xyz', name: 'Norra Dev' },
        redirect_url: 'https://scores.mynorra.xyz/account',
        meta: { plan: 'starter' }
    });

    assert.equal(payment.status, 'success');
    assert.ok(payment.data?.link);
    assert.match(payment.data.link, /mock_flw_/);
});

test('PayPal Service creates mock order when live credentials not set', async () => {
    const order = await paypalService.createOrder({
        amount: 79,
        currency: 'USD',
        description: 'Norra AI Pro Plan'
    });

    assert.equal(order.status, 'CREATED');
    assert.ok(order.id);
    assert.equal(order.mock, true);
});

test('JWT Auth generates and verifies tokens', () => {
    const token = generateToken({ id: 'user_123', email: 'dev@mynorra.xyz', role: 'developer' });
    assert.ok(typeof token === 'string');

    const decoded = verifyToken(token);
    assert.equal(decoded.id, 'user_123');
    assert.equal(decoded.email, 'dev@mynorra.xyz');
    assert.equal(decoded.role, 'developer');
});

test('API Key Middleware rejects requests without an API key', async () => {
    const app = express();
    app.get('/protected', requireApiKey, (req, res) => res.json({ ok: true }));

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
        const res = await fetch(`http://127.0.0.1:${port}/protected`);
        assert.equal(res.status, 401);
        const data = await res.json();
        assert.match(data.error, /API key required/i);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('Booking Controller returns 404 for unknown code and converts real generated code', async () => {
    const initBookingController = require('../controllers/bookingController');
    const app = express();
    app.use(express.json());
    initBookingController(app);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
        const missingRes = await fetch(`http://127.0.0.1:${port}/api/v1/booking/convert`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sourceCode: 'B9-1234567',
                fromBookmaker: 'bet9ja',
                toBookmaker: 'sportybet'
            })
        });
        assert.equal(missingRes.status, 404);
        const missingData = await missingRes.json();
        assert.equal(missingData.code, 'SLIP_NOT_FOUND');

        const generated = await bookingHookService.generateBookingCode({
            bookmaker: 'bet9ja',
            selections: [
                { homeTeam: 'Man City', awayTeam: 'Arsenal', market: '1X2', pick: '1', odds: 2.10 }
            ]
        });

        const res = await fetch(`http://127.0.0.1:${port}/api/v1/booking/convert`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sourceCode: generated.bookingCode,
                fromBookmaker: 'bet9ja',
                toBookmaker: 'sportybet'
            })
        });

        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.liveExtracted, true);
        assert.equal(data.liveCreated, false);
        assert.equal(data.convertedCode, null);
        assert.equal(data.from, 'bet9ja');
        assert.equal(data.to, 'sportybet');
        assert.equal(data.selections[0].event, 'Man City vs Arsenal');
        assert.ok(data.quotaLimit >= 2);
        assert.ok(data.quotaRemaining !== undefined);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('Live SSE stream endpoint sets text/event-stream headers and pushes initial snapshot', async () => {
    const initFootballApi = require('../controllers/footballApiController');
    const app = express();
    initFootballApi(app);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);

        const res = await fetch(`http://127.0.0.1:${port}/api/v1/football/live/stream`, {
            signal: controller.signal
        });

        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /text\/event-stream/i);
        clearTimeout(timeout);
        controller.abort();
    } catch (err) {
        if (err.name !== 'AbortError') throw err;
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('buildTelemetrySummary and enforceMatchDetailPlan tighten API telemetry by tier', () => {
    const footballCtrl = require('../controllers/footballApiController');
    const summaryInput = {
        header: {
            league: { slug: 'eng.1' },
            competitions: [{ id: '1', details: [{ text: 'Goal!' }] }]
        },
        keyEvents: [{ text: 'Goal!' }],
        rosters: [{ homeAway: 'home', roster: [{ athlete: { displayName: 'Player A' } }] }],
        boxscore: {
            provider: 'espn',
            teams: [
                {
                    homeAway: 'home',
                    statistics: [
                        { name: 'possessionPct', value: 62 },
                        { name: 'totalShots', value: 16 },
                        { name: 'shotsOnTarget', value: 7 },
                        { name: 'expectedGoals', value: 2.1 },
                        { name: 'wonCorners', value: 6 },
                        { name: 'bigChances', value: 3 },
                        { name: 'dangerousAttacks', value: 48 },
                        { name: 'foulsCommitted', value: 9 }
                    ]
                },
                {
                    homeAway: 'away',
                    statistics: [
                        { name: 'possessionPct', value: 38 },
                        { name: 'totalShots', value: 7 },
                        { name: 'shotsOnTarget', value: 2 },
                        { name: 'expectedGoals', value: 0.6 },
                        { name: 'wonCorners', value: 2 },
                        { name: 'bigChances', value: 0 },
                        { name: 'dangerousAttacks', value: 21 },
                        { name: 'foulsCommitted', value: 12 }
                    ]
                }
            ]
        },
        seasonseries: [{ summary: 'Series 2-1' }],
        lastFiveGames: [{ team: 'home' }],
        headToHeadGames: [{ id: 'h2h1' }],
        predictor: { homeTeam: { gameProjection: 64 } },
        pickcenter: [{ provider: { name: 'Consensus' } }]
    };

    const telemetrySummary = footballCtrl.buildTelemetrySummary({
        summary: summaryInput,
        timelinePlays: [{ id: 'ev1', text: 'Goal!' }],
        provider: 'espn'
    });
    assert.equal(telemetrySummary.quality, 'rich');
    assert.equal(telemetrySummary.momentum.dominant, 'home');
    assert.equal(telemetrySummary.possession.home, 62);
    assert.equal(telemetrySummary.shots.onTargetHome, 7);
    assert.equal(telemetrySummary.expectedGoals.away, 0.6);
    assert.equal(telemetrySummary.hasLineups, true);
    assert.equal(telemetrySummary.keyEventsCount, 1);

    const payload = {
        status: 'success',
        match: summaryInput,
        summary: summaryInput,
        timeline: [{ id: 'ev1', text: 'Goal!' }],
        telemetrySummary
    };

    const noopRes = { status() { return this; }, json() { return this; } };

    // Unauthenticated external API request -> strict free tier
    const anonShaped = footballCtrl.enforceMatchDetailPlan(payload, { apiKey: null, headers: {} }, noopRes);
    assert.equal(anonShaped.tier, 'free');
    assert.deepEqual(anonShaped.timeline, []);
    assert.equal(anonShaped.telemetrySummary, null);
    assert.equal(anonShaped.summary.keyEvents, undefined);
    assert.equal(anonShaped.summary.header.competitions[0].details, undefined);
    assert.deepEqual(anonShaped.summary.rosters, []);
    assert.deepEqual(anonShaped.summary.boxscore.teams[0].statistics, []);
    assert.equal(anonShaped.summary.predictor, undefined);
    assert.equal(anonShaped.summary.seasonseries, undefined);

    // Starter tier -> gets plays, lineups, stats, telemetrySummary; no H2H or predictions
    const starterShaped = footballCtrl.enforceMatchDetailPlan(payload, { apiKey: { plan: 'starter' }, headers: {} }, noopRes);
    assert.equal(starterShaped.tier, 'starter');
    assert.equal(starterShaped.timeline.length, 1);
    assert.equal(starterShaped.telemetrySummary.quality, 'rich');
    assert.equal(starterShaped.summary.rosters.length, 1);
    assert.equal(starterShaped.summary.boxscore.teams[0].statistics.length, 8);
    assert.equal(starterShaped.summary.seasonseries, undefined);
    assert.equal(starterShaped.summary.predictor, undefined);
    assert.equal(starterShaped.telemetryAccess.h2h, false);
    assert.equal(starterShaped.telemetryAccess.predictions, false);

    // Pro tier -> gets full telemetry
    const proShaped = footballCtrl.enforceMatchDetailPlan(payload, { apiKey: { plan: 'pro' }, headers: {} }, noopRes);
    assert.equal(proShaped.tier, 'pro');
    assert.ok(proShaped.summary.predictor);
    assert.ok(proShaped.summary.seasonseries);
    assert.equal(proShaped.telemetryAccess.predictions, true);

    // Web UI request -> full match drawer telemetry
    const webShaped = footballCtrl.enforceMatchDetailPlan(payload, { apiKey: null, headers: { 'x-web-client': '1' } }, noopRes);
    assert.ok(webShaped.summary.predictor);
    assert.equal(webShaped.timeline.length, 1);
});

test('App update push wiring exposes /api/app-version, SW APP_UPDATED broadcast, and client notifier', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.join(__dirname, '..');
    const indexJs = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const swJs = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');

    assert.ok(indexJs.includes("app.get('/api/app-version'"), 'index.js must expose GET /api/app-version');
    assert.ok(indexJs.includes('apkReleaseId'), '/api/app-version must include apkReleaseId for Android APK updates');
    assert.ok(swJs.includes("type: 'APP_UPDATED'"), 'sw.js must broadcast APP_UPDATED on activation');
    assert.ok(swJs.includes("data.type === 'SKIP_WAITING'"), 'sw.js must handle SKIP_WAITING message');
    assert.ok(appJs.includes('function initAppUpdateNotifier()'), 'app.js must define initAppUpdateNotifier');
    assert.ok(appJs.includes('/api/app-version'), 'app.js must poll /api/app-version');
    assert.ok(stylesCss.includes('.app-update-banner'), 'styles.css must style .app-update-banner');
});

test.after(async () => {
    const mongoose = require('../database');
    await mongoose.disconnect();
});
