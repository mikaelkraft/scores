'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const mongoose = require('mongoose');

const SoccerMatch = require('../models/soccerMatch');
const dailyBoardCache = require('../services/dailyBoardCache');
const sportScoreService = require('../services/sportScoreService');
const soccerSync = require('../services/soccerSyncService');
const footballApi = require('../controllers/footballApiController');

const ROOT = path.join(__dirname, '..');

test.after(async () => {
    try {
        await mongoose.disconnect();
    } catch (_) {}
});

test('NPFL 0-0 draw is never turned into a 0-1 away win by uncorroborated timeline events, and authoritative FT 0-0 heals corrupted 0-1', () => {
    dailyBoardCache.clearBoardCache();
    const dateKey = dailyBoardCache.getWatDateKey();
    const kickoff = new Date(Date.now() - 130 * 60 * 1000).toISOString();

    dailyBoardCache.setReadyBoard(dateKey, [
        {
            id: 'ls_npfl_00',
            league: { slug: 'nga.1', name: 'Nigeria Premier Football League' },
            league_slug: 'nga.1',
            date: kickoff,
            status: { state: 'post', clock: 'FT', detail: 'FT', isLive: false, completed: true },
            home: { name: 'Enyimba', score: 0, winner: false },
            away: { name: 'Rivers United', score: 0, winner: false },
            source: { provider: 'livescore', event_id: '1554321', livescore_id: '1554321' }
        }
    ]);

    // Case A: Stray SportScore incident (no explicit Sc) attached to a 0-0 FT summary must NOT override 0-0 to 0-1
    const summaryWithStrayIncident = {
        header: {
            competitions: [{
                date: kickoff,
                status: { state: 'post', completed: true, clock: 'FT', detail: 'FT', type: { state: 'post', completed: true, shortDetail: 'FT' } },
                competitors: [
                    { homeAway: 'home', score: '0', winner: false, team: { displayName: 'Enyimba' } },
                    { homeAway: 'away', score: '0', winner: false, team: { displayName: 'Rivers United' } }
                ]
            }]
        },
        keyEvents: [
            { id: 'ss-inc-0', scoringPlay: true, type: { text: 'Goal' }, text: 'Goal: Old Fixture Player', team: { homeAway: 'away' } }
        ]
    };

    const resA = dailyBoardCache.reconcileSummaryWithBoardAndEvents(summaryWithStrayIncident, {
        boardMatch: dailyBoardCache.findMatchInBoards('ls_npfl_00'),
        lsData: { score: { home: 0, away: 0 }, status: { state: 'post', completed: true, clock: 'FT', detail: 'FT' } }
    });
    assert.equal(resA.reconciled.homeScore, 0);
    assert.equal(resA.reconciled.awayScore, 0);
    assert.equal(summaryWithStrayIncident.header.competitions[0].competitors[0].score, '0');
    assert.equal(summaryWithStrayIncident.header.competitions[0].competitors[1].score, '0');
    assert.equal(summaryWithStrayIncident.header.competitions[0].competitors[1].winner, false);

    // Case B: Authoritative LiveScore FT 0-0 heals a corrupted 0-1 board/summary entry and clears away.winner
    dailyBoardCache.setReadyBoard(dateKey, [
        {
            id: 'ls_npfl_corrupt',
            league: { slug: 'nga.1', name: 'Nigeria Premier Football League' },
            league_slug: 'nga.1',
            date: kickoff,
            status: { state: 'post', clock: 'FT', detail: 'FT', isLive: false, completed: true },
            home: { name: 'Kano Pillars', score: 0, winner: false },
            away: { name: 'Remo Stars', score: 1, winner: true },
            source: { provider: 'livescore', event_id: '1554322', livescore_id: '1554322' }
        }
    ]);

    const patched = dailyBoardCache.patchMatchesInBoards([
        {
            id: 'ls_npfl_corrupt',
            league_slug: 'nga.1',
            date: kickoff,
            status: { state: 'post', clock: 'FT', detail: 'FT', isLive: false, completed: true },
            home: { name: 'Kano Pillars', score: 0 },
            away: { name: 'Remo Stars', score: 0 },
            source: { provider: 'livescore', event_id: '1554322', livescore_id: '1554322' }
        }
    ], { authoritative: true });
    assert.equal(patched, 1);
    const healed = dailyBoardCache.findMatchInBoards('ls_npfl_corrupt');
    assert.equal(healed.home.score, 0);
    assert.equal(healed.away.score, 0);
    assert.equal(healed.home.winner, false);
    assert.equal(healed.away.winner, false);
});

