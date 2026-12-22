/**
 * Multi-Provider H2H Aggregator Service
 *
 * Delegates historical Head-to-Head resolution across:
 *  1. SportScore.com Open API (verified team slug resolution -> up to 20 historical meetings)
 *  2. TheSportsDB Open API (human-readable Home_vs_Away lookup -> supplies both fallback meetings
 *     AND canonical full club names that unlock SportScore slugs for abbreviated teams)
 */
const proxyManager = require('./proxyManager');
const { fetchSportScoreH2H, normalizeKey } = require('./sportScoreService');

const THESPORTSDB_KEY = process.env.THESPORTSDB_API_KEY || '123';
const THESPORTSDB_BASE = `https://www.thesportsdb.com/api/v1/json/${THESPORTSDB_KEY}`;
const UA = 'NorraScores/2.2 (+https://scores.mynorra.xyz; H2H aggregator)';

const aggregatedH2hCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 60 * 1000;

function fetchJson(url, timeoutMs = 5000) {
    return proxyManager.fetchJson(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        timeoutMs,
        raceProxy: true
    }).catch(() => null);
}

function cleanQueryTeam(name = '') {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9\s-]/g, ' ')
        .trim()
        .replace(/\s+/g, '_');
}

const TSDB_TEAM_ALIASES = {
    'internazionale': 'Inter',
    'inter milan': 'Inter',
    'sporting braga': 'Braga',
    'sc braga': 'Braga',
    'athletic club': 'Athletic Bilbao',
    'atletico de madrid': 'Atletico Madrid',
    'man utd': 'Manchester United',
    'manchester utd': 'Manchester United',
    'man city': 'Manchester City',
    'psg': 'Paris SG',
    'paris saint-germain': 'Paris SG',
    'bayern munchen': 'Bayern Munich',
    'bayern munich': 'Bayern Munich'
};

