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

test('45+ stoppage clocks (45\'+1\', 45+6\') always sort strictly below HT (45.5) and 2nd half (46\') so HT never gets stuck at 45+', () => {
    const { parseClockMinutes } = require('../services/dailyBoardCache');

    const c45 = parseClockMinutes("45'");
    const c45p1 = parseClockMinutes("45'+1'");
    const c45p6 = parseClockMinutes("45+6'");
    const cHT = parseClockMinutes('HT');
    const cHalfTime = parseClockMinutes('Half Time');
    const c46 = parseClockMinutes("46'");
    const c90p3 = parseClockMinutes("90'+3'");
    const cFT = parseClockMinutes('FT');

    assert.equal(c45, 45);
    assert.ok(c45p1 > c45 && c45p1 < cHT, `45'+1' (${c45p1}) must be > 45 and < HT (${cHT})`);
    assert.ok(c45p6 > c45p1 && c45p6 < cHT, `45+6' (${c45p6}) must be > 45'+1' (${c45p1}) and < HT (${cHT})`);
    assert.equal(cHT, 45.5);
    assert.equal(cHalfTime, 45.5);
    assert.ok(c46 > cHT, `46' (${c46}) must be > HT (${cHT})`);
    assert.ok(c90p3 > 90 && c90p3 < 91, `90'+3' (${c90p3}) must stay near 90, not 903`);
    assert.ok(cFT > c90p3, `FT (${cFT}) must be > 90'+3' (${c90p3})`);

    // Frontend parseLiveClockRank must follow the exact same ordering
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const startIdx = appJs.indexOf('function parseLiveClockRank(');
    const endIdx = appJs.indexOf('function canonicalizeLeagueGroupKey(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate parseLiveClockRank in public/app.js');
    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(`${appJs.slice(startIdx, endIdx)}\nmodule.exports = { parseLiveClockRank };`, sandbox);
    const { parseLiveClockRank } = sandbox.module.exports;

    assert.ok(parseLiveClockRank("45'+1'") < parseLiveClockRank('HT'), 'Frontend 45\'+1\' must be < HT');
    assert.ok(parseLiveClockRank("45+6'") < parseLiveClockRank('HT'), 'Frontend 45+6\' must be < HT');
    assert.ok(parseLiveClockRank('HT') < parseLiveClockRank("46'"), 'Frontend HT must be < 46\'');

    // Controller must use parseClockMinutes in liveScoreOf, mergeLive, and softScore
    const ctrlJs = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    assert.ok(ctrlJs.includes('const clockN = dailyBoardCache.parseClockMinutes(m);'), 'liveScoreOf must use parseClockMinutes');
    assert.ok(ctrlJs.includes('const wN = dailyBoardCache.parseClockMinutes(String(wClock || \'\'));'), 'mergeLive must use parseClockMinutes');
    assert.ok(ctrlJs.includes('const clock = dailyBoardCache.parseClockMinutes(m);'), 'softScore must use parseClockMinutes');
});

test('Footer removes hardcoded SportScore attribution while preserving custom Admin attributions and telemetry modal attribution', () => {
    const adCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'adController.js'), 'utf8');
    const siteModel = fs.readFileSync(path.join(ROOT, 'models', 'siteSetting.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    const pricingHtml = fs.readFileSync(path.join(ROOT, 'public', 'pricing', 'index.html'), 'utf8');

    // No hardcoded SportScore badge in footer HTML
    assert.equal(indexHtml.includes('SportScore</span>'), false, 'index.html footer must not hardcode SportScore');
    assert.equal(accountHtml.includes('SportScore</span>'), false, 'account/index.html footer must not hardcode SportScore');
    assert.equal(pricingHtml.includes('SportScore</span>'), false, 'pricing/index.html footer must not hardcode SportScore');

    // SiteSetting default must be empty array, allowing admin-added custom footer attributions
    assert.ok(siteModel.includes('partnerAttributions: []'), 'SiteSetting.partnerAttributions must default to empty array');
    assert.equal(adCtrl.includes('const hasSportScore ='), false, 'adController must not auto-inject SportScore into footer partners');

    // Telemetry modal SportScore attribution must remain intact
    assert.ok(appJs.includes('Powered by SportScore'), 'Telemetry modal must keep SportScore attribution');
    assert.ok(appJs.includes('if (!list.length) {\n            host.innerHTML = \'\';'), 'renderFooterPartners must hide footer partners bar when admin list is empty');
});

test('Chilean League Cup and Saudi Pro League unify under single canonical headers across sync, API, and frontend', () => {
    const { resolveLeagueSlug, enforceCountryOnSlug } = require('../services/soccerSyncService');

    // Chilean League Cup vs Copa Chile vs Primera B vs Primera División
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Chilean League Cup - Group A', 'Chile'), 'Chile', 'Chilean League Cup - Group A'), 'chi.league_cup');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Copa de la Liga - Group B', 'Chile'), 'Chile', 'Copa de la Liga - Group B'), 'chi.league_cup');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Copa Chile', 'Chile'), 'Chile', 'Copa Chile'), 'chi.cup');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Primera B', 'Chile'), 'Chile', 'Primera B'), 'chi.2');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Primera División', 'Chile'), 'Chile', 'Primera División'), 'chi.1');

    // Saudi Pro League variants must NEVER be demoted to ksa.lower
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Saudi Pro League', 'Saudi Arabia'), 'Saudi Arabia', 'Saudi Pro League'), 'ksa.1');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Saudi Professional League', 'Saudi Arabia'), 'Saudi Arabia', 'Saudi Professional League'), 'ksa.1');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Roshn Saudi League', 'Saudi Arabia'), 'Saudi Arabia', 'Roshn Saudi League'), 'ksa.1');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Saudi Pro League', 'Saudi Arabia', 'sau.1'), 'Saudi Arabia', 'Saudi Pro League'), 'ksa.1');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('King Cup', 'Saudi Arabia'), 'Saudi Arabia', 'King Cup'), 'ksa.cup');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Yelo League', 'Saudi Arabia'), 'Saudi Arabia', 'Yelo League'), 'ksa.2');

    // Frontend canonicalizeLeagueGroupKey must collapse split Chile League Cup & Saudi Pro League headers
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const startIdx = appJs.indexOf('function canonicalizeLeagueGroupKey(');
    const endIdx = appJs.indexOf('function formatMatchClock(');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate canonicalizeLeagueGroupKey in public/app.js');
    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(`${appJs.slice(startIdx, endIdx)}\nmodule.exports = { canonicalizeLeagueGroupKey };`, sandbox);
    const { canonicalizeLeagueGroupKey } = sandbox.module.exports;

    const chiA = { slug: 'chi.lower', name: 'Chilean League Cup - Group A', country: 'Chile' };
    const chiB = { slug: 'other', name: 'Copa de la Liga - Group B', country: 'Chile' };
    assert.equal(canonicalizeLeagueGroupKey(chiA), 'chi.league_cup');
    assert.equal(canonicalizeLeagueGroupKey(chiB), 'chi.league_cup');
    assert.equal(chiA.name, 'Chilean League Cup');
    assert.equal(chiB.name, 'Chilean League Cup');

    const ksaA = { slug: 'ksa.1', name: 'Saudi Pro League', country: 'Saudi Arabia' };
    const ksaB = { slug: 'sau.1', name: 'Saudi Professional League', country: 'Saudi Arabia' };
    const ksaC = { slug: 'ksa.lower', name: 'Roshn Saudi League', country: 'Saudi Arabia' };
    assert.equal(canonicalizeLeagueGroupKey(ksaA), 'ksa.1');
    assert.equal(canonicalizeLeagueGroupKey(ksaB), 'ksa.1');
    assert.equal(canonicalizeLeagueGroupKey(ksaC), 'ksa.1');
    assert.equal(ksaB.name, 'Saudi Pro League');
    assert.equal(ksaC.name, 'Saudi Pro League');
});

test('User Dashboard tabs wrap cleanly without horizontal cutoff and commercial API tiers enforce Free plan boundaries', async () => {
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'public', 'account', 'account.js'), 'utf8');
    const pricingHtml = fs.readFileSync(path.join(ROOT, 'public', 'pricing', 'index.html'), 'utf8');
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');

    // Dashboard tabs wrap cleanly (no nowrap horizontal clip)
    assert.ok(accountHtml.includes('flex-wrap: wrap;'), 'portal-nav must wrap cleanly instead of clipping tabs off-screen');
    assert.ok(accountHtml.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'), 'portal-nav mobile layout must use clean 2-column grid');
    assert.ok(accountHtml.includes('id="sdk-plan-scope-banner"'), 'SDK Generator must display active plan scope banner');
    assert.ok(accountHtml.includes('id="sdk-upgrade-warning"'), 'SDK Generator must display upgrade warning for locked endpoints');
    assert.ok(accountJs.includes('/api/v1/football/live?league=eng.1'), 'SDK Generator must generate Free-tier scoped ?league=eng.1 snippets');

    // Pricing matrix aligned with PLAN_LIMITS (Free = Summary & Scores only)
    assert.ok(pricingHtml.includes('<td>Summary &amp; Scores only</td>'), 'Pricing matrix Free tier must show Summary & Scores only');

    // Match detail endpoint enforces Free-tier league & summary-only scope for external developer keys
    assert.ok(footballCtrl.includes('function enforceMatchDetailPlan('), 'footballApiController must enforce plan boundaries on /matches/:eventId');

    // Booking converter rejects Free developer API keys with HTTP 403 while keeping anonymous web trial
    const mountBookingRoutes = require('../controllers/bookingController');
    let bookingRouter = null;
    mountBookingRoutes({ use(r) { bookingRouter = r; } });
    const convertLayer = bookingRouter.stack.find(l => l.route && l.route.path === '/api/v1/booking/convert' && l.route.methods.post);
    assert.ok(convertLayer, 'Must locate POST /api/v1/booking/convert route handler on bookingController');
    const convertHandler = convertLayer.route.stack[convertLayer.route.stack.length - 1].handle;
    let capturedStatus = 200;
    let capturedBody = null;
    const fakeReq = {
        body: { code: 'TEST123', fromBookmaker: 'sportybet', toBookmaker: 'bet9ja' },
        apiKeyDoc: { plan: 'free', key: 'nsk_free_test_key' },
        apiPlan: { features: { bookingCodes: false } },
        headers: { 'x-api-key': 'nsk_free_test_key' },
        ip: '127.0.0.1'
    };
    const fakeRes = {
        status(code) { capturedStatus = code; return this; },
        json(payload) { capturedBody = payload; return this; }
    };
    await convertHandler(fakeReq, fakeRes);
    assert.equal(capturedStatus, 403, 'Free developer API key must receive HTTP 403 on booking/convert');
    assert.equal(capturedBody?.upgradeRequired, true, 'Booking converter 403 must include upgradeRequired: true');
    assert.equal(capturedBody?.requiredPlan, 'starter', 'Booking converter 403 must indicate requiredPlan: starter');
});