test('SportScore match detail rejects stale past fixtures and reversed-orientation fixtures', () => {
    const today = '2026-12-09T15:00:00.000Z';
    const pastFixture = { home: 'Enyimba', away: 'Rivers United', time: '2026-08-12T15:00:00.000Z' };
    const sameDayForward = { home: 'Enyimba FC', away: 'Rivers United FC', time: '2026-12-09T15:30:00.000Z' };
    const sameDayReversed = { home: 'Rivers United', away: 'Enyimba', time: '2026-12-09T15:30:00.000Z' };

    assert.equal(sportScoreService.isSportScoreMatchDateCompatible(pastFixture, today), false);
    assert.equal(sportScoreService.isSportScoreMatchDateCompatible(sameDayForward, today), true);
    assert.equal(sportScoreService.isSportScoreOrientationCompatible(sameDayForward, 'Enyimba', 'Rivers United'), true);
    assert.equal(sportScoreService.isSportScoreOrientationCompatible(sameDayReversed, 'Enyimba', 'Rivers United'), false);
});

test('SoccerMatch schema preserves source.livescore_id and source.espn_id, and resolveMatchEspnId never treats LiveScore IDs as ESPN IDs', async () => {
    const doc = new SoccerMatch({
        source: {
            provider: 'livescore',
            event_id: '1554999',
            livescore_id: '1554999',
            espn_id: '704123',
            competition_id: 'nga.1',
            uid: 'ls:1554999'
        },
        league_slug: 'nga.1',
        scoreboard_date: '20261209',
        date: new Date('2026-12-09T15:00:00.000Z'),
        name: 'Enyimba vs Rivers United'
    });
    assert.equal(doc.source.livescore_id, '1554999');
    assert.equal(doc.source.espn_id, '704123');

    // Without espn_id and with no date (so DB lookup isn't invoked), a LiveScore 7-digit event_id must NOT be returned as an ESPN ID
    const lsOnlyMatch = {
        source: { provider: 'livescore', event_id: '1554999', uid: 'ls:1554999' },
        league_slug: 'nga.1'
    };
    const resolved = await soccerSync.resolveMatchEspnId(lsOnlyMatch, '1554999');
    assert.equal(resolved, null, 'LiveScore event_id must never be misidentified as an ESPN ID');
});

test('NPFL slug & club matching: enforceCountryOnSlug preserves nga.1 and NPFL abbreviations match cleanly', () => {
    assert.equal(soccerSync.enforceCountryOnSlug('nga.1', 'Nigeria', 'NPFL'), 'nga.1');
    assert.equal(soccerSync.enforceCountryOnSlug('nga.1', 'Nigeria', 'Premier Football League'), 'nga.1');
    assert.equal(soccerSync.enforceCountryOnSlug('nga.1', 'Nigeria', 'Professional Football League'), 'nga.1');

    assert.equal(soccerSync.areTeamNamesMatching('Rivers United FC', 'Rivers Utd'), true);
    assert.equal(soccerSync.areTeamNamesMatching('Plateau United', 'Plateau Utd'), true);
    assert.equal(soccerSync.areTeamNamesMatching('Enugu Rangers', 'Rangers International'), true);
    assert.equal(soccerSync.areTeamNamesMatching('Shooting Stars', '3SC'), true);
    assert.equal(soccerSync.areTeamNamesMatching('Warri Wolves', 'Wolverhampton Wanderers'), false);

    const variants = sportScoreService.generateTeamSlugVariants('Rivers Utd');
    assert.ok(variants.includes('rivers-united-fc'), `Expected rivers-united-fc in ${JSON.stringify(variants)}`);
    assert.ok(variants.includes('rivers-united'), `Expected rivers-united in ${JSON.stringify(variants)}`);
});