async function fetchTheSportsDbH2H(homeName, awayName) {
    const hKey = String(homeName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const aKey = String(awayName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const hAlt = TSDB_TEAM_ALIASES[hKey] || null;
    const aAlt = TSDB_TEAM_ALIASES[aKey] || null;

    const hQ = cleanQueryTeam(homeName);
    const aQ = cleanQueryTeam(awayName);
    if (!hQ || !aQ) return { matches: [], canonicalHome: null, canonicalAway: null };

    const urlSet = new Set([
        `${THESPORTSDB_BASE}/searchevents.php?e=${encodeURIComponent(`${hQ}_vs_${aQ}`)}`,
        `${THESPORTSDB_BASE}/searchevents.php?e=${encodeURIComponent(`${aQ}_vs_${hQ}`)}`
    ]);
    if (hAlt || aAlt) {
        const hAltQ = cleanQueryTeam(hAlt || homeName);
        const aAltQ = cleanQueryTeam(aAlt || awayName);
        urlSet.add(`${THESPORTSDB_BASE}/searchevents.php?e=${encodeURIComponent(`${hAltQ}_vs_${aAltQ}`)}`);
        urlSet.add(`${THESPORTSDB_BASE}/searchevents.php?e=${encodeURIComponent(`${aAltQ}_vs_${hAltQ}`)}`);
    }
    const results = await Promise.all(Array.from(urlSet).map((u) => fetchJson(u, 4500)));

    const seen = new Set();
    const matches = [];
    let canonicalHome = null;
    let canonicalAway = null;
    const hNorm = normalizeKey(homeName);
    const aNorm = normalizeKey(awayName);

    for (const payload of results) {
        const events = Array.isArray(payload?.event) ? payload.event : [];
        for (const ev of events) {
            if (!ev || String(ev.strSport || '').toLowerCase() !== 'soccer') continue;
            const evH = String(ev.strHomeTeam || '').trim();
            const evA = String(ev.strAwayTeam || '').trim();
            if (!evH || !evA) continue;

            // Capture richer canonical club names (e.g. "Brighton" -> "Brighton and Hove Albion")
            const evHNorm = normalizeKey(evH);
            const evANorm = normalizeKey(evA);
            if (!canonicalHome && (evHNorm.includes(hNorm) || hNorm.includes(evHNorm)) && evH.length > homeName.length) {
                canonicalHome = evH;
            } else if (!canonicalHome && (evANorm.includes(hNorm) || hNorm.includes(evANorm)) && evA.length > homeName.length) {
                canonicalHome = evA;
            }
            if (!canonicalAway && (evANorm.includes(aNorm) || aNorm.includes(evANorm)) && evA.length > awayName.length) {
                canonicalAway = evA;
            } else if (!canonicalAway && (evHNorm.includes(aNorm) || aNorm.includes(evHNorm)) && evH.length > awayName.length) {
                canonicalAway = evH;
            }

            if (ev.intHomeScore == null || ev.intAwayScore == null || ev.intHomeScore === '' || ev.intAwayScore === '') continue;
            const id = String(ev.idEvent || `${evH}_${evA}_${ev.dateEvent}`);
            if (seen.has(id)) continue;
            seen.add(id);

            matches.push({
                url: `tsdb:${id}`,
                home: evH,
                away: evA,
                home_score: Number(ev.intHomeScore),
                away_score: Number(ev.intAwayScore),
                home_logo: ev.strHomeTeamBadge || '',
                away_logo: ev.strAwayTeamBadge || '',
                time: ev.strTimestamp || (ev.dateEvent ? `${ev.dateEvent}T12:00:00Z` : new Date().toISOString()),
                competition: ev.strLeague || 'League',
                source: 'thesportsdb'
            });
        }
    }

    return { matches, canonicalHome, canonicalAway };
}

/**
 * Fetch best available H2H history by delegating across SportScore + TheSportsDB.
 */
async function fetchAggregatedH2H({ homeName, awayName, forceRefresh = false } = {}) {
    if (!homeName || !awayName) return null;
    const cacheKey = [normalizeKey(homeName), normalizeKey(awayName)].sort().join('::');
    if (!forceRefresh && aggregatedH2hCache.has(cacheKey)) {
        const cached = aggregatedH2hCache.get(cacheKey);
        const ttl = cached.data?.matches?.length ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS;
        if (Date.now() - cached.ts < ttl) return cached.data;
    }

    // Run SportScore + TheSportsDB IN PARALLEL so neither stalls the other
    const [ssPrimary, tsdb] = await Promise.all([
        fetchSportScoreH2H({ homeName, awayName }).catch(() => null),
        fetchTheSportsDbH2H(homeName, awayName).catch(() => ({ matches: [] }))
    ]);
    let ssData = ssPrimary;
    const mergedByKey = new Map();
    const addMatch = (m) => {
        if (!m) return;
        const day = m.time ? String(m.time).slice(0, 10) : '';
        const pair = [normalizeKey(m.home), normalizeKey(m.away)].sort().join('_vs_');
        const key = `${day}_${pair}`;
        if (!mergedByKey.has(key)) mergedByKey.set(key, m);
    };

    if (ssData?.matches?.length) {
        for (const m of ssData.matches) addMatch(m);
    }
    for (const m of (tsdb?.matches || [])) addMatch(m);

    // If TheSportsDB uncovered fuller canonical club names and SportScore had < 3 matches, retry SportScore once
    const retryHome = tsdb?.canonicalHome || homeName;
    const retryAway = tsdb?.canonicalAway || awayName;
    if (mergedByKey.size < 3 && (retryHome !== homeName || retryAway !== awayName)) {
        const ssRetry = await fetchSportScoreH2H({ homeName: retryHome, awayName: retryAway }).catch(() => null);
        if (ssRetry?.matches?.length) {
            for (const m of ssRetry.matches) addMatch(m);
            if (!ssData) ssData = ssRetry;
        }
    }

    const matches = Array.from(mergedByKey.values()).sort((a, b) => new Date(b.time) - new Date(a.time));
    const result = matches.length > 0 ? {
        summary: ssData?.summary || { meetings: matches.length },
        matches,
        sources: Array.from(new Set(matches.map((m) => m.source || 'sportscore')))
    } : null;

    if (result) {
        if (aggregatedH2hCache.size >= 400) {
            aggregatedH2hCache.delete(aggregatedH2hCache.keys().next().value);
        }
        aggregatedH2hCache.set(cacheKey, { ts: Date.now(), data: result });
    }
    return result;
}

module.exports = {
    fetchAggregatedH2H,
    fetchTheSportsDbH2H
};