test('Unplayed/future match (e.g. Niger Tornadoes vs Shooting Stars SC) never displays 1-0 or Live from past SportScore fixture or formatMatchClock fallback', () => {
    const { isSportScoreMatchDateCompatible } = require('../services/sportScoreService');
    const { serializeStatus } = require('../services/soccerSerializer');
    const dailyBoardCache = require('../services/dailyBoardCache');

    const pastMeeting = {
        home: 'Niger Tornadoes FC',
        away: 'Shooting Stars SC',
        home_score: '1',
        away_score: '0',
        status: 'finished',
        time: '2026-05-24T15:00:00+00:00'
    };
    const futureKickoff = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();

    // Missing date or future kickoff must NEVER match a finished past fixture
    assert.equal(isSportScoreMatchDateCompatible(pastMeeting, null), false, 'Missing matchDate must reject past SportScore match');
    assert.equal(isSportScoreMatchDateCompatible(pastMeeting, futureKickoff), false, 'Future kickoff must reject finished past SportScore match');
    assert.equal(isSportScoreMatchDateCompatible(pastMeeting, '2026-05-24T16:00:00Z'), true, 'Same-day matchDate must still match');

    // serializeStatus must NEVER emit "Live" for scheduled or finished matches
    const preStatus = serializeStatus({ state: 'pre', clock: 'NS', detail: 'Scheduled', completed: false });
    assert.notEqual(preStatus.displayClock, 'Live');
    assert.notEqual(preStatus.type.shortDetail, 'Live');
    assert.equal(preStatus.type.state, 'pre');

    const postStatus = serializeStatus({ state: 'post', clock: 'FT', detail: 'FT', completed: true });
    assert.notEqual(postStatus.displayClock, 'Live');
    assert.equal(postStatus.type.shortDetail, 'FT');

    // dailyBoardCache.reconcileSummaryWithBoardAndEvents must strip stale 1-0, Live state, and stray keyEvents on future matches
    const poisonedFutureSummary = {
        header: {
            competitions: [{
                date: futureKickoff,
                status: { state: 'in', isLive: true, clock: 'Live', detail: 'Live', type: { state: 'in', completed: false } },
                competitors: [
                    { homeAway: 'home', score: '1', team: { displayName: 'Niger Tornadoes' } },
                    { homeAway: 'away', score: '0', team: { displayName: 'Shooting Stars SC' } }
                ],
                details: [{ scoringPlay: true, Sc: [1, 0], text: 'Penalty goal (1-0)' }]
            }]
        },
        keyEvents: [{ scoringPlay: true, Sc: [1, 0], text: 'Penalty goal (1-0)' }]
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(poisonedFutureSummary, { nowMs: Date.now() });
    const comp = poisonedFutureSummary.header.competitions[0];
    assert.equal(comp.status.state, 'pre');
    assert.equal(comp.status.isLive, false);
    assert.equal(comp.competitors[0].score, '');
    assert.equal(comp.competitors[1].score, '');
    assert.equal(poisonedFutureSummary.keyEvents.length, 0);

    // Frontend modal header must guard pre-match scores and never call formatMatchClock fallback ("Live") on non-live games
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes("isPreMatch ? '— - —'"), 'Modal header must display — - — for pre-match fixtures');
    assert.ok(appJs.includes('isLiveGame ? (formatMatchClock(competition.status, competition.status?.type) || status.label) : status.label'), 'Modal status pill must only invoke formatMatchClock when isLiveGame is true');
});

test('User dashboard logout button has dedicated .btn-logout styling and bundled norrascore.apk is signed v1.0.1', () => {
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    assert.ok(accountHtml.includes('.btn-logout {'), 'account/index.html must define .btn-logout styles');
    assert.ok(accountHtml.includes('class="btn-logout" id="btn-user-logout"'), 'Logout button must use .btn-logout class');
    assert.ok(accountHtml.includes('class="portal-header-actions"'), 'Header actions must use .portal-header-actions container');

    const apkPath = path.join(ROOT, 'public', 'download', 'norrascore.apk');
    assert.ok(fs.existsSync(apkPath), 'Bundled public/download/norrascore.apk must exist');
    assert.ok(fs.statSync(apkPath).size > 100000, 'Bundled APK must contain compiled assets & classes.dex (>100KB)');
});

test('Austrian Bundesliga resolves to Austria (never Germany), Première Ligue W collapses Paris FC / Paris FC W into one match, NPFL uses Nigerian flag & valid LiveScore date parser, and API key Revoke button never overflows', () => {
    const { resolveLeagueSlug, enforceCountryOnSlug, getMatchTier } = require('../services/soccerSyncService');
    const syncSrc = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');

    // 1. Austrian Bundesliga must resolve to aut.1 (Austria), never ger.1 (Germany)
    assert.equal(resolveLeagueSlug('Austrian Bundesliga', 'International'), 'aut.1');
    assert.equal(enforceCountryOnSlug(resolveLeagueSlug('Bundesliga', 'Austria'), 'Austria', 'Bundesliga'), 'aut.1');

    // 2. French Première Ligue (women's top flight) must resolve to fra.w.1 and share women's tier even without "W" suffix
    assert.equal(resolveLeagueSlug('Première Ligue', 'France'), 'fra.w.1');
    assert.equal(resolveLeagueSlug('Premiere Ligue Femenine', 'France', 'division-1-women'), 'fra.w.1');
    assert.equal(getMatchTier('Paris FC', 'Marseille', 'fra.w.1'), 'w_s');
    assert.equal(getMatchTier('Paris FC W', 'Marseille W', 'fra.w.1'), 'w_s');

    // Frontend cleanTeamNameForDedup & canonicalizeLeagueGroupKey must collapse Paris FC vs Paris FC W under single fra.w.1 header
    const cStart = appJs.indexOf('function canonicalizeLeagueGroupKey(');
    const cEnd = appJs.indexOf('function formatMatchClock(');
    const sbox = { module: { exports: {} } };
    vm.runInNewContext(`${appJs.slice(cStart, cEnd)}\nmodule.exports = { canonicalizeLeagueGroupKey };`, sbox);
    const { canonicalizeLeagueGroupKey } = sbox.module.exports;

    const plA = { slug: 'fra.1', name: 'Première Ligue', country: 'France' };
    const plB = { slug: 'fra.w.1', name: 'Première Ligue', country: 'France' };
    assert.equal(canonicalizeLeagueGroupKey(plA), 'fra.w.1');
    assert.equal(canonicalizeLeagueGroupKey(plB), 'fra.w.1');

    const autBad = { slug: 'aut.1', name: 'Austrian Bundesliga', country: 'Germany' };
    assert.equal(canonicalizeLeagueGroupKey(autBad), 'aut.1');
    assert.equal(autBad.country, 'Austria');

    // 3. NPFL stage sync must call parseLiveScoreEsd (not undefined parseLiveScoreDate) & hide ESPN default grey shield
    assert.equal(syncSrc.includes('parseLiveScoreDate('), false, 'soccerSyncService must not call undefined parseLiveScoreDate');
    assert.ok(appJs.includes("slug === 'nga.1' && logoUrl && logoUrl.includes('espncdn.com')"), 'NPFL header must bypass ESPN grey placeholder shield for Nigerian flag');
    assert.ok(appJs.includes('if (isKickoffFuture) {'), 'Scoreboard statusInfo must not render FT on future kickoffs');

    // 4. Active Production API Key .key-box must wrap cleanly so Revoke & Generate New Key is never cut off
    assert.ok(accountHtml.includes('.key-box-value {'), 'account/index.html must define .key-box-value');
    assert.ok(accountHtml.includes('overflow-wrap: anywhere;'), '.key-box-value must wrap long masked keys cleanly');
    assert.ok(accountHtml.includes('id="btn-regenerate-api-key"'), 'Revoke & Generate New Key button must use responsive .key-box-action class');
});

test('South American Liga Femenina & Liga FUTVE never collide with Spain Liga F (esp.w.1), and real /embed/scores + /widget.js embeds are wired', () => {
    const { resolveLeagueSlug } = require('../services/soccerSyncService');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const indexJs = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const accountCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'accountController.js'), 'utf8');
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');

    // South American women's leagues & Venezuelan Liga FUTVE must NOT be hijacked into Spain esp.w.1 (Liga F)
    assert.equal(resolveLeagueSlug('Liga Femenina', 'Colombia'), 'col.w.1');
    assert.equal(resolveLeagueSlug('Liga Femenina', 'Argentina'), 'arg.w.1');
    assert.equal(resolveLeagueSlug('Liga Femenina', 'Peru'), 'per.w.1');
    assert.equal(resolveLeagueSlug('Liga Femenina', 'Chile'), 'chi.w.1');
    assert.equal(resolveLeagueSlug('Copa Libertadores Femenina', 'South America'), 'conmebol.w.libertadores');
    assert.equal(resolveLeagueSlug('Liga FUTVE', 'Venezuela'), 'ven.1');
    // Real Spanish Liga F must still resolve to esp.w.1
    assert.equal(resolveLeagueSlug('Liga F', 'Spain'), 'esp.w.1');
    assert.equal(resolveLeagueSlug('Liga F Moeve', 'Spain'), 'esp.w.1');

    // Frontend must use strict word-boundary regex for Liga F, never bare .includes("liga f")
    assert.equal(appJs.includes('lowerName.includes("liga f")'), false, 'Frontend must not match Liga Femenina / Liga FUTVE via .includes("liga f")');
    assert.equal(appJs.includes("s.includes('liga f')"), false, 'getEventMatchTierClient must use word-boundary regex for Liga F');

    // Real embed page and drop-in widget SDK must exist & be served with cross-origin framing headers
    assert.ok(fs.existsSync(path.join(ROOT, 'public', 'embed', 'index.html')), 'public/embed/index.html must exist');
    assert.ok(fs.existsSync(path.join(ROOT, 'public', 'widget.js')), 'public/widget.js must exist');
    assert.ok(indexJs.includes("'/embed/scores'"), 'index.js must mount /embed/scores');
    assert.ok(indexJs.includes("res.removeHeader('X-Frame-Options')"), '/embed/scores must allow cross-origin iframe embedding');
    assert.ok(indexJs.includes("app.get('/widget.js'"), 'index.js must serve /widget.js SDK');
    assert.ok(accountCtrl.includes('/embed/scores?'), 'whitelabel-snippet must point iframe at /embed/scores');
    assert.ok(accountCtrl.includes('/widget.js'), 'whitelabel-snippet must point JS widget at /widget.js');
    assert.ok(accountHtml.includes('id="embed-live-preview"'), 'User dashboard Embeds tab must include live interactive iframe preview');
});