test('Barcelona FC (esp.1) is never demoted against Atlético de Madrid / Real Oviedo or collapsed with Barcelona W / B / SC', () => {
    // 1. Tier isolation on backend
    assert.equal(soccerSync.getMatchTier('FC Barcelona', 'Sevilla', 'esp.1'), 'm_s');
    assert.equal(soccerSync.getMatchTier('Barcelona B', 'Villarreal B', 'esp.3'), 'm_y');
    assert.equal(soccerSync.getMatchTier('Barcelona Atlètic', 'Celta Fortuna', 'esp.3'), 'm_y');
    assert.equal(soccerSync.getMatchTier('Barcelona W', 'Sevilla W', 'esp.w.1'), 'w_s');

    // 2. Senior Celta Vigo stays distinct from Celta Fortuna while Celta B === Celta Fortuna
    assert.equal(soccerSync.areTeamNamesMatching('Celta Vigo B', 'RC Celta Fortuna', 'esp.3', 'esp.3'), true);
    assert.equal(soccerSync.areTeamNamesMatching('Celta Vigo', 'Celta Fortuna', 'esp.1', 'esp.3'), false);

    // 3. Dynamic esp.1 roster matches Atlético de Madrid and Real Oviedo cleanly
    soccerSync.updateDynamicLeagueRoster('esp.1', [
        'Barcelona', 'Real Madrid', 'Atletico Madrid', 'Athletic Club', 'Villarreal',
        'Real Betis', 'Real Sociedad', 'Sevilla', 'Valencia', 'Girona',
        'Celta Vigo', 'Osasuna', 'Mallorca', 'Getafe', 'Espanyol',
        'Rayo Vallecano', 'Alaves', 'Levante', 'Elche', 'Real Oviedo'
    ]);
    assert.equal(soccerSync.hasTopFlightClub('esp.1', 'FC Barcelona', 'Atlético de Madrid'), true);
    assert.equal(soccerSync.hasTopFlightClub('esp.1', 'Barcelona', 'Real Oviedo'), true);

    // 4. Frontend signatureFuzzyMatch & deduplicateMatchesList keep Barcelona esp.1 separate from esp.w.1, esp.3, ecu.1
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    // Extract the pure dedup helpers into an isolated sandbox to test real runtime behavior
    const startIdx = appSrc.indexOf('function isGenericClientSlug(');
    const endIdx = appSrc.indexOf('function getEventQualityScore(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate client dedup helpers in public/app.js');

    const snippet = `
        const _cleanTeamNameCache = new Map();
        function cleanTeamNameForDedup(n) { return String(n || '').toLowerCase().replace(/\\b(fc|sc|cf|w)\\b/g, '').replace(/[^a-z0-9]/g, ''); }
        function competitorsFromEvent(ev) { return { home: { team: ev.home || {} }, away: { team: ev.away || {} } }; }
        function teamNamesFuzzyEqual(a, b) {
            if (!a || !b) return false;
            if (a === b) return true;
            const s = a.length <= b.length ? a : b;
            const l = a.length > b.length ? a : b;
            return s.length >= 4 && (l.startsWith(s) || l.includes(s));
        }
        ${appSrc.slice(startIdx, endIdx)}
        module.exports = { signatureFuzzyMatch, getEventMatchTierClient, getEventDedupSignature, areClientSlugsCompatibleForDedup };
    `;
    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(snippet, sandbox);
    const { signatureFuzzyMatch, getEventMatchTierClient, getEventDedupSignature } = sandbox.module.exports;

    const barcaLaLiga = {
        id: 'espn_barca_1',
        date: '2026-12-09T20:00:00Z',
        scoreboardDate: '20261209',
        league: { slug: 'esp.1', name: 'La Liga' },
        home: { displayName: 'FC Barcelona' },
        away: { displayName: 'Sevilla' },
        status: { state: 'pre' }
    };
    const barcaWomen = {
        id: 'espn_barca_w',
        date: '2026-12-09T12:00:00Z',
        scoreboardDate: '20261209',
        league: { slug: 'esp.w.1', name: 'Liga F' },
        home: { displayName: 'Barcelona W' },
        away: { displayName: 'Sevilla W' },
        status: { state: 'post', completed: true }
    };
    const barcaB = {
        id: 'ls_barca_b',
        date: '2026-12-09T16:00:00Z',
        scoreboardDate: '20261209',
        league: { slug: 'esp.3', name: 'Primera Federación' },
        home: { displayName: 'Barcelona Atlètic' },
        away: { displayName: 'Sevilla' },
        status: { state: 'post', completed: true }
    };

    assert.equal(getEventMatchTierClient(barcaLaLiga), 'm_s');
    assert.equal(getEventMatchTierClient(barcaWomen), 'w_s');
    assert.equal(getEventMatchTierClient(barcaB), 'm_y');

    const sigMen = getEventDedupSignature(barcaLaLiga);
    const sigWomen = getEventDedupSignature(barcaWomen);
    const sigB = getEventDedupSignature(barcaB);
    assert.equal(signatureFuzzyMatch(sigMen, sigWomen), false, 'Men La Liga Barcelona must never fuzzy-match Women Liga F Barcelona');
    assert.equal(signatureFuzzyMatch(sigMen, sigB), false, 'Senior La Liga Barcelona must never fuzzy-match Barcelona Atlètic');
});

