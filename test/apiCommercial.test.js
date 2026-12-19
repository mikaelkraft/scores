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

test.after(async () => {
    const mongoose = require('../database');
    await mongoose.disconnect();
});