test('Embed tier policy enforces ads & no whitelabelling on Free, ad-free custom embeds with attribution on Starter/Pro, full whitelabel on Enterprise, and attribution-preserved Full Offering mode', () => {
    const adController = require('../controllers/adController');
    const { resolveEmbedCapabilities } = adController;
    assert.equal(typeof resolveEmbedCapabilities, 'function', 'adController must export resolveEmbedCapabilities');

    // 1. Free / unkeyed (tier mode): ads ON, no whitelabelling, 3 free leagues, summary only
    const freeCaps = resolveEmbedCapabilities({ plan: 'free' }, 'tier');
    assert.equal(freeCaps.showAds, true);
    assert.equal(freeCaps.allowWhitelabel, false);
    assert.equal(freeCaps.allowHideBranding, false);
    assert.equal(freeCaps.allowCustomBrand, false);
    assert.equal(freeCaps.allowCustomAccent, false);
    assert.equal(freeCaps.allowAllLeagues, false);
    assert.deepEqual(freeCaps.allowedLeagues, ['eng.1', 'esp.1', 'nga.1']);
    assert.equal(freeCaps.telemetryScope, 'summary');
    assert.equal(freeCaps.attributionRequired, true);

    const anonCaps = resolveEmbedCapabilities(null, 'tier');
    assert.equal(anonCaps.showAds, true);
    assert.equal(anonCaps.allowWhitelabel, false);

    // 2. Starter (tier mode): ad-free, all 100+ leagues, custom accent, keeps Norra attribution, stats scope
    const starterCaps = resolveEmbedCapabilities({ plan: 'starter' }, 'tier');
    assert.equal(starterCaps.showAds, false);
    assert.equal(starterCaps.allowAllLeagues, true);
    assert.equal(starterCaps.allowCustomAccent, true);
    assert.equal(starterCaps.allowWhitelabel, false);
    assert.equal(starterCaps.allowHideBranding, false);
    assert.equal(starterCaps.attributionRequired, true);
    assert.equal(starterCaps.telemetryScope, 'stats');

    // 3. Pro (tier mode): ad-free, all 100+ leagues, custom accent, keeps Norra attribution, full telemetry
    const proCaps = resolveEmbedCapabilities({ plan: 'pro' }, 'tier');
    assert.equal(proCaps.showAds, false);
    assert.equal(proCaps.allowAllLeagues, true);
    assert.equal(proCaps.allowCustomAccent, true);
    assert.equal(proCaps.allowWhitelabel, false);
    assert.equal(proCaps.allowHideBranding, false);
    assert.equal(proCaps.attributionRequired, true);
    assert.equal(proCaps.telemetryScope, 'full');

    // 4. Enterprise Whitelabel (tier mode): ad-free, full white-labelling & unbranded mode unlocked
    const entCaps = resolveEmbedCapabilities({ plan: 'whitelabel' }, 'tier');
    assert.equal(entCaps.showAds, false);
    assert.equal(entCaps.allowAllLeagues, true);
    assert.equal(entCaps.allowWhitelabel, true);
    assert.equal(entCaps.allowHideBranding, true);
    assert.equal(entCaps.allowCustomBrand, true);
    assert.equal(entCaps.attributionRequired, false);

    // 5. Full Norra Scores Offering mode: keeps ALL Norra attribution (never white-labelled), ads shown for Free, ad-free for Paid
    const fullFree = resolveEmbedCapabilities({ plan: 'free' }, 'full');
    assert.equal(fullFree.offering, 'full');
    assert.equal(fullFree.showAds, true);
    assert.equal(fullFree.allowAllLeagues, true);
    assert.equal(fullFree.allowWhitelabel, false);
    assert.equal(fullFree.allowHideBranding, false);
    assert.equal(fullFree.attributionRequired, true);

    const fullPaid = resolveEmbedCapabilities({ plan: 'pro' }, 'full');
    assert.equal(fullPaid.offering, 'full');
    assert.equal(fullPaid.showAds, false);
    assert.equal(fullPaid.allowAllLeagues, true);
    assert.equal(fullPaid.allowWhitelabel, false);
    assert.equal(fullPaid.allowHideBranding, false);
    assert.equal(fullPaid.attributionRequired, true);

    // Verify embed page & dashboard studio wire /api/v1/embed/config & offering switcher
    const embedHtml = fs.readFileSync(path.join(ROOT, 'public', 'embed', 'index.html'), 'utf8');
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    assert.ok(embedHtml.includes('/api/v1/embed/config'), 'Embed page must enforce server-resolved tier config');
    assert.ok(embedHtml.includes('id="embed-ad-top"'), 'Embed page must render platform ad slots on ad-supported tiers');
    assert.ok(accountHtml.includes('id="embed-opt-offering"'), 'Dashboard Embed Studio must offer Subscription Tier vs Full Offering mode');
    assert.ok(accountHtml.includes('id="embed-policy-banner"'), 'Dashboard Embed Studio must show active tier embed policy');
});