test('Predictions model exposes Forebet-grade Poisson markets (predictedScore, xG split, O1.5/O3.5)', () => {
    const res = footballApi.computeEnrichedPredictionModel({
        homeAnalytics: { matchesAnalyzed: 8, pointsPerGame: 2.1, winRate: 62.5, goalsScoredAvg: 1.8, goalsConcededAvg: 0.7, bttsRate: 45 },
        awayAnalytics: { matchesAnalyzed: 8, pointsPerGame: 1.1, winRate: 25, goalsScoredAvg: 0.9, goalsConcededAvg: 1.5, bttsRate: 50 },
        homeStanding: { rank: 2, points: 32 },
        awayStanding: { rank: 14, points: 17 },
        h2h: { totalMeetings: 6, homeWins: 4, awayWins: 1, draws: 1, averageGoalsPerMatch: 2.4, bttsPercentage: 50 },
        matchStatus: { state: 'pre' }
    });
    const hints = res.norraAiPredictionHints;
    assert.match(hints.predictedScore, /^\d+-\d+$/);
    assert.ok(Number.isFinite(hints.homeExpectedGoals) && hints.homeExpectedGoals > 0);
    assert.ok(Number.isFinite(hints.awayExpectedGoals) && hints.awayExpectedGoals > 0);
    assert.ok(hints.over15Probability >= 18 && hints.over15Probability <= 99);
    assert.ok(hints.over35Probability >= 4 && hints.over35Probability <= 99);
    assert.ok(hints.over15Probability >= hints.over25Probability);
});

test('Desktop telemetry modal tabs provide scroll arrows, wheel-to-horizontal scroll, desktop scrollbar, and mirrored assets', () => {
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const appV9 = fs.readFileSync(path.join(ROOT, 'public', 'app-v9.js'), 'utf8');
    const androidApp = fs.readFileSync(path.join(ROOT, 'android', 'assets', 'app.js'), 'utf8');
    assert.equal(appJs, appV9, 'public/app-v9.js must mirror public/app.js');
    assert.equal(appJs, androidApp, 'android/assets/app.js must mirror public/app.js');

    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const stylesV9 = fs.readFileSync(path.join(ROOT, 'public', 'styles-v9.css'), 'utf8');
    const androidStyles = fs.readFileSync(path.join(ROOT, 'android', 'assets', 'styles.css'), 'utf8');
    assert.equal(stylesCss, stylesV9, 'public/styles-v9.css must mirror public/styles.css');
    assert.equal(stylesCss, androidStyles, 'android/assets/styles.css must mirror public/styles.css');

    // Desktop modal tab scroll controls & wheel listener
    assert.ok(appJs.includes('drawer-tabs-wrap'), 'public/app.js must wrap .drawer-tabs in .drawer-tabs-wrap');
    assert.ok(appJs.includes('drawer-tabs-nav'), 'public/app.js must render desktop left/right tab scroll buttons');
    assert.ok(appJs.includes("addEventListener('wheel'"), 'public/app.js must support desktop wheel horizontal scrolling on .drawer-tabs');
    assert.match(stylesCss, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)[\s\S]*\.drawer-tabs[\s\S]*scrollbar-width:\s*thin/, 'Desktop fine-pointer CSS must reveal thin scrollbar on .drawer-tabs');

    // Backend safeguards verified in source
    const apiSrc = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    assert.ok(apiSrc.includes("if (canUseDailyBoard && (!league || league === 'all')"), 'Single-league queries must never poison global dailyBoardCache');

    const syncSrc = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    assert.ok(syncSrc.includes('const isMissedPen = inc.IT === 38;'), 'LiveScore IT === 38 must be classified as Missed Penalty, not Goal');
});