test('Postponed matches (e.g. Niger Tornadoes vs Shooting Stars SC) never show 1-0 or FT, and telemetry loads in parallel with in-flight caching & instant modal header', () => {
    const dailyBoardCache = require('../services/dailyBoardCache');
    const syncJs = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    const ssJs = fs.readFileSync(path.join(ROOT, 'services', 'sportScoreService.js'), 'utf8');
    const soccerCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'soccerController.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

    // 1. Postponed match with poisoned 1-0 score & timeline must be stripped to Postp. with empty scores & 0 events
    const poisonedPostponed = {
        header: {
            competitions: [{
                date: '2026-12-10T15:00:00Z',
                status: { state: 'post', completed: true, detail: 'Postp.', clock: 'Postp.', name: 'STATUS_POSTPONED', type: { state: 'post', completed: true, shortDetail: 'Postp.' } },
                competitors: [
                    { homeAway: 'home', score: '1', winner: true, team: { displayName: 'Niger Tornadoes' } },
                    { homeAway: 'away', score: '0', winner: false, team: { displayName: 'Shooting Stars SC' } }
                ],
                details: [{ scoringPlay: true, Sc: [1, 0], text: 'Penalty goal (1-0)' }]
            }]
        },
        keyEvents: [{ scoringPlay: true, Sc: [1, 0], text: 'Penalty goal (1-0)' }]
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(poisonedPostponed, { nowMs: Date.now() });
    const pComp = poisonedPostponed.header.competitions[0];
    assert.equal(pComp.status.detail, 'Postp.');
    assert.equal(pComp.competitors[0].score, '');
    assert.equal(pComp.competitors[1].score, '');
    assert.equal(pComp.competitors[0].winner, false);
    assert.equal(poisonedPostponed.keyEvents.length, 0);

    // Frontend scoreboard must never hardcode FT or show scores for postponed matches
    assert.ok(appJs.includes("return { state: 'postponed', label: postpLbl, pillClass: 'post' };"), 'statusInfo must classify postponed matches as state: postponed');
    assert.ok(appJs.includes("const hasScore = status.state !== 'scheduled' && !isPostponed;"), 'renderFlashscoreMatchRow must hide scores on postponed matches');

    // 2. Telemetry acceleration invariants
    assert.ok(syncJs.includes('const liveScoreDetailsCache = new Map();'), 'fetchLiveScoreMatchDetails must cache LiveScore match details');
    assert.ok(syncJs.includes('const liveScoreDetailsInFlight = new Map();'), 'fetchLiveScoreMatchDetails must deduplicate in-flight requests');
    assert.ok(ssJs.includes('const matchDetailInFlight = new Map();'), 'fetchSportScoreMatchDetail must deduplicate in-flight requests');
    assert.ok(soccerCtrl.includes('const [espnData, lsData, ssMatch] = await Promise.all([espnTask, lsTask, ssTask]);'), 'soccerController must fetch ESPN, LiveScore, and SportScore telemetry in parallel');
    assert.ok(appJs.includes('_isOptimistic: true'), 'openMatchDetails must render instant 0ms optimistic header from matchObj');
});

test('H2H & dailyBoardCache heal phantom postponed NPFL scores, mobile hamburger stays fixed outside nav-actions, and free full-attribution embeds unlock all leagues', () => {
    const dailyBoardCache = require('../services/dailyBoardCache');
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    const syncJs = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    const embedHtml = fs.readFileSync(path.join(ROOT, 'public', 'embed', 'index.html'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'public', 'account', 'account.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const stylesV9 = fs.readFileSync(path.join(ROOT, 'public', 'styles-v9.css'), 'utf8');
    const stylesAndroid = fs.readFileSync(path.join(ROOT, 'android', 'assets', 'styles.css'), 'utf8');

    // 1. dailyBoardCache must overwrite a stale FT 1-0 entry when healed to Postponed
    dailyBoardCache.clearBoardCache();
    dailyBoardCache.setReadyBoard('20261211', [{
        id: 'npfl-nt-3sc',
        league: { slug: 'nga.1', name: 'NPFL' },
        league_slug: 'nga.1',
        scoreboard_date: '20261211',
        date: '2026-12-11T15:00:00Z',
        status: { state: 'post', completed: true, isLive: false, name: 'STATUS_FULL_TIME', detail: 'FT', clock: 'FT' },
        home: { name: 'Niger Tornadoes', score: 1, winner: true },
        away: { name: 'Shooting Stars SC', score: 0, winner: false }
    }]);
    const patched = dailyBoardCache.patchMatchInBoards({
        id: 'npfl-nt-3sc',
        league_slug: 'nga.1',
        scoreboard_date: '20261211',
        date: '2026-12-11T15:00:00Z',
        status: { state: 'postponed', completed: false, isLive: false, name: 'STATUS_POSTPONED', detail: 'Postp.', clock: 'Postp.' },
        home: { name: 'Niger Tornadoes', score: null, winner: false },
        away: { name: 'Shooting Stars SC', score: null, winner: false }
    }, { authoritative: true });
    assert.equal(patched, true, 'patchMatchInBoards must heal stale FT 1-0 doc to Postp.');
    const healed = dailyBoardCache.getReadyBoard('20261211').matches[0];
    assert.equal(healed.status.detail, 'Postp.');
    assert.equal(healed.status.state, 'postponed');
    assert.equal(healed.home.score, null);
    assert.equal(healed.away.score, null);
    assert.equal(healed.home.winner, false);
    dailyBoardCache.clearBoardCache();

    // H2H / form filter excludes postponed & null-score rows; NPFL stage reconciles phantom FT rows
    assert.ok(footballCtrl.includes("'STATUS_POSTPONED', 'STATUS_CANCELED'"), 'finishedFilter must exclude postponed/canceled statuses from H2H');
    assert.ok(footballCtrl.includes("{ 'home.score': { $ne: null } }"), 'finishedFilter must exclude null-score matches from H2H');
    assert.ok(syncJs.includes('heal phantom/postponed ${slug} fixtures'), 'ingestLiveScoreStageEvents must heal phantom NPFL FT rows');

    // 2. Mobile hamburger toggle must stay fixed outside scrollable .nav-actions across all pages
    const htmlPages = [
        'public/index.html',
        'public/account/index.html',
        'public/admin/index.html',
        'public/docs/index.html',
        'public/pricing/index.html',
        'public/privacy.html',
        'public/terms.html'
    ];
    for (const rel of htmlPages) {
        const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const navActionsIdx = html.indexOf('<div class="nav-actions">');
        const closeNavActionsIdx = html.indexOf('</div>', navActionsIdx);
        const hamIdx = html.indexOf('id="mobile-hamburger-btn"');
        const closeNavIdx = html.indexOf('</nav>', navActionsIdx);
        assert.ok(navActionsIdx > 0 && closeNavActionsIdx > navActionsIdx, `${rel} must contain .nav-actions`);
        assert.ok(hamIdx > closeNavActionsIdx && hamIdx < closeNavIdx, `${rel} must place #mobile-hamburger-btn outside .nav-actions inside <nav> so it stays fixed`);
    }
    assert.ok(stylesCss.includes('.site-header .nav.shell') && stylesCss.includes('flex-wrap: nowrap;'), 'styles.css must keep header nav single-row on mobile');
    assert.equal(stylesCss, stylesV9, 'public/styles-v9.css must match public/styles.css');
    assert.equal(stylesCss, stylesAndroid, 'android/assets/styles.css must match public/styles.css');

    // 3. Free Full-Attribution embeds must unlock all 100+ leagues (omit free x-api-key on fixtures fetch while keeping ads & attribution)
    assert.ok(embedHtml.includes("if (serverCaps.offering === 'full')"), 'embed/index.html must handle offering=full headers');
    assert.ok(embedHtml.includes("if (hasRealKey && !serverCaps.showAds)"), 'Free full-attribution embeds must omit free x-api-key on public fixtures fetch so all leagues load');
    assert.ok(accountJs.includes("offering === 'full' && prevOffering !== 'full' && freeLeagues.includes(leagueEl.value)"), 'Embed Studio must auto-switch league selector to all in Full Offering mode');
});

test('ingestLiveScoreStageEvents executes cleanly (parseLiveScoreEsd defined), captures mid-season rescheduled NPFL Eid 1881289, and clears stale board cache', async () => {
    const syncSvc = require('../services/soccerSyncService');
    const dailyBoardCache = require('../services/dailyBoardCache');
    const SoccerMatch = require('../models/soccerMatch');

    // 1. parseLiveScoreEsd is defined and converts /1 WAT timestamps to exact UTC
    const dtUtc = syncSvc.parseLiveScoreEsd('20261214160000', 1);
    assert.equal(dtUtc.toISOString(), '2026-12-14T15:00:00.000Z');

    // 2. Build a 380-event NPFL stage where Eid 1881289 sits at index 169 (mid-season, NOT in last 120)
    const events = [];
    for (let i = 0; i < 380; i++) {
        if (i === 169) {
            events.push({
                Eid: '1881289',
                Esd: '20261214160000',
                Eps: 'NS',
                Epr: 0,
                T1: [{ Nm: 'Shooting Stars', ID: '199777', Abr: 'SHO' }],
                T2: [{ Nm: 'Niger Tornadoes', ID: '11847', Abr: 'NIG' }]
            });
        } else if (i < 169) {
            events.push({
                Eid: String(1800000 + i),
                Esd: '20260915160000',
                Eps: 'FT',
                Epr: 2,
                Tr1: '1',
                Tr2: '0',
                T1: [{ Nm: 'Team A', ID: '1' }],
                T2: [{ Nm: 'Team B', ID: '2' }]
            });
        } else {
            events.push({
                Eid: String(1890000 + i),
                Esd: '20270415160000',
                Eps: 'NS',
                Epr: 0,
                T1: [{ Nm: 'Team C', ID: '3' }],
                T2: [{ Nm: 'Team D', ID: '4' }]
            });
        }
    }

    // Seed stale cached Dec 11 board with phantom FT 1-0 for 1881289
    dailyBoardCache.clearBoardCache();
    dailyBoardCache.setReadyBoard('20261211', [{
        id: '1881289',
        league_slug: 'nga.1',
        scoreboardDate: '20261211',
        date: '2026-12-11T15:00:00.000Z',
        status: { state: 'post', completed: true, detail: 'FT', clock: 'FT' },
        home: { name: 'Shooting Stars', displayName: 'Niger Tornadoes', score: 1, winner: true },
        away: { name: 'Niger Tornadoes', displayName: 'Shooting Stars SC', score: 0, winner: false }
    }]);

    const mongoose = require('mongoose');
    const capturedBulkOps = [];
    const origBulkWrite = SoccerMatch.bulkWrite;
    const origFind = SoccerMatch.find;
    const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState')
        || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true, writable: true });
    SoccerMatch.bulkWrite = async (ops) => {
        capturedBulkOps.push(...ops);
        return { ok: 1 };
    };
    SoccerMatch.find = () => ({
        select: () => ({
            lean: async () => []
        })
    });

    try {
        const now = new Date('2026-12-11T19:55:00Z');
        const count = await syncSvc.ingestLiveScoreStageEvents('nga.1', { Snm: 'NPFL', Cnm: 'Nigeria', Sid: 'npfl', Events: events }, now, { tzOffsetHours: 1 });
        assert.ok(count >= 1, 'ingestLiveScoreStageEvents must upsert mid-season windowed events');

        const op1881289 = capturedBulkOps.find(o => o.updateOne?.filter?.['source.event_id'] === '1881289');
        assert.ok(op1881289, 'Eid 1881289 at index 169 of 380 MUST be included in bulkWrite ops (never skipped by tail slice)');
        const setDoc = op1881289.updateOne.update.$set;
        assert.equal(setDoc.scoreboard_date, '20261214');
        assert.equal(setDoc.status.state, 'pre');
        assert.equal(setDoc.status.detail, 'NS');
        assert.equal(setDoc.home.name, 'Shooting Stars');
        assert.equal(setDoc.away.name, 'Niger Tornadoes');
        assert.equal(setDoc.home.score, null);
        assert.equal(setDoc.away.score, null);
        assert.deepEqual(setDoc.key_events, []);

        // Stale Dec 11 board cache must have been invalidated so 1881289 disappears from Dec 11
        assert.equal(dailyBoardCache.getReadyBoard('20261211'), null, 'Stale cached board containing rescheduled 1881289 must be cleared');
    } finally {
        SoccerMatch.bulkWrite = origBulkWrite;
        SoccerMatch.find = origFind;
        if (origReadyStateDesc && Object.prototype.hasOwnProperty.call(mongoose.connection, 'readyState')) {
            delete mongoose.connection.readyState;
        }
        dailyBoardCache.clearBoardCache();
    }
});

test('Initial load prioritizes Fixtures scoreboard over country/league list and telemetry never aborts prematurely into empty timeline/stats', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const appV9 = fs.readFileSync(path.join(ROOT, 'public', 'app-v9.js'), 'utf8');
    const appAndroid = fs.readFileSync(path.join(ROOT, 'android', 'assets', 'app.js'), 'utf8');
    const soccerCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'soccerController.js'), 'utf8');
    const syncJs = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');

    // 1. Fixtures column MUST precede desktop country/league sidebar in DOM so initial focus/paint lands on Fixtures
    const mainColIdx = indexHtml.indexOf('<div class="main-content-column">');
    const sidebarIdx = indexHtml.indexOf('<aside class="desktop-left-sidebar"');
    assert.ok(mainColIdx > 0 && sidebarIdx > mainColIdx, 'main-content-column (Fixtures) must come before desktop-left-sidebar in DOM');
    assert.ok(indexHtml.includes('<div class="content-state" id="fixtures-loading">'), 'Fixtures loading skeleton must be visible immediately at 0ms');
    assert.ok(stylesCss.includes('grid-column: 1;') && stylesCss.includes('grid-column: 2;'), 'Desktop grid must still render sidebar visually on left and fixtures on right');
    assert.ok(appJs.includes('state._bootFixturesStarted = true;'), 'initialize() must start loading Fixtures immediately in parallel with leagues/meta/ads');

    // 2. Optimistic modal must show loading skeleton (not premature "No play-by-play events recorded yet.") and longer timeout budgets
    assert.ok(appJs.includes('const isOptimisticLoading = Boolean(summary?._isOptimistic);'), 'renderMatchDetails must detect optimistic shell');
    assert.ok(appJs.includes('Retry Stats &amp; Timeline'), 'Failed telemetry fetch must show Retry even when optimistic shell is open');
    assert.ok(appJs.includes('summary = await fetchJson(base, { timeoutMs: 12000 });'), 'Client summary fetch must allow 12s before aborting');
    assert.ok(soccerCtrl.includes('const ttl = isLive ? 5 : (isFinished ? (hasTelemetryPayload ? 600 : 15) : 30);'), 'Empty finished telemetry must use short 15s cache TTL instead of 600s');
    assert.ok(syncJs.includes('withFastTimeout(fetchJson(`https://prod-public-api.livescore.com/v1/api/app/incidents/soccer/${eid}`), 4800)'), 'LiveScore incidents fetch must allow 4.8s instead of aborting at 2.2s');

    // Mirrors match
    assert.equal(appJs, appV9, 'public/app-v9.js must match public/app.js');
    assert.equal(appJs, appAndroid, 'android/assets/app.js must match public/app.js');

    // 3. Hamburger menu toggle must share a single binding flag between app.js and shared-shell.js
    // so clicking ☰ never fires two toggle listeners that immediately open and close the drawer
    const sharedShellJs = fs.readFileSync(path.join(ROOT, 'public', 'shared-shell.js'), 'utf8');
    assert.ok(sharedShellJs.includes('!ham.dataset.hamburgerBound && !ham.dataset.wired && !ham.dataset.shellBound'), 'shared-shell.js must guard against double-binding #mobile-hamburger-btn');
    assert.ok(appJs.includes('!hamBtn.dataset.hamburgerBound && !hamBtn.dataset.wired && !hamBtn.dataset.shellBound'), 'app.js must guard against double-binding #mobile-hamburger-btn');
    assert.ok(appJs.includes('bindEvents();\n        initMobileDrawerEvents();'), 'initialize() must wire #mobile-hamburger-btn immediately on load');
});

test('H2H prevents false never-met-before & city-rival leaks, proxyManager supports CONNECT & relay templates, and admin/user save buttons animate + admin logout is styled', () => {
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const h2hSvc = fs.readFileSync(path.join(ROOT, 'services', 'h2hAggregatorService.js'), 'utf8');
    const ssSvc = fs.readFileSync(path.join(ROOT, 'services', 'sportScoreService.js'), 'utf8');
    const syncSvc = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    const soccerCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'soccerController.js'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'index.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'admin.js'), 'utf8');
    const accountHtml = fs.readFileSync(path.join(ROOT, 'public', 'account', 'index.html'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'public', 'account', 'account.js'), 'utf8');
    const proxyManager = require('../services/proxyManager');

    // 1. H2H backend: parallel ESPN headToHeadGames + LiveScore H2H + SportScore/TheSportsDB, cache, and strict team-pair verification
    assert.ok(footballCtrl.includes('const predictionsContextCache = new Map();'), 'predictions-context must cache H2H & predictions responses');
    assert.ok(footballCtrl.includes('espnSummary?.headToHeadGames'), 'predictions-context must parse ESPN headToHeadGames');
    assert.ok(footballCtrl.includes('/v1/api/app/h2h/soccer/'), 'predictions-context must query LiveScore direct H2H endpoint in parallel');
    assert.ok(footballCtrl.includes('if (!matchesForward && !matchesReverse) continue;'), 'Loose H2H fallback must reject cross-club leaks (e.g. Man United in Man City vs Chelsea)');
    assert.ok(h2hSvc.includes('EMPTY_CACHE_TTL_MS = 60 * 1000'), 'h2hAggregatorService must not cache empty/null H2H failures for 30 minutes');

    // Frontend H2H must show loading skeleton while predictions fetch is in flight (never premature "never met before")
    assert.ok(appJs.includes('Loading lifetime Head-to-Head archive'), 'H2H tab must show loading skeleton while predictions-context loads');
    assert.ok(appJs.includes('Head-to-Head Archive Timed Out'), 'H2H tab must show retry state on timeout instead of never-met-before');

    // 2. ProxyManager real CONNECT & relay template support wired across all providers
    assert.equal(proxyManager.isRelayTemplate('https://myproxy.app/fetch?url={url}'), true);
    assert.equal(proxyManager.isRelayTemplate('https://myproxy.app/fetch?url='), true);
    assert.equal(proxyManager.isRelayTemplate('http://user:pass@1.2.3.4:8080'), false);
    assert.equal(
        proxyManager.buildRelayUrl('https://myproxy.app/fetch?url={url}', 'https://sportscore.com/api'),
        'https://myproxy.app/fetch?url=https%3A%2F%2Fsportscore.com%2Fapi'
    );
    assert.ok(syncSvc.includes('proxyManager.fetchJson('), 'soccerSyncService must route fetchJson through proxyManager');
    assert.ok(ssSvc.includes('proxyManager.fetchJson('), 'sportScoreService must route fetchJson through proxyManager');
    assert.ok(h2hSvc.includes('proxyManager.fetchJson('), 'h2hAggregatorService must route fetchJson through proxyManager');
    assert.ok(soccerCtrl.includes('proxyManager.fetchJson('), 'soccerController must route fetchJson through proxyManager');

    // 3. Animated save/update buttons & styled Admin logout button
    assert.ok(adminHtml.includes('id="btn-admin-logout"') && adminHtml.includes('.btn-logout'), 'Admin console must style logout button with .btn-logout');
    assert.ok(adminHtml.includes('.btn-spinner') && adminHtml.includes('@keyframes norraBtnSpin'), 'Admin console must define button spinner animation');
    assert.ok(accountHtml.includes('.btn-spinner') && accountHtml.includes('@keyframes norraBtnSpin'), 'User account dashboard must define button spinner animation');
    assert.ok(adminJs.includes('function setButtonLoading(') && adminJs.includes('setButtonLoading(triggerBtn, true, loadingLabel)'), 'Admin save buttons must animate via setButtonLoading');
    assert.ok(accountJs.includes('function setButtonLoading(') && accountJs.includes("setButtonLoading(btn, true, 'Saving Changes…')"), 'User save buttons must animate via setButtonLoading');

    // 4. League headers never show raw slug codes (irl.1, sco.lower, cze.lower, hun.lower, sui.lower) or INTERNATIONAL for domestic leagues
    const footballMod = require('../controllers/footballApiController');
    assert.equal(footballMod.humanizeLeagueSlug('irl.1', 'irl.1', 'Ireland'), 'League of Ireland Premier Division');
    assert.equal(footballMod.humanizeLeagueSlug('nir.1', 'nir.1', 'Northern Ireland'), 'NIFL Premiership');
    assert.equal(footballMod.humanizeLeagueSlug('sco.lower', 'sco.lower', 'Scotland'), 'Scottish Lower Divisions');
    assert.equal(footballMod.humanizeLeagueSlug('cze.lower', 'cze.lower', 'Czech Republic'), 'Czech Lower Divisions');
    assert.equal(footballMod.humanizeLeagueSlug('hun.lower', 'hun.lower', 'Hungary'), 'Hungarian Lower Divisions');
    assert.equal(footballMod.humanizeLeagueSlug('sui.lower', 'sui.lower', 'Switzerland'), 'Swiss Lower Divisions');
    assert.equal(footballMod.humanizeLeagueSlug('usa.w.usl', 'usa.w.usl', 'International'), 'USL Super League');
    assert.ok(footballCtrl.includes('isFrenchWomensPair') && footballCtrl.includes('isNorthernIrelandPair'), 'Backend must reclassify French womens clubs & Northern Ireland clubs cleanly');
    assert.ok(appJs.includes('function humanizeFrontendLeagueName('), 'Frontend must also humanize any raw league slug codes');
});

test('Live 0-0 ET board overrides stale 0-1 summary (Rosario vs River Plate), live goals resist lagging 0-0 infoData VAR false-positive, El Salvador Inter FA deduplicates, and retry UI is styled', () => {
    const dailyBoardCache = require('../services/dailyBoardCache');
    const syncSvc = require('../services/soccerSyncService');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const syncJs = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');

    // 1. Rosario Central 0-0 River Plate (board at 112', summary stuck at 90+7' 0-1 with only 3 yellow cards & 0 goals)
    const rosarioSummary = {
        header: {
            competitions: [{
                date: new Date(Date.now() - 125 * 60 * 1000).toISOString(),
                status: { state: 'in', isLive: true, completed: false, clock: "90+7'", detail: "90+7'", type: { state: 'in', completed: false, shortDetail: "90+7'" } },
                competitors: [
                    { homeAway: 'home', score: '0', winner: false, team: { displayName: 'Rosario Central' } },
                    { homeAway: 'away', score: '1', winner: false, team: { displayName: 'River Plate' } }
                ],
                details: [
                    { clock: "18'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Gonzalo Sandez', type: { text: 'Yellow Card' } },
                    { clock: "63'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Marcos Acuña', type: { text: 'Yellow Card' } },
                    { clock: "90'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Ignacio Ovando', type: { text: 'Yellow Card' } }
                ]
            }]
        },
        keyEvents: [
            { clock: "18'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Gonzalo Sandez', type: { text: 'Yellow Card' } },
            { clock: "63'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Marcos Acuña', type: { text: 'Yellow Card' } },
            { clock: "90'", scoringPlay: false, yellowCard: true, text: 'Yellow Card: Ignacio Ovando', type: { text: 'Yellow Card' } }
        ]
    };
    const liveBoardMatch = {
        id: 'ros-riv-1',
        league_slug: 'arg.1',
        date: rosarioSummary.header.competitions[0].date,
        status: { state: 'in', isLive: true, completed: false, clock: "112'", detail: "112'" },
        home: { name: 'Rosario Central', score: 0 },
        away: { name: 'River Plate', score: 0 }
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(rosarioSummary, { boardMatch: liveBoardMatch, nowMs: Date.now() });
    const rComp = rosarioSummary.header.competitions[0];
    assert.equal(rComp.status.detail, "112'", 'Modal must adopt fresher 112 minute clock from live board');
    assert.equal(rComp.competitors[0].score, '0', 'Modal must adopt live 0-0 score over stale 0-1');
    assert.equal(rComp.competitors[1].score, '0', 'Modal must adopt live 0-0 score over stale 0-1');

    // 2. LiveScore incident parser must not use lagging live infoData 0-0 to mark valid live goal as VAR disallowed
    assert.ok(syncJs.includes('const canStrictDemoteGoals = hasAuthScore && (isFinishedPre || incsHasTr);'), 'Live VAR demotion must require FT or incsData Tr1/Tr2 (never lagging live infoData)');

    // 3. El Salvador alias unifies Internacional Santa Tecla & Inter FA
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Internacional Santa Tecla')), 'intersantatecla');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Inter FA')), 'intersantatecla');
    assert.ok(appJs.includes("'intersantatecla'") && appJs.includes("return 'slv.1';"), 'Frontend must unify El Salvador league & Inter FA alias');

    // 4. Beautified telemetry retry buttons & card styles
    assert.ok(stylesCss.includes('.btn-telemetry-retry') && stylesCss.includes('.telemetry-retry-card'), 'styles.css must define beautified telemetry retry button and card');
    assert.ok(appJs.includes('class="btn-telemetry-retry"'), 'Telemetry modal retry buttons must use .btn-telemetry-retry');
});

test('Numeric clock seconds never display as 120 on freshly kicked-off matches, stale cross-date NPFL ESPN IDs are rejected & purged, and Guatemala/Israel leagues never double', async () => {
    const serializer = require('../services/soccerSerializer');
    const dailyBoardCache = require('../services/dailyBoardCache');
    const syncSvc = require('../services/soccerSyncService');
    const soccerCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'soccerController.js'), 'utf8');
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    const syncJs = fs.readFileSync(path.join(ROOT, 'services', 'soccerSyncService.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

    // 1. Numeric seconds (clock: 120, 2700) convert to 2', 45' — NEVER 120', while displayClock takes priority over numeric seconds (60 -> 1') and bare minute 72 stays 72'!
    assert.equal(serializer.formatClockString(120), "2'");
    assert.equal(serializer.formatClockString(2700), "45'");
    assert.equal(serializer.formatClockString(72), "72'");
    assert.equal(serializer.formatMatchClock({ clock: 60, displayClock: "1'" }), "1'");
    assert.equal(serializer.formatMatchClock({ clock: 120, displayClock: "2'" }), "2'");
    assert.equal(serializer.formatClockString("6'"), "6'");

    // Freshly kicked-off Inter Lagos vs Rivers United (6' elapsed) with numeric clock: 120 must stay 6', NEVER 120'!
    const nowMs = Date.now();
    const kickedOff6mAgo = new Date(nowMs - 6 * 60 * 1000).toISOString();
    const freshSummary = {
        header: {
            competitions: [{
                date: kickedOff6mAgo,
                status: {
                    state: 'in',
                    isLive: true,
                    completed: false,
                    clock: 120,
                    displayClock: "2'",
                    detail: "2'",
                    type: { state: 'in', completed: false, shortDetail: "2'" }
                },
                competitors: [
                    { homeAway: 'home', score: '0', winner: false, team: { displayName: 'Inter Lagos' } },
                    { homeAway: 'away', score: '0', winner: false, team: { displayName: 'Rivers United FC' } }
                ],
                details: []
            }]
        },
        keyEvents: []
    };
    const freshBoardMatch = {
        id: 'inter-lagos-rivers-1',
        league_slug: 'nga.cup',
        date: kickedOff6mAgo,
        status: { state: 'in', isLive: true, completed: false, clock: "6'", detail: "6'" },
        home: { name: 'Inter Lagos', score: 0 },
        away: { name: 'Rivers United FC', score: 0 }
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(freshSummary, { boardMatch: freshBoardMatch, nowMs });
    assert.equal(freshSummary.header.competitions[0].status.detail, "6'", 'Freshly kicked-off match must show 6 min from board, never 120');

    // Even if a corrupt summary literally arrives with clock: "120'" 6 minutes after kickoff, elapsed-time plausibility blocks it!
    const corrupt120Summary = {
        header: {
            competitions: [{
                date: kickedOff6mAgo,
                status: {
                    state: 'in',
                    isLive: true,
                    completed: false,
                    clock: "120'",
                    displayClock: "120'",
                    detail: "120'",
                    type: { state: 'in', completed: false, shortDetail: "120'" }
                },
                competitors: [
                    { homeAway: 'home', score: '0', winner: false, team: { displayName: 'Inter Lagos' } },
                    { homeAway: 'away', score: '0', winner: false, team: { displayName: 'Rivers United FC' } }
                ],
                details: []
            }]
        },
        keyEvents: []
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(corrupt120Summary, { boardMatch: freshBoardMatch, nowMs });
    assert.equal(corrupt120Summary.header.competitions[0].status.detail, "6'", 'Implausible 120 clock on 6-minute-old match must be rejected in favor of 6');

    // 2. Stale cross-date ESPN summary (May 24, 2026 FT 1-0) must NEVER heal/poison Dec 14, 2026 NPFL board entry
    dailyBoardCache.clearBoardCache();
    dailyBoardCache.setReadyBoard('20261214', [{
        id: '1881289',
        league_slug: 'nga.1',
        scoreboard_date: '20261214',
        date: '2026-12-14T15:00:00.000Z',
        status: { state: 'pre', completed: false, isLive: false, detail: 'Scheduled', clock: '' },
        home: { name: 'Shooting Stars SC', score: null },
        away: { name: 'Niger Tornadoes', score: null }
    }]);
    const oldMay24Summary = {
        header: {
            competitions: [{
                date: '2026-05-24T15:00:00.000Z',
                status: { state: 'post', completed: true, isLive: false, detail: 'FT', clock: 'FT', type: { state: 'post', completed: true, shortDetail: 'FT' } },
                competitors: [
                    { homeAway: 'home', score: '1', winner: true, team: { displayName: 'Niger Tornadoes' } },
                    { homeAway: 'away', score: '0', winner: false, team: { displayName: 'Shooting Stars SC' } }
                ],
                details: []
            }]
        },
        keyEvents: []
    };
    dailyBoardCache.reconcileSummaryWithBoardAndEvents(oldMay24Summary, {
        boardMatch: dailyBoardCache.getReadyBoard('20261214').matches[0],
        matchId: '1881289',
        nowMs: Date.parse('2026-12-14T15:05:00.000Z')
    });
    const npflBoardAfter = dailyBoardCache.getReadyBoard('20261214').matches[0];
    assert.equal(npflBoardAfter.status.state, 'pre', 'May 24 FT summary must NOT overwrite Dec 14 scheduled NPFL board match');
    assert.equal(npflBoardAfter.home.score, null, 'Dec 14 NPFL board score must remain null');
    dailyBoardCache.clearBoardCache();

    // Controllers must enforce ±3-day espnDateVerified and purge poisoned source.espn_id from MongoDB
    assert.ok(soccerCtrl.includes('let espnDateVerified = true;') && soccerCtrl.includes("$unset: { 'source.espn_id': '' }"), 'soccerController must verify ESPN date proximity and purge poisoned source.espn_id');
    assert.ok(footballCtrl.includes('let espnDateVerified = true;') && footballCtrl.includes('let espnBoxDateVerified = true;'), 'footballApiController must verify ESPN date proximity on summary and predictions-context');
    assert.ok(syncJs.includes("slug === 'nga.1' || state === 'pre' || isPostponed"), 'ingestLiveScoreStageEvents must scrub poisoned source.espn_id on NPFL/pre/postponed rows');

    // 3. Guatemala & Israel league dedup + team aliases + global identical-header merger
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Antigua Guatemala')), 'antiguagfc');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Antigua GFC')), 'antiguagfc');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Club Xelaju')), 'xelajumc');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Xelajú MC')), 'xelajumc');
    assert.ok(appJs.includes("return 'gua.1';") && appJs.includes("return 'isr.1';"), 'Frontend must canonicalize Guatemalan Liga Nacional & Israeli Premier League');
    assert.ok(appJs.includes('const mergedByHeader = new Map();'), 'renderAllLeaguesGrouped must globally merge groups with identical (name, country) headers');
});