test('Timeline parser keeps "First Half begins" at kickoff (0), never at HT (45.99), and orders all half/FT milestones accurately', () => {
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const startIdx = appJs.indexOf('function parseTimelineClockMinute(');
    const endIdx = appJs.indexOf('function normalizeMatchEvent(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate parseTimelineClockMinute in public/app.js');

    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(`${appJs.slice(startIdx, endIdx)}\nmodule.exports = { parseTimelineClockMinute };`, sandbox);
    const { parseTimelineClockMinute } = sandbox.module.exports;

    // "First Half begins." must NEVER be placed at 45.99 (HT)
    assert.equal(parseTimelineClockMinute('', 'First Half begins.'), 0);
    assert.equal(parseTimelineClockMinute("0'", 'First Half begins.'), 0);
    assert.equal(parseTimelineClockMinute('', 'Kickoff'), 0);

    // Half-time / end of 1st half -> 45.99
    assert.equal(parseTimelineClockMinute('', 'First Half ends, Arsenal 0, Chelsea 0.'), 45.99);
    assert.equal(parseTimelineClockMinute('HT', 'Half Time'), 45.99);

    // Second half begins sorts cleanly AFTER First Half ends
    assert.equal(parseTimelineClockMinute('', 'Second Half begins.'), 45.995);
    assert.ok(parseTimelineClockMinute('', 'Second Half begins.') > parseTimelineClockMinute('', 'First Half ends.'));

    // Second Half ends / Match ends -> 999 (FT), NOT 45.99 (HT)
    assert.equal(parseTimelineClockMinute('', 'Second Half ends, Arsenal 1, Chelsea 1.'), 999);
    assert.equal(parseTimelineClockMinute('', 'Match ends, Arsenal 1, Chelsea 1.'), 999);

    // Substring "ht" in player/team names (e.g. Wright, Brighton, right-footed) must NEVER trigger HT (45.99)
    assert.equal(parseTimelineClockMinute('', 'Goal! Haji Wright right footed shot (18\')'), 18);
    assert.equal(parseTimelineClockMinute('', 'Yellow Card: Brighton player'), 0);

    // Distinct playerless milestone events must not fuzzy-collapse into each other
    assert.ok(appJs.includes("if (kind === 'event' && !player && !exPlayer) continue;"), 'Playerless generic milestones must not fuzzy-collapse into each other');
});

test('Leagues are arranged by country with Tier 1 followed immediately by Tier 2, Tier 3, and cups (EPL -> Championship, Brasileirão A -> B)', () => {
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const startIdx = appJs.indexOf('const CLIENT_LEAGUE_PRIORITY = {');
    const endIdx = appJs.indexOf('function enrichLeagueMeta(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate country sorting helpers in public/app.js');

    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(`${appJs.slice(startIdx, endIdx)}\nmodule.exports = { sortLeagueGroupsByCountry, compareWithinCountryLeagues, getCanonicalCountryGroupKey };`, sandbox);
    const { sortLeagueGroupsByCountry } = sandbox.module.exports;

    const input = [
        { league: { slug: 'bra.2', name: 'Brasileirão Série B', country: 'Brazil' }, events: [{}] },
        { league: { slug: 'eng.fa', name: 'FA Cup', country: 'England' }, events: [{}] },
        { league: { slug: 'esp.2', name: 'La Liga 2', country: 'Spain' }, events: [{}] },
        { league: { slug: 'eng.w.1', name: 'Women\'s Super League', country: 'England' }, events: [{}] },
        { league: { slug: 'bra.1', name: 'Brasileirão Série A', country: 'Brazil' }, events: [{}] },
        { league: { slug: 'eng.1', name: 'Premier League', country: 'England' }, events: [{}] },
        { league: { slug: 'esp.1', name: 'La Liga', country: 'Spain' }, events: [{}] },
        { league: { slug: 'eng.2', name: 'Championship', country: 'England' }, events: [{}] },
        { league: { slug: 'eng.3', name: 'League One', country: 'England' }, events: [{}] },
        { league: { slug: 'uefa.champions', name: 'UEFA Champions League', country: 'Europe' }, events: [{}] }
    ];

    const slugs = Array.from(sortLeagueGroupsByCountry(input), g => g.league.slug);
    assert.deepEqual(slugs, [
        'uefa.champions',
        'eng.1', 'eng.2', 'eng.3', 'eng.fa', 'eng.w.1',
        'esp.1', 'esp.2',
        'bra.1', 'bra.2'
    ]);
});

test('User Account Dashboard never exposes the Norra AI infinite master API key in HTML, JS, or /api/account/keys', () => {
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'public', 'account', 'account.js'), 'utf8');
    const accountCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'accountController.js'), 'utf8');

    assert.equal(accountHtml.includes('norra-integration-card'), false, 'Account HTML must not include Norra master key card');
    assert.equal(accountHtml.includes('display-norra-master-key'), false, 'Account HTML must not include master key display element');
    assert.equal(accountHtml.includes('Norra AI Platform Master Key'), false, 'Account HTML must not mention Platform Master Key');
    assert.equal(accountJs.includes('copyMasterApiKey'), false, 'Account JS must not include copyMasterApiKey');
    assert.equal(accountJs.includes('display-norra-master-key'), false, 'Account JS must not populate master key');
    assert.ok(accountCtrl.includes("plan: { $nin: ['internal', 'admin'] }"), 'GET /api/account/keys must exclude internal/admin plans');
    assert.ok(accountCtrl.includes('rateLimitPerMinute: { $gt: 0 }'), 'GET /api/account/keys must exclude infinite (<=0) master keys');
    assert.ok(accountCtrl.includes('return res.json({ keys: sanitizedKeys, norraMasterKey: null })'), 'GET /api/account/keys must never return norraMasterKey');
});