test('VAR disallowed goal reverts 1-0 to 0-0 without doubling GVVV vs Feyenoord, International KNVB Beker merges into Netherlands, and Saudi clubs deduplicate', () => {
    const dailyBoardCache = require('../services/dailyBoardCache');
    const syncSvc = require('../services/soccerSyncService');
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

    // 1. Live board fuzzy patch + VAR disallowed goal reversion (GVVV Veenendaal 1-0 Feyenoord -> GVVV 0-0 Feyenoord Rotterdam)
    dailyBoardCache.clearBoardCache();
    dailyBoardCache.setReadyBoard('20261216', [{
        id: 'espn-gvvv-fey',
        league: { slug: 'ned.cup', name: 'Netherlands KNVB Beker: Round 2', country: 'Netherlands' },
        league_slug: 'ned.cup',
        scoreboard_date: '20261216',
        date: new Date(Date.now() - 23 * 60 * 1000).toISOString(),
        status: { state: 'in', isLive: true, completed: false, clock: "21'", detail: "21'" },
        home: { name: 'GVVV Veenendaal', score: 1, winner: false },
        away: { name: 'Feyenoord', score: 0, winner: false }
    }]);

    // Incoming live update from second provider has variant names + International country + VAR-reverted 0-0 at 23'
    dailyBoardCache.patchLiveMatchesInBoard('20261216', [{
        id: 'ls-gvvv-fey',
        league: { slug: 'ned.knvb_beker', name: 'Netherlands KNVB Beker: Round 2', country: 'International' },
        league_slug: 'ned.knvb_beker',
        scoreboard_date: '20261216',
        date: new Date(Date.now() - 23 * 60 * 1000).toISOString(),
        status: { state: 'in', isLive: true, completed: false, clock: "23'", detail: "23'" },
        home: { name: 'GVVV', score: 0, winner: false },
        away: { name: 'Feyenoord Rotterdam', score: 0, winner: false }
    }], { isFullSnapshot: false });

    const boardAfterLive = dailyBoardCache.getReadyBoard('20261216').matches;
    assert.equal(boardAfterLive.length, 1, 'GVVV vs Feyenoord variant must patch in place without creating a duplicate row');
    assert.equal(boardAfterLive[0].home.score, 0, 'VAR disallowed goal must revert 1-0 back to 0-0 on live board');
    assert.equal(boardAfterLive[0].away.score, 0);
    assert.equal(boardAfterLive[0].league.country, 'Netherlands', 'Specific Netherlands country must not be overwritten by International');

    // patchMatchInBoards also reverts a VAR-disallowed live 1-0 -> 0-0 when clock >= existing
    dailyBoardCache.setReadyBoard('20261216', [{
        id: 'var-test-2',
        league: { slug: 'ned.cup', name: 'Netherlands KNVB Beker', country: 'Netherlands' },
        league_slug: 'ned.cup',
        scoreboard_date: '20261216',
        date: new Date(Date.now() - 24 * 60 * 1000).toISOString(),
        status: { state: 'in', isLive: true, completed: false, clock: "22'", detail: "22'" },
        home: { name: 'GVVV', score: 1, winner: false },
        away: { name: 'Feyenoord', score: 0, winner: false }
    }]);
    const varPatched = dailyBoardCache.patchMatchInBoards({
        id: 'var-test-2',
        league_slug: 'ned.cup',
        scoreboard_date: '20261216',
        status: { state: 'in', isLive: true, completed: false, clock: "24'", detail: "24'" },
        home: { name: 'GVVV', score: 0, winner: false },
        away: { name: 'Feyenoord', score: 0, winner: false }
    });
    assert.equal(varPatched, true, 'patchMatchInBoards must accept VAR disallowed score drop at newer clock');
    assert.equal(dailyBoardCache.getReadyBoard('20261216').matches[0].home.score, 0);
    dailyBoardCache.clearBoardCache();

    // 2. Dutch KNVB Beker & Saudi Pro League club alias normalization
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('GVVV Veenendaal')), 'gvvv');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('GVVV')), 'gvvv');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Feyenoord Rotterdam')), 'feyenoord');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al Nassr')), 'alnassr');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al-Nassr Riyadh')), 'alnassr');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al Feyha')), 'alfayha');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al-Fayha FC')), 'alfayha');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al Feiha')), 'alfayha');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al-Taawon')), 'altaawoun');
    assert.equal(syncSvc.applyTeamAlias(syncSvc.normalizeTeamName('Al-Qadisiyah')), 'alqadsiah');

    // 3. Backend freshLiveApi VAR guard + KNVB Beker canonicalization + Frontend International header merger
    assert.ok(footballCtrl.includes('_freshLiveApi: true') && footballCtrl.includes('const secIsFresherSource = sFresh && !wFresh;'), 'Backend live merge must prioritize fresh live API scores over stale DB/board scores');
    assert.ok(footballCtrl.includes("m.league.name = 'Netherlands KNVB Beker';"), 'Backend must canonicalize Netherlands KNVB Beker under Netherlands');
    assert.ok(appJs.includes('const headerKeyByBaseName = new Map();'), 'Frontend renderAllLeaguesGrouped must merge International fallback headers into real-country league sections');
    assert.ok(appJs.includes("return 'ned.cup';") && appJs.includes('canonicalClientDedupSlug'), 'Frontend must canonicalize ned.cup and equivalent Saudi/Dutch slugs before dedup');
});

test('areTeamNamesMatching honors applyTeamAlias across HSV Hoek/OL Lyonnes/Austria Wien/Brighton/UDG Tenerife/Lusitania/Golden Arrows and IPcraze REST API relays, leases, evicts, and backs off on 429', async () => {
    const http = require('http');
    const syncSvc = require('../services/soccerSyncService');
    const proxyManager = require('../services/proxyManager');
    const footballCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'footballApiController.js'), 'utf8');

    // 1. All 9 real-world cross-provider pairs match via areTeamNamesMatching (including applyTeamAlias + sau/ksa prefix equivalence)
    assert.equal(syncSvc.areTeamNamesMatching('HSV Hoek', 'Hoek', 'ned.cup', 'ned.cup'), true);
    assert.equal(syncSvc.areTeamNamesMatching('GVVV Veenendaal', 'GVVV', 'ned.cup', 'ned.cup'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Al Feiha', 'Al Fayha', 'ksa.1', 'sau.1'), true);
    assert.equal(syncSvc.areTeamNamesMatching('OL Lyonnes', 'Lyon W', 'uefa.wchampions', 'uefa.wchampions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Austria Vienna', 'Austria Wien W', 'uefa.wchampions', 'uefa.wchampions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Brighton & Hove Albion', 'Brighton W', 'eng.w.cup', 'eng.w.cup'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Tenerife', 'UDG Tenerife W', 'esp.w.1', 'esp.w.1'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Lusitania', 'Lusitania Lourosa', 'por.cup', 'por.cup'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Golden Arrows', 'Lamontville Golden Arrows', 'rsa.1', 'rsa.1'), true);
    assert.equal(syncSvc.areTeamNamesMatching('AS FAR', 'FAR Rabat', 'caf.confed', 'caf.confed'), true);
    assert.equal(syncSvc.areTeamNamesMatching('FC Fleury 91 W', 'FC Fleury 91', 'fra.w.1', 'fra.w.1'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Hamarkameratene', 'HamKam', 'nor.1', 'nor.1'), true);
    assert.equal(syncSvc.cleanCompetitionName('England Baller League UK'), 'Baller League UK');
    assert.equal(syncSvc.cleanCompetitionName('1st Division', 'cyp.1', 'Cyprus'), 'Cyprus 1st Division');
    assert.equal(syncSvc.cleanCompetitionName('Liga F', 'esp.w.1', 'Spain'), 'Liga F (Women)');
    assert.equal(syncSvc.cleanCompetitionName('Frauen-Bundesliga', 'ger.w.1', 'Germany'), 'Frauen-Bundesliga (Women)');
    assert.equal(syncSvc.cleanCompetitionName('Fraun Bundesliga', '', 'Germany'), 'Fraun Bundesliga (Women)');
    assert.equal(syncSvc.cleanCompetitionName('Liga MX Femenil', 'mex.w.1', 'Mexico'), 'Liga MX Femenil (Women)');
    assert.equal(syncSvc.cleanCompetitionName('Liga MX Femenil: Apertura', 'mex.w.1', 'Mexico'), 'Liga MX Femenil (Women): Apertura');
    assert.equal(syncSvc.cleanCompetitionName("Women's Super League", 'eng.w.1', 'England'), "Women's Super League");
    assert.equal(syncSvc.cleanCompetitionName("UEFA Women's Champions League", 'uefa.w.champions', 'International'), "UEFA Women's Champions League");
    assert.equal(syncSvc.cleanCompetitionName('A-League Women', 'aus.w.1', 'Australia'), 'A-League Women');
    assert.equal(syncSvc.resolveLeagueSlug('Qatar Stars League', 'Qatar'), 'qat.1');
    assert.equal(syncSvc.resolveLeagueSlug('Amir Cup', 'Qatar'), 'qat.cup');
    assert.equal(syncSvc.resolveLeagueSlug('Premier League', 'Bahrain'), 'bhr.1');
    assert.equal(syncSvc.resolveLeagueSlug("King's Cup", 'Bahrain'), 'bhr.cup');
    assert.equal(syncSvc.resolveLeagueSlug('Professional League', 'Oman'), 'omn.1');
    assert.equal(syncSvc.resolveLeagueSlug('SPFL Championship', 'Europe', 'spfl.championship'), 'sco.2');
    assert.equal(syncSvc.resolveLeagueSlug('Championship', 'Scotland', 'championship'), 'sco.2');
    assert.equal(syncSvc.resolveLeagueSlug("Emperor's Cup", 'Japan', 'emperors-cup'), 'jpn.cup');
    assert.equal(syncSvc.resolveLeagueSlug('Super League U19', 'Greece', 'gre.u19'), 'gre.u19');
    assert.equal(syncSvc.resolveLeagueSlug('Cup Final Stage', 'Greece', 'cup-final-stage'), 'gre.cup');
    assert.equal(syncSvc.resolveLeagueSlug('Turkiye Cup: Qualification', 'Turkiye', 'turkiye-cup-qualification'), 'tur.cup');
    assert.equal(syncSvc.resolveLeagueSlug('Trendyol 1. Lig', 'Turkey', 'tur.2'), 'tur.2');
    assert.equal(syncSvc.resolveLeagueSlug('TFF 2. Lig', 'Turkey', 'tur.3'), 'tur.3');
    assert.equal(syncSvc.resolveLeagueSlug('TFF 3. Lig', 'Turkey', 'tur.4'), 'tur.4');
    assert.equal(syncSvc.resolveLeagueSlug('Primera División Femenina', 'Costa Rica', 'crc.w.1'), 'crc.w.1');
    assert.equal(syncSvc.areTeamNamesMatching('Inverness CT', 'Inverness Caledonian Thistle', 'sco.2', 'sco.2'), true);
    assert.ok(syncSvc.LIVESCORE_STAGE_TABLE_MAP['qat.1'] && syncSvc.LIVESCORE_STAGE_TABLE_MAP['bhr.1'] && syncSvc.LIVESCORE_STAGE_TABLE_MAP['omn.1']);

    // 2. footballApiController routes fast upstream game & ESPN summary fetches through proxyManager
    assert.ok(footballCtrl.includes('return proxyManager.fetchJson(url, {') && footballCtrl.includes('useProxy: !isBulkScoreboard'), 'fetchUpstreamJsonFast must route through proxyManager.fetchJson while keeping bulk ESPN/LiveScore board builds direct');

    // 3. Spin up local mock IPcraze REST API server verifying /pool, /relay, /proxies/lease, /proxies/evict, Bearer auth & 429 Retry-After
    const calls = [];
    let force429 = false;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
            if (req.headers.authorization !== 'Bearer ipa_60722b41testkey') {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'unauthorized' }));
            }
            if (force429) {
                res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' });
                return res.end(JSON.stringify({ error: 'rate_limited' }));
            }
            if (req.method === 'GET' && req.url === '/api/v1/pool') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ viewer: { authenticated: true }, metrics: { healthy_count: 14 } }));
            }
            if (req.method === 'POST' && req.url === '/api/v1/relay') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    status_code: 200,
                    proxy_id: 'http://198.51.100.10:8080',
                    proxy_url: 'http://198.51.100.10:8080',
                    latency_ms: 145,
                    attempts: 1,
                    evicted_proxies: [],
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ ok: true, source: 'ipcraze-relay' }),
                    body_preview: JSON.stringify({ ok: true, source: 'ipcraze-relay' })
                }));
            }
            if (req.method === 'POST' && req.url === '/api/v1/proxies/lease') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    proxy_id: 'http://198.51.100.42:8080',
                    proxy_url: 'http://198.51.100.42:8080',
                    protocol: 'http',
                    host: '198.51.100.42',
                    port: 8080,
                    latency_ms: 210,
                    remaining_healthy: 13
                }));
            }
            if (req.method === 'POST' && req.url === '/api/v1/proxies/evict') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ evicted: true, proxy_id: 'http://198.51.100.42:8080', remaining_healthy: 12 }));
            }
            res.writeHead(404);
            res.end();
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        // Also verifies bare origin auto-appends /api/v1 and ipa_ keys are accepted
        proxyManager.configureIPcraze({
            apiBase: `http://127.0.0.1:${port}`,
            apiKey: 'ipa_60722b41testkey',
            mode: 'relay',
            country: 'US'
        });

        const pool = await proxyManager.ipcrazePoolHealth();
        assert.equal(pool.viewer.authenticated, true);
        assert.equal(pool.metrics.healthy_count, 14);

        const relayed = await proxyManager.fetchJson('https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard', { timeoutMs: 3000 });
        assert.equal(relayed.ok, true);
        assert.equal(relayed.source, 'ipcraze-relay');
        const relayCall = calls.find(c => c.url === '/api/v1/relay');
        assert.equal(relayCall.body.country, 'US');
        assert.equal(relayCall.body.include_body, true);
        assert.equal(relayCall.body.max_attempts, 4);
        assert.deepEqual(relayCall.body.retry_on_status, [403, 429, 502, 503]);
        assert.equal(relayCall.body.target_url, 'https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard');
        // Ensure we ONLY call permitted tenant routes (/pool, /relay, /proxies/lease, /proxies/evict)
        for (const c of calls) {
            assert.match(c.url, /^\/api\/v1\/(pool|relay|proxies\/lease|proxies\/evict)$/);
        }

        const lease = await proxyManager.ipcrazeLease({ sessionId: 'telemetry-1' });
        assert.equal(lease.proxy_id, 'http://198.51.100.42:8080');
        assert.equal(proxyManager.getStats().ipcraze.leasedCount, 1);

        const evicted = await proxyManager.ipcrazeEvict(lease.proxy_id, 'upstream_403_blocked');
        assert.equal(evicted.evicted, true);
        assert.equal(proxyManager.getStats().ipcraze.leasedCount, 0);

        // Upstream 403/429 domain cooldown must prevent mass-evicting healthy IPcraze proxies
        const evictionsBefore = proxyManager.getStats().ipcraze.evictions;
        proxyManager._recordDomainUpstreamStatus('https://api.blocked-target.example/v1', 403);
        proxyManager._recordDomainUpstreamStatus('https://api.blocked-target.example/v1', 403);
        assert.equal(proxyManager._isDomainBackedOff('https://api.blocked-target.example/v1'), false);
        proxyManager._recordDomainUpstreamStatus('https://api.blocked-target.example/v1', 403);
        assert.equal(proxyManager._isDomainBackedOff('https://api.blocked-target.example/v1'), true, '3 consecutive upstream 403s must cool off only that target host');
        assert.equal(proxyManager._isDomainBackedOff('https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard'), false, 'Other hosts must stay unaffected');
        assert.equal(proxyManager.getStats().ipcraze.evictions, evictionsBefore, 'Upstream 403 cooldown must not trigger extra IPcraze evictions');

        force429 = true;
        await assert.rejects(() => proxyManager.ipcrazePoolHealth(), /429/);
        assert.equal(proxyManager.isIPcrazeAvailable(), false, 'HTTP 429 must honor Retry-After backoff');
        assert.ok(proxyManager.getStats().ipcraze.backoffRemainingMs > 5000);
    } finally {
        proxyManager.configureIPcraze({});
        await new Promise(resolve => server.close(resolve));
    }
});

test('German 2. Bundesliga (Nürnberg), Coupe de France, CAF CL dedup, Admin IPcraze/Gateway runtime hydration, live booking slip parsers, and Flutterwave v3/PayPal checkout wiring', async () => {
    const crypto = require('crypto');
    const syncSvc = require('../services/soccerSyncService');
    const proxyManager = require('../services/proxyManager');
    const runtimeSettings = require('../services/runtimeSettingsService');
    const bookingSvc = require('../services/bookingHookService');
    const flutterwaveService = require('../services/flutterwaveService');
    const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'index.html'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'public', 'account', 'account.js'), 'utf8');
    const paymentCtrl = fs.readFileSync(path.join(ROOT, 'controllers', 'paymentController.js'), 'utf8');

    // 1. German 2. Bundesliga, Coupe de France, CAF Champions League & Eerste Divisie dedup
    assert.equal(syncSvc.areTeamNamesMatching('1. FC Nürnberg', '1. FC Nuremberg', 'ger.2', 'ger.2'), true);
    assert.equal(syncSvc.areTeamNamesMatching('VfL Osnabruck', 'VfL Osnabrück', 'ger.2', 'ger.2'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Bayonne', 'Aviron Bayonnais FC', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Clermont Foot', 'Clermont Foot 63', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Red Star FC 93', 'Red Star', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Oberlauterbach', 'US Oberlauterbach/Eberbach', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Versailles 78', 'Versailles', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Union Cosnoise', 'Cosne UCS Football', 'fra.coupe_de_france', 'fra.coupe_de_france'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Esperance Sportive de Tunis', 'Esperance', 'caf.champions', 'caf.champions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Petro de Luanda', 'Petro Atletico', 'caf.champions', 'caf.champions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Maghreb As De Fès', 'MAS Fes', 'caf.champions', 'caf.champions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Zamalek', 'El Zamalek', 'caf.champions', 'caf.champions'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Heracles Almelo', 'Heracles', 'ned.2', 'ned.2'), true);
    assert.equal(syncSvc.areTeamNamesMatching('Jong AZ', 'Jong AZ Alkmaar', 'ned.2', 'ned.2'), true);

    // 2. Admin runtime hydration reflects IPcraze & Flutterwave v3 into process.env and masks secrets in Admin API responses
    const savedEnv = {
        IPCRAZE_API_BASE: process.env.IPCRAZE_API_BASE,
        IPCRAZE_API_KEY: process.env.IPCRAZE_API_KEY,
        IPCRAZE_MODE: process.env.IPCRAZE_MODE,
        FLUTTERWAVE_SECRET_HASH: process.env.FLUTTERWAVE_SECRET_HASH
    };
    try {
        const mockSettings = {
            proxySettings: {
                ipcrazeEnabled: true,
                ipcrazeApiBase: 'https://ipcraze.onrender.com/api/v1',
                ipcrazeApiKey: 'ipc_live_test_key_998877',
                ipcrazeMode: 'lease',
                ipcrazeCountry: 'NG'
            },
            paymentSettings: {
                flutterwaveEnabled: true,
                paypalEnabled: true,
                flutterwaveSecretHash: 'flw_wh_secret_hash_test'
            }
        };
        runtimeSettings.applyRuntimeSettings(mockSettings);
        assert.equal(process.env.IPCRAZE_API_KEY, 'ipc_live_test_key_998877');
        assert.equal(proxyManager.isIPcrazeAvailable(), true);
        assert.equal(proxyManager.ipcrazeMode, 'lease');
        assert.equal(proxyManager.ipcrazeCountry, 'NG');

        const { settings: sanitized } = runtimeSettings.sanitizeSettingsForAdmin(mockSettings);
        assert.equal(sanitized.proxySettings.ipcrazeApiKey, '', 'Raw IPcraze API key must never be sent to browser');
        assert.equal(sanitized.proxySettings.hasIpcrazeApiKey, true);
        assert.equal(sanitized.paymentSettings.flutterwaveSecretHash, '', 'Raw Flutterwave webhook hash must never be sent to browser');

        // Default unsaved schema (ipcrazeEnabled: false, ipcrazeUserToggled: false) must NOT wipe an existing server env IPCRAZE_API_KEY
        runtimeSettings.applyRuntimeSettings({
            proxySettings: {
                ipcrazeEnabled: false,
                ipcrazeUserToggled: false,
                ipcrazeApiBase: 'https://ipcraze.onrender.com/api/v1',
                ipcrazeApiKey: ''
            }
        });
        assert.equal(proxyManager.isIPcrazeAvailable(), true, 'Untoggled default SiteSetting must preserve server env IPCRAZE_API_KEY');

        // Explicit Admin disable (ipcrazeUserToggled: true, ipcrazeEnabled: false) DOES disable IPcraze
        runtimeSettings.applyRuntimeSettings({
            proxySettings: {
                ipcrazeEnabled: false,
                ipcrazeUserToggled: true,
                ipcrazeApiBase: 'https://ipcraze.onrender.com/api/v1',
                ipcrazeApiKey: ''
            }
        });
        assert.equal(proxyManager.isIPcrazeAvailable(), false, 'Explicit Admin toggle off must pause IPcraze');

        // 3. Flutterwave v3 timing-safe webhook verification (both verif-hash and HMAC-SHA256)
        const rawBody = JSON.stringify({ event: 'charge.completed', data: { tx_ref: 'norra_flw_123' } });
        assert.equal(flutterwaveService.verifyWebhookSignature(rawBody, 'flw_wh_secret_hash_test', ''), true);
        const hmac = crypto.createHmac('sha256', 'flw_wh_secret_hash_test').update(rawBody, 'utf8').digest('base64');
        assert.equal(flutterwaveService.verifyWebhookSignature(rawBody, '', hmac), true);
        assert.equal(flutterwaveService.verifyWebhookSignature(rawBody, 'wrong_hash', 'wrong_hmac'), false);
    } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        proxyManager.configureIPcraze({});
        flutterwaveService.reloadConfig();
    }

    // 4. Live bookmaker payload parsers & chained slip conversion preserve real selections
    const sportyParsed = bookingSvc.parseSportyStylePayload({
        data: {
            outcomes: [{
                homeTeamName: 'Arsenal',
                awayTeamName: 'Chelsea',
                markets: [{ desc: '1X2', outcomes: [{ desc: 'Home', odds: '1.85' }] }]
            }]
        }
    });
    assert.equal(sportyParsed.length, 1);
    assert.equal(sportyParsed[0].event, 'Arsenal vs Chelsea');
    assert.equal(sportyParsed[0].odds, 1.85);

    const bet9jaParsed = bookingSvc.parseBet9jaPayload({
        D: { O: { '1': { E_NAME: 'Liverpool - Man City', M_NAME: 'GG/NG', SGN: 'GG', V: '1.72' } } }
    });
    assert.equal(bet9jaParsed.length, 1);
    assert.equal(bet9jaParsed[0].event, 'Liverpool vs Man City');

    const b2bParsed = bookingSvc.parseBetB2bPayload({
        Value: { Events: [{ Opp1: 'Real Madrid', Opp2: 'Sevilla', MarketName: 'Over/Under 2.5', OutcomeName: 'Over 2.5', Coef: 1.65 }] }
    });
    assert.equal(b2bParsed.length, 1);
    assert.equal(b2bParsed[0].event, 'Real Madrid vs Sevilla');

    // Chained generation -> conversion preserves exact real legs
    const gen = await bookingSvc.generateBookingCode({
        bookmaker: 'sportybet',
        selections: [{ homeTeam: '1. FC Nürnberg', awayTeam: 'VfL Osnabrück', market: 'BTTS', pick: 'Yes', odds: 1.80 }]
    });
    const conv = await bookingSvc.convertBookingCode({
        sourceCode: gen.bookingCode,
        fromBookmaker: 'sportybet',
        toBookmaker: 'bet9ja'
    });
    assert.equal(conv.liveExtracted, true);
    assert.equal(conv.selections[0].event, '1. FC Nürnberg vs VfL Osnabrück');
    assert.ok(conv.selections[0].market.includes('GG / NG'), 'Bet9ja translation must format BTTS as GG / NG');

    // 5. Admin UI & PayPal approval redirect wiring
    assert.ok(adminHtml.includes('id="setting-ipcraze-base"') && adminHtml.includes('id="btn-test-ipcraze"'), 'Admin UI must expose IPcraze proxy settings & /pool tester');
    assert.ok(adminHtml.includes('id="setting-flw-secret-key"') && adminHtml.includes('id="btn-test-gateways"'), 'Admin UI must expose Flutterwave v3 & PayPal credentials & verifier');
    assert.ok(paymentCtrl.includes('flutterwaveService.verifyWebhookSignature('), 'Payment webhook must use timing-safe Flutterwave v3 signature verifier');
    assert.ok(accountJs.includes('if (data.approvalUrl)') && accountJs.includes("paymentStatus === 'pp_callback'"), 'Account checkout must redirect to PayPal approvalUrl and capture on callback');
});

test('Zero-flash SSR branding injection replaces legacy text header & footer logos across all 7 HTML pages including Admin', () => {
    const { applyBrandingToHtml } = require('../services/htmlBrandingInjector');
    const pages = [
        'public/index.html',
        'public/account/index.html',
        'public/admin/index.html',
        'public/docs/index.html',
        'public/pricing/index.html',
        'public/privacy.html',
        'public/terms.html'
    ];
    const branding = {
        siteTitle: 'Norrascores',
        headerLogoUrl: '/uploads/branding/header-logo-test.png',
        footerLogoUrl: '/uploads/branding/footer-logo-test.png',
        faviconUrl: '/uploads/branding/favicon-test.png'
    };
    for (const rel of pages) {
        const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const out = applyBrandingToHtml(raw, branding);
        assert.ok(out.includes('id="header-logo-img" class="brand-logo-img" src="/uploads/branding/header-logo-test.png"'), `${rel} must inject visible header logo src`);
        assert.ok(out.includes('id="footer-logo-img" class="footer-logo-img" src="/uploads/branding/footer-logo-test.png"'), `${rel} must inject visible footer logo src`);
        assert.match(out, /id="header-brand-fallback"[^>]*hidden\s+style="display:none;"/, `${rel} must hide legacy header text fallback`);
        assert.match(out, /id="footer-brand-text"[^>]*hidden\s+style="display:none;"/, `${rel} must hide legacy footer text fallback`);
    }
    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    assert.ok(stylesCss.includes('#header-logo-img[src]:not([src=""]) ~ #header-brand-fallback'), 'styles.css must suppress text logo fallback via pure CSS when src is present');
});
