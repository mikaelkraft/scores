/**
 * SportScore.com supplemental feed — crests + match telemetry.
 * Does NOT replace LiveScore/ESPN; only enriches missing logos/events/stats.
 * Free tier requires visible dofollow attribution (handled via partnerAttributions footer).
 * Docs: https://sportscore.com/developers/
 */
const proxyManager = require('./proxyManager');

const BASE = process.env.SPORTSCORE_API_BASE || 'https://sportscore.com';
const UA = process.env.SPORTSCORE_UA || 'NorraScores/2.2 (+https://scores.mynorra.xyz; supplemental feed)';

/** @type {{ timestamp: number, matches: any[], logoByTeam: Map<string,string> }} */
const cache = {
    timestamp: 0,
    matches: [],
    logoByTeam: new Map(),
    inFlight: null
};

const CACHE_TTL_MS = 60 * 1000;

function normalizeKey(name = '') {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\b(fc|cf|sc|ac|cd|afc|fk|sk|sv|ssc|as|rc|ud|rb|club|calcio|women|woman|w|u21|u-21|u20)\b/gi, '')
        .replace(/[^a-z0-9]/g, '')
        .trim();
}

function fetchJson(url, timeoutMs = 6000) {
    return proxyManager.fetchJson(url, {
        headers: {
            'User-Agent': UA,
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, deflate'
        },
        timeoutMs,
        raceProxy: true
    }).catch(() => null);
}

function indexLogosFromMatches(matches = []) {
    for (const m of matches) {
        const hKey = normalizeKey(m.home);
        const aKey = normalizeKey(m.away);
        if (hKey && m.home_logo) cache.logoByTeam.set(hKey, m.home_logo);
        if (aKey && m.away_logo) cache.logoByTeam.set(aKey, m.away_logo);
    }
}

const EAST_AFRICA_ANCHOR_SLUGS = [
    'vipers-sc', 'kcca-fc', 'sc-villa', 'ura-fc', 'express-fc', 'kitara-fc', 'bul-fc', 'maroons-fc',
    'apr-fc', 'rayon-sports', 'young-africans', 'simba-sc', 'azam-fc'
];

/**
 * Refresh live/recent football matches from SportScore (additive cache).
 */
async function refreshSportScoreMatches(limit = 50) {
    if (cache.inFlight) return cache.inFlight;
    cache.inFlight = (async () => {
        try {
            const [data, ...teamPayloads] = await Promise.all([
                fetchJson(`${BASE}/api/widget/matches/?sport=football&limit=${Math.min(50, Math.max(1, limit))}`, 7000),
                ...EAST_AFRICA_ANCHOR_SLUGS.map(s => fetchJson(`${BASE}/api/widget/team/?sport=football&slug=${encodeURIComponent(s)}`, 3500).catch(() => null))
            ]);
            const baseMatches = Array.isArray(data?.matches) ? data.matches : [];
            const nowMs = Date.now();
            const seenKeys = new Set(baseMatches.map(m => String(m.url || `${m.home}::${m.away}::${m.time}`)));
            const merged = [...baseMatches];
            for (const tp of teamPayloads) {
                for (const tm of (Array.isArray(tp?.matches) ? tp.matches : [])) {
                    const ts = tm?.time ? Date.parse(String(tm.time)) : NaN;
                    const isLive = /^(live|inprogress|in_progress)/i.test(String(tm?.status || ''));
                    if (!isLive && (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 18 * 3600 * 1000)) continue;
                    const k = String(tm.url || `${tm.home}::${tm.away}::${tm.time}`);
                    if (!seenKeys.has(k)) {
                        seenKeys.add(k);
                        merged.push(tm);
                    }
                }
            }
            if (merged.length) {
                cache.matches = merged;
                cache.timestamp = Date.now();
                indexLogosFromMatches(merged);
            }
            return merged;
        } finally {
            cache.inFlight = null;
        }
    })();
    return cache.inFlight;
}

async function ensureSportScoreCache() {
    if (Date.now() - cache.timestamp < CACHE_TTL_MS && cache.matches.length) {
        return cache.matches;
    }
    return refreshSportScoreMatches(50);
}

function lookupTeamLogo(teamName) {
    if (!teamName) return '';
    const key = normalizeKey(teamName);
    if (!key) return '';
    if (cache.logoByTeam.has(key)) return cache.logoByTeam.get(key);
    // soft containment match
    for (const [k, url] of cache.logoByTeam.entries()) {
        if (k.length >= 5 && (key.includes(k) || k.includes(key))) return url;
    }
    return '';
}

/**
 * Enrich a match-like object (home/away with name/logo) in-place with SportScore logos when missing.
 */
function enrichMatchLogos(match) {
    if (!match) return match;
    const home = match.home || {};
    const away = match.away || {};
    const hName = home.displayName || home.display_name || home.name || '';
    const aName = away.displayName || away.display_name || away.name || '';
    if (hName && (!home.logo || /placeholder|default|unknown/i.test(String(home.logo)))) {
        const logo = lookupTeamLogo(hName);
        if (logo) {
            home.logo = logo;
            if (home.team) home.team.logo = logo;
        }
    }
    if (aName && (!away.logo || /placeholder|default|unknown/i.test(String(away.logo)))) {
        const logo = lookupTeamLogo(aName);
        if (logo) {
            away.logo = logo;
            if (away.team) away.team.logo = logo;
        }
    }
    // competitors shape
    const comps = match.competitions?.[0]?.competitors || [];
    for (const c of comps) {
        const n = c.team?.displayName || c.team?.name || '';
        if (n && (!c.team?.logo || /placeholder|default|unknown/i.test(String(c.team.logo)))) {
            const logo = lookupTeamLogo(n);
            if (logo && c.team) c.team.logo = logo;
        }
    }
    return match;
}

function enrichMatchesLogos(matches = []) {
    return (matches || []).map((m) => enrichMatchLogos(m));
}

function slugifyTeamPair(home, away) {
    const s = (n) => String(n || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const h = s(home);
    const a = s(away);
    if (!h || !a) return '';
    return `${h}-vs-${a}`;
}

/**
 * Canonical short-name -> SportScore slug aliases so LiveScore/ESPN abbreviations
 * (e.g. "Brighton", "Wolves", "Spurs", "PSG", "Inter") resolve cleanly to SportScore's exact slugs.
 */
const TEAM_SLUG_ALIASES = {
    'barcelona': ['fc-barcelona', 'barcelona'],
    'villarreal': ['villarreal-cf', 'villarreal'],
    'osasuna': ['ca-osasuna', 'osasuna'],
    'malaga': ['malaga-cf', 'malaga'],
    'sevilla': ['sevilla-fc', 'sevilla'],
    'valencia': ['valencia-cf', 'valencia'],
    'getafe': ['getafe', 'getafe-cf'],
    'girona': ['girona-fc', 'girona'],
    'elche': ['elche-cf', 'elche'],
    'granada': ['granada-cf', 'granada'],
    'cadiz': ['cadiz-cf', 'cadiz'],
    'levante': ['levante-ud', 'levante'],
    'las-palmas': ['ud-las-palmas', 'las-palmas'],
    'almeria': ['ud-almeria', 'almeria'],
    'brighton': ['brighton-hove-albion'],
    'brighton-and-hove-albion': ['brighton-hove-albion'],
    'hull': ['hull-city'],
    'wolves': ['wolverhampton-wanderers'],
    'wolverhampton': ['wolverhampton-wanderers'],
    'spurs': ['tottenham-hotspur'],
    'tottenham': ['tottenham-hotspur'],
    'west-ham': ['west-ham-united'],
    'newcastle': ['newcastle-united'],
    'man-city': ['manchester-city'],
    'man-utd': ['manchester-united'],
    'man-united': ['manchester-united'],
    'nottm-forest': ['nottingham-forest'],
    'nottingham': ['nottingham-forest'],
    'leicester': ['leicester-city'],
    'leeds': ['leeds-united'],
    'ipswich': ['ipswich-town'],
    'luton': ['luton-town'],
    'norwich': ['norwich-city'],
    'coventry': ['coventry-city'],
    'sheffield-utd': ['sheffield-united'],
    'sheffield-wed': ['sheffield-wednesday'],
    'west-brom': ['west-bromwich-albion'],
    'wba': ['west-bromwich-albion'],
    'qpr': ['queens-park-rangers'],
    'bournemouth': ['afc-bournemouth'],
    'crystal-palace': ['crystal-palace'],
    'blackburn': ['blackburn-rovers'],
    'bolton': ['bolton-wanderers'],
    'derby': ['derby-county'],
    'stoke': ['stoke-city'],
    'swansea': ['swansea-city'],
    'cardiff': ['cardiff-city'],
    'birmingham': ['birmingham-city'],
    'bristol-city': ['bristol-city'],
    'preston': ['preston-north-end'],
    'huddersfield': ['huddersfield-town'],
    'charlton': ['charlton-athletic'],
    'wigan': ['wigan-athletic'],
    'plymouth': ['plymouth-argyle'],
    'inter': ['inter-milan', 'internazionale'],
    'internazionale': ['inter-milan', 'inter'],
    'inter-milan': ['inter-milan', 'inter'],
    'ac-milan': ['ac-milan', 'milan'],
    'milan': ['ac-milan'],
    'verona': ['hellas-verona'],
    'roma': ['as-roma'],
    'lazio': ['ss-lazio', 'lazio'],
    'napoli': ['ssc-napoli', 'napoli'],
    'juventus': ['juventus', 'juventus-fc'],
    'atalanta': ['atalanta', 'atalanta-bc'],
    'braga': ['sporting-braga', 'sc-braga', 'braga'],
    'sporting-braga': ['sporting-braga', 'braga'],
    'sporting': ['sporting-cp', 'sporting-lisbon'],
    'sporting-cp': ['sporting-cp', 'sporting-lisbon'],
    'porto': ['fc-porto', 'porto'],
    'benfica': ['sl-benfica', 'benfica'],
    'bayern-munich': ['fc-bayern-munchen', 'bayern-munich'],
    'psg': ['paris-saint-germain'],
    'paris-sg': ['paris-saint-germain'],
    'marseille': ['olympique-marseille', 'olympique-de-marseille'],
    'monaco': ['as-monaco', 'monaco'],
    'st-etienne': ['as-saint-etienne', 'saint-etienne'],
    'saint-etienne': ['as-saint-etienne', 'saint-etienne'],
    'atletico': ['atletico-madrid'],
    'atletico-de-madrid': ['atletico-madrid'],
    'atl-madrid': ['atletico-madrid'],
    'athletic': ['athletic-bilbao', 'athletic-club'],
    'athletic-club': ['athletic-bilbao', 'athletic-club'],
    'betis': ['real-betis'],
    'celta': ['celta-vigo', 'rc-celta-de-vigo'],
    'sociedad': ['real-sociedad'],
    'alaves': ['deportivo-alaves'],
    'espanyol': ['rcd-espanyol', 'espanyol'],
    'mallorca': ['rcd-mallorca', 'mallorca'],
    'rayo': ['rayo-vallecano'],
    'valladolid': ['real-valladolid'],
    'oviedo': ['real-oviedo'],
    'racing-santander': ['racing-santander', 'racing-de-santander'],
    'dortmund': ['borussia-dortmund'],
    'gladbach': ['borussia-monchengladbach'],
    'm-gladbach': ['borussia-monchengladbach'],
    'leverkusen': ['bayer-leverkusen', 'bayer-04-leverkusen'],
    'leipzig': ['rb-leipzig'],
    'frankfurt': ['eintracht-frankfurt'],
    'stuttgart': ['vfb-stuttgart'],
    'bremen': ['werder-bremen', 'sv-werder-bremen'],
    'freiburg': ['sc-freiburg'],
    'hoffenheim': ['tsg-hoffenheim', 'hoffenheim'],
    'mainz': ['mainz-05', 'fsv-mainz-05'],
    'augsburg': ['fc-augsburg'],
    'koln': ['fc-koln', '1-fc-koln'],
    'hamburg': ['hamburger-sv'],
    'schalke': ['fc-schalke-04', 'schalke-04'],
    'sporting': ['sporting-cp', 'sporting-lisbon'],
    'porto': ['fc-porto'],
    'benfica': ['sl-benfica', 'benfica'],
    'braga': ['sc-braga', 'sporting-braga'],
    'guimaraes': ['vitoria-guimaraes', 'vitoria-sc'],
    'ajax': ['afc-ajax', 'ajax'],
    'psv': ['psv-eindhoven'],
    'feyenoord': ['feyenoord-rotterdam', 'feyenoord'],
    'az': ['az-alkmaar'],
    'twente': ['fc-twente'],
    'utrecht': ['fc-utrecht'],
    'sparta-rotterdam': ['sparta-rotterdam'],
    // Nigeria Premier Football League (NPFL) & African clubs
    'enyimba': ['enyimba-fc', 'enyimba', 'enyimba-international'],
    'enyimba-fc': ['enyimba-fc', 'enyimba'],
    'enyimba-international': ['enyimba-fc', 'enyimba', 'enyimba-international'],
    'rivers-united': ['rivers-united-fc', 'rivers-united'],
    'rivers-utd': ['rivers-united-fc', 'rivers-united'],
    'remo-stars': ['remo-stars-fc', 'remo-stars'],
    'shooting-stars': ['shooting-stars-sc', 'shooting-stars', '3sc-shooting-stars'],
    '3sc': ['shooting-stars-sc', 'shooting-stars'],
    'enugu-rangers': ['enugu-rangers', 'rangers-international', 'rangers-international-fc'],
    'rangers-international': ['rangers-international', 'enugu-rangers', 'rangers-international-fc'],
    'rangers-intl': ['rangers-international', 'enugu-rangers'],
    'kano-pillars': ['kano-pillars-fc', 'kano-pillars'],
    'plateau-united': ['plateau-united-fc', 'plateau-united'],
    'plateau-utd': ['plateau-united-fc', 'plateau-united'],
    'kwara-united': ['kwara-united-fc', 'kwara-united'],
    'kwara-utd': ['kwara-united-fc', 'kwara-united'],
    'bendel-insurance': ['bendel-insurance-fc', 'bendel-insurance'],
    'abia-warriors': ['abia-warriors-fc', 'abia-warriors'],
    'el-kanemi-warriors': ['el-kanemi-warriors-fc', 'el-kanemi-warriors'],
    'lobi-stars': ['lobi-stars-fc', 'lobi-stars'],
    'heartland': ['heartland-fc', 'heartland-owerri', 'heartland'],
    'sunshine-stars': ['sunshine-stars-fc', 'sunshine-stars'],
    'katsina-united': ['katsina-united-fc', 'katsina-united'],
    'katsina-utd': ['katsina-united-fc', 'katsina-united'],
    'bayelsa-united': ['bayelsa-united-fc', 'bayelsa-united'],
    'bayelsa-utd': ['bayelsa-united-fc', 'bayelsa-united'],
    'akwa-united': ['akwa-united-fc', 'akwa-united'],
    'akwa-utd': ['akwa-united-fc', 'akwa-united'],
    'nasarawa-united': ['nasarawa-united-fc', 'nasarawa-united'],
    'nasarawa-utd': ['nasarawa-united-fc', 'nasarawa-united'],
    'niger-tornadoes': ['niger-tornadoes-fc', 'niger-tornadoes'],
    'ikorodu-city': ['ikorodu-city-fc', 'ikorodu-city'],
    'warri-wolves': ['warri-wolves-fc', 'warri-wolves'],
    'wikki-tourists': ['wikki-tourists-fc', 'wikki-tourists'],
    'barau': ['barau-fc', 'barau'],
    'kun-khalifat': ['kun-khalifat-fc', 'kun-khalifat']
};

const matchDetailCache = new Map();
const teamRecentCache = new Map();
const verifiedTeamSlugCache = new Map(); // normalizeKey(name) -> { ts, slug }

/**
 * Resolve and cache a team's exact verified SportScore slug via /api/widget/team/ (24h cache).
 * Eliminates N*M Cartesian guessing across Spanish (-cf, ca-, ud-), Italian (ac-, as-, ssc-),
 * German (fc-, vfl-, vfb-, sv-), French (rc-, ogc-, stade-), and English club slugs.
 */
async function resolveVerifiedSportScoreSlug(teamName) {
    if (!teamName) return null;
    const key = normalizeKey(teamName);
    if (!key) return null;
    if (verifiedTeamSlugCache.has(key)) {
        const entry = verifiedTeamSlugCache.get(key);
        if (Date.now() - entry.ts < 24 * 60 * 60 * 1000) return entry.slug;
    }

    const baseClean = String(teamName)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    const candidates = new Set(generateTeamSlugVariants(teamName));
    if (baseClean && !baseClean.includes('-')) {
        // Common European club prefixes/suffixes on SportScore
        for (const v of [`fc-${baseClean}`, `${baseClean}-cf`, `${baseClean}-fc`, `ca-${baseClean}`, `ud-${baseClean}`, `cd-${baseClean}`, `as-${baseClean}`, `ac-${baseClean}`, `sc-${baseClean}`]) {
            candidates.add(v);
        }
    } else if (baseClean) {
        candidates.add(`${baseClean}-cf`);
        candidates.add(`${baseClean}-fc`);
    }

    const list = Array.from(candidates).slice(0, 8);
    for (let i = 0; i < list.length; i += 4) {
        const batch = list.slice(i, i + 4);
        const results = await Promise.all(
            batch.map((slug) => fetchJson(`${BASE}/api/widget/team/?sport=football&slug=${encodeURIComponent(slug)}`, 4000).then((d) => ({ slug, ok: Boolean(d?.team?.slug || (Array.isArray(d?.matches) && d.matches.length)) })).catch(() => ({ slug, ok: false })))
        );
        const hit = results.find((r) => r.ok);
        if (hit) {
            verifiedTeamSlugCache.set(key, { ts: Date.now(), slug: hit.slug });
            return hit.slug;
        }
    }

    verifiedTeamSlugCache.set(key, { ts: Date.now(), slug: null });
    return null;
}

/**
 * Validate that a SportScore match payload matches the expected kickoff date (within ±36h)
 * and does not belong to an earlier/reverse meeting between the same two clubs.
 */
function isSportScoreMatchDateCompatible(ssMatch, matchDate, maxDiffHours = 36) {
    if (!ssMatch) return false;
    if (!matchDate) return false;
    const expectedTs = matchDate instanceof Date ? matchDate.getTime() : Date.parse(String(matchDate));
    if (!Number.isFinite(expectedTs)) return false;
    const rawTime = ssMatch.time || ssMatch.start_time || ssMatch.date || ssMatch.kickoff;
    if (!rawTime) return false;
    const ssTs = typeof rawTime === 'number'
        ? (rawTime < 1e12 ? rawTime * 1000 : rawTime)
        : Date.parse(String(rawTime));
    if (!Number.isFinite(ssTs)) return false;
    // Never attach a finished historical fixture onto an upcoming/future match
    const ssStatus = String(ssMatch.status || ssMatch.status_text || '').toLowerCase();
    if (expectedTs > Date.now() + 5 * 60 * 1000 && (ssStatus.includes('finish') || ssStatus === 'ft' || ssStatus === 'ended' || ssTs < Date.now() - 2 * 3600 * 1000)) {
        return false;
    }
    return Math.abs(ssTs - expectedTs) <= maxDiffHours * 3600 * 1000;
}

function isSportScoreOrientationCompatible(ssMatch, homeName, awayName) {
    if (!ssMatch || !homeName || !awayName) return true;
    const reqH = normalizeKey(homeName);
    const reqA = normalizeKey(awayName);
    const ssH = normalizeKey(ssMatch.home || '');
    const ssA = normalizeKey(ssMatch.away || '');
    if (!reqH || !reqA || !ssH || !ssA) return true;
    const matchesKey = (a, b) => a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)));
    const forward = matchesKey(reqH, ssH) && matchesKey(reqA, ssA);
    const reversed = matchesKey(reqH, ssA) && matchesKey(reqA, ssH);
    if (reversed && !forward) return false;
    return forward || !reversed;
}

/**
 * Fetch SportScore match detail (incidents, confirmed lineups, stats, logos) by team names or explicit slug.
 * Validates match date (±36h) and home/away orientation so historical or reverse fixtures never poison a live/FT match.
 */
const matchDetailInFlight = new Map();

async function fetchSportScoreMatchDetail({ homeName, awayName, slug, matchDate, liveRefresh = false } = {}) {
    const dateBucket = matchDate
        ? (() => {
            const ts = matchDate instanceof Date ? matchDate.getTime() : Date.parse(String(matchDate));
            return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : '';
        })()
        : '';
    const cacheKey = slug
        ? `${slug}::${dateBucket}`
        : `${normalizeKey(homeName)}::${normalizeKey(awayName)}::${dateBucket}`;
    if (cacheKey && matchDetailCache.has(cacheKey)) {
        const entry = matchDetailCache.get(cacheKey);
        const isLiveEntry = entry.data && /^(live|inprogress|in_progress|1st|2nd|ht)/i.test(String(entry.data.status || entry.data.status_text || ''));
        const ttlMs = (liveRefresh || isLiveEntry) ? 20 * 1000 : 5 * 60 * 1000;
        if (Date.now() - entry.ts < ttlMs) return entry.data;
    }
    if (cacheKey && matchDetailInFlight.has(cacheKey)) {
        return matchDetailInFlight.get(cacheKey);
    }

    const work = (async () => {
        const candidates = [];
        if (slug) candidates.push(slug);

        // 1. Search already-warm SportScore cache (never block match-open waiting on a cold 50-match feed fetch!)
        if (!cache.matches.length) {
            ensureSportScoreCache().catch(() => {});
        }
        const hKey = normalizeKey(homeName);
        const aKey = normalizeKey(awayName);
        for (const m of cache.matches) {
            if (!isSportScoreMatchDateCompatible(m, matchDate)) continue;
            const mh = normalizeKey(m.home);
            const ma = normalizeKey(m.away);
            const sameForward = (mh === hKey && ma === aKey)
                || (hKey && mh && (mh.includes(hKey) || hKey.includes(mh)) && aKey && ma && (ma.includes(aKey) || aKey.includes(ma)));
            if (sameForward && m.url) {
                const parts = String(m.url).split('/').filter(Boolean);
                const idx = parts.indexOf('match');
                if (idx >= 0 && parts[idx + 1]) candidates.unshift(parts[idx + 1]);
            }
        }

        // 2. Generate canonical forward slug combinations (never probe reversed away-vs-home slugs,
        // which return earlier reverse fixtures and inject phantom goals onto 0-0 matches)
        if (homeName && awayName) {
            const verifiedH = verifiedTeamSlugCache.get(hKey)?.slug;
            const verifiedA = verifiedTeamSlugCache.get(aKey)?.slug;
            if (verifiedH && verifiedA) {
                candidates.push(`${verifiedH}-vs-${verifiedA}`);
            }
            const hVars = generateTeamSlugVariants(homeName).slice(0, 4);
            const aVars = generateTeamSlugVariants(awayName).slice(0, 4);
            for (const hv of hVars) {
                for (const av of aVars) {
                    candidates.push(`${hv}-vs-${av}`);
                }
            }
        }

        // Single fast parallel probe of top 8 candidates with crisp 2400ms timeout (eliminates 15s multi-batch stalls)
        const uniqueCandidates = Array.from(new Set(candidates.filter(Boolean))).slice(0, 8);
        const results = await Promise.all(
            uniqueCandidates.map((s) => fetchJson(`${BASE}/api/widget/match/?sport=football&slug=${encodeURIComponent(s)}`, 2400).catch(() => null))
        );
        for (const data of results) {
            if (data?.match) {
                if (!isSportScoreMatchDateCompatible(data.match, matchDate)) continue;
                if (!isSportScoreOrientationCompatible(data.match, homeName, awayName)) continue;
                indexLogosFromMatches([data.match]);
                if (cacheKey) matchDetailCache.set(cacheKey, { ts: Date.now(), data: data.match });
                return data.match;
            }
        }
        if (cacheKey) matchDetailCache.set(cacheKey, { ts: Date.now(), data: null });
        return null;
    })();

    if (cacheKey) {
        matchDetailInFlight.set(cacheKey, work);
        work.finally(() => matchDetailInFlight.delete(cacheKey));
    }
    return work;
}

/**
 * Convert SportScore match.lineups into our standard summary.rosters shape.
 */
function lineupsToRosters(ssMatch) {
    const lu = ssMatch?.lineups;
    if (!lu || typeof lu !== 'object') return [];
    const mapSide = (sideKey, formation, xi, bench, teamName, teamLogo) => {
        const starters = Array.isArray(xi) ? xi.map((p) => ({
            starter: true,
            jersey: p.number != null ? String(p.number) : '',
            position: { abbreviation: p.position || '' },
            athlete: { displayName: p.name || 'Player', fullName: p.name || 'Player' },
            captain: Boolean(p.captain),
            rating: p.rating && p.rating !== '0.0' ? p.rating : null
        })) : [];
        const subs = Array.isArray(bench) ? bench.map((p) => ({
            starter: false,
            jersey: p.number != null ? String(p.number) : '',
            position: { abbreviation: p.position || '' },
            athlete: { displayName: p.name || 'Player', fullName: p.name || 'Player' },
            captain: false,
            rating: p.rating && p.rating !== '0.0' ? p.rating : null
        })) : [];
        if (!starters.length && !subs.length) return null;
        return {
            homeAway: sideKey,
            formation: formation || '',
            confirmed: Boolean(lu.confirmed),
            team: { displayName: teamName || (sideKey === 'home' ? 'Home' : 'Away'), logo: teamLogo || '' },
            roster: [...starters, ...subs]
        };
    };
    const out = [];
    const h = mapSide('home', lu.home_formation, lu.home_xi, lu.home_bench, ssMatch.home, ssMatch.home_logo);
    const a = mapSide('away', lu.away_formation, lu.away_xi, lu.away_bench, ssMatch.away, ssMatch.away_logo);
    if (h) out.push(h);
    if (a) out.push(a);
    return out;
}

/**
 * Fetch recent finished matches for a club from SportScore /api/widget/team/
 * Returns SoccerMatch-compatible objects for seamless Last-5 form enrichment across all world leagues.
 */
async function fetchSportScoreTeamRecentMatches(teamName) {
    if (!teamName) return [];
    const key = normalizeKey(teamName);
    if (!key) return [];
    if (teamRecentCache.has(key)) {
        const entry = teamRecentCache.get(key);
        const ttl = (Array.isArray(entry.data) && entry.data.length > 0) ? 15 * 60 * 1000 : 3 * 60 * 1000;
        if (Date.now() - entry.ts < ttl) return entry.data;
    }

    const cachedVerified = verifiedTeamSlugCache.get(key)?.slug;
    const rawVariants = generateTeamSlugVariants(teamName).slice(0, 6);
    const variants = Array.from(new Set([cachedVerified, ...rawVariants].filter(Boolean)));
    const nowCutoffMs = Date.now() + 5 * 60 * 1000;
    for (let i = 0; i < variants.length; i += 3) {
        const batch = variants.slice(i, i + 3);
        const batchResults = await Promise.all(
            batch.map(slug => fetchJson(`${BASE}/api/widget/team/?sport=football&slug=${encodeURIComponent(slug)}`, 4500).then(data => ({ slug, data })).catch(() => null))
        );
        const hit = batchResults.find(r => r?.data?.matches && Array.isArray(r.data.matches) && r.data.matches.length > 0);
        if (hit) {
            const { slug, data } = hit;
            verifiedTeamSlugCache.set(key, { ts: Date.now(), slug });
            indexLogosFromMatches(data.matches);
            const finished = data.matches
                .filter((m) => {
                    if (!m || !(m.status === 'finished' || /finished|ended|ft|full.?time|aet|ap/i.test(String(m.status_text || m.status || ''))) || m.home_score == null || m.away_score == null) return false;
                    if (!m.time) return false;
                    const ts = Date.parse(m.time);
                    return Number.isFinite(ts) && ts <= nowCutoffMs;
                })
                .map((m) => ({
                    _id: m.url || `ss_${slug}_${m.time}`,
                    source: { provider: 'sportscore', event_id: m.url || `ss_${slug}_${m.time}` },
                    date: new Date(m.time),
                    note: m.competition || 'League',
                    league_slug: 'sportscore.form',
                    status: { state: 'post', completed: true, clock: 'FT', detail: 'FT' },
                    home: {
                        name: m.home || 'Home',
                        display_name: m.home || 'Home',
                        logo: m.home_logo || '',
                        score: Number(m.home_score)
                    },
                    away: {
                        name: m.away || 'Away',
                        display_name: m.away || 'Away',
                        logo: m.away_logo || '',
                        score: Number(m.away_score)
                    }
                }));
            teamRecentCache.set(key, { ts: Date.now(), data: finished });
            return finished;
        }
    }
    teamRecentCache.set(key, { ts: Date.now(), data: [] });
    return [];
}

/**
 * Map SportScore incidents into our timeline play shape.
 */
function incidentsToTimelinePlays(ssMatch) {
    const rows = ssMatch?.incidents || [];
    if (!Array.isArray(rows) || !rows.length) return [];
    return rows.map((row, idx) => {
        const minute = row.time ?? row.minute ?? '';
        const clockStr = minute !== '' && minute != null ? `${minute}'` : '';
        const isGoal = Boolean(row.is_goal) || /goal/i.test(String(row.type || ''));
        const isCard = Boolean(row.is_card) || /card/i.test(String(row.type || ''));
        const isSub = Boolean(row.is_sub) || /sub/i.test(String(row.type || ''));
        let text = row.type || 'Event';
        if (row.player) text = `${text}: ${row.player}`;
        if (isSub && (row.player_in || row.player_out)) {
            text = `Substitution: ${row.player_in || '?'} on for ${row.player_out || '?'}`;
        }
        const side = row.side === 'home' || row.side === 1 ? 'home' : (row.side === 'away' || row.side === 2 ? 'away' : null);
        return {
            id: `ss-inc-${idx}`,
            sequence: idx + 1,
            type: { text: isGoal ? 'Goal' : (isCard ? String(row.type) : String(row.type || 'Event')) },
            text,
            clock: { displayValue: clockStr, value: parseInt(minute, 10) || 0 },
            scoringPlay: isGoal,
            team: side ? { homeAway: side } : null,
            participants: row.player ? [{ athlete: { displayName: row.player } }] : [],
            source: 'sportscore'
        };
    });
}

/**
 * Generate sensible SportScore slug variants for a given club name.
 */
function generateTeamSlugVariants(name = '') {
    if (!name) return [];
    const clean = String(name)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (!clean) return [];

    const variants = new Set();
    // 1. Canonical SportScore aliases first (e.g. "brighton" -> "brighton-hove-albion", "wolves" -> "wolverhampton-wanderers")
    if (TEAM_SLUG_ALIASES[clean]) {
        for (const alias of TEAM_SLUG_ALIASES[clean]) variants.add(alias);
    }
    variants.add(clean);

    // Strip "&" / "-and-" variants (e.g. "brighton-and-hove-albion" -> "brighton-hove-albion")
    if (clean.includes('-and-')) {
        variants.add(clean.replace(/-and-/g, '-'));
    }

    // Expand common abbreviations used across NPFL, African & UK feeds ("rivers-utd" -> "rivers-united", "rangers-intl" -> "rangers-international")
    const expanded = clean
        .replace(/(^|-)utd(?=-|$)/g, '$1united')
        .replace(/(^|-)int-?l(?=-|$)/g, '$1international');
    if (expanded && expanded !== clean) {
        if (TEAM_SLUG_ALIASES[expanded]) {
            for (const alias of TEAM_SLUG_ALIASES[expanded]) variants.add(alias);
        }
        variants.add(expanded);
    }

    // Strip common FC/CF/CD/SC prefixes and suffixes
    const stripped = expanded
        .replace(/^(fc|cf|cd|sc|afc|ac|as|rc|ud|sk|fk|ca)-/, '')
        .replace(/-(fc|cf|cd|sc|afc|ac|as|rc|ud|sk|fk|ca)$/, '');
    if (stripped && stripped !== clean) {
        if (TEAM_SLUG_ALIASES[stripped]) {
            for (const alias of TEAM_SLUG_ALIASES[stripped]) variants.add(alias);
        }
        variants.add(stripped);
    }

    // Try appending "-fc" / "-sc" first (handles SC <-> FC mismatches like Cavalier SC -> cavalier-fc), then prepending "fc-"
    if (stripped && !stripped.endsWith('-fc') && !stripped.endsWith('-sc')) {
        variants.add(`${stripped}-fc`);
        variants.add(`${stripped}-sc`);
    }
    if (!clean.startsWith('fc-')) {
        variants.add(`fc-${clean}`);
        if (stripped && stripped !== clean) {
            variants.add(`fc-${stripped}`);
        }
    }

    // Common German / European naming variants
    if (clean.includes('munich')) {
        variants.add(clean.replace('munich', 'munchen'));
        variants.add(`fc-${clean.replace('munich', 'munchen')}`);
    }

    // Women's club variants (e.g. Wolfsburg W -> vfl-wolfsburg-women, Bayern Munich W -> fc-bayern-munchen-women)
    if (clean.endsWith('-w')) {
        const baseNoW = clean.replace(/-w$/, '');
        variants.add(baseNoW);
        variants.add(`${baseNoW}-women`);
    } else if (clean.endsWith('-women')) {
        const baseNoWomen = clean.replace(/-women$/, '');
        variants.add(baseNoWomen);
        variants.add(`${baseNoWomen}-w`);
    }

    if (clean.includes('wolfsburg')) {
        variants.add('vfl-wolfsburg');
        variants.add('vfl-wolfsburg-women');
        variants.add('wolfsburg-women');
    }
    if (clean.includes('bayern')) {
        variants.add('fc-bayern-munchen');
        variants.add('fc-bayern-munchen-women');
        variants.add('bayern-munchen-women');
        variants.add('fc-bayern-munich-women');
    }
    if (clean.includes('lyon')) {
        variants.add('olympique-lyonnais');
        variants.add('olympique-lyonnais-women');
        variants.add('lyon-women');
    }

    return Array.from(variants);
}

const h2hMemoryCache = new Map();

/**
 * Fetch H2H past encounters and summary from SportScore open developer API.
 * Docs: https://sportscore.com/developer / https://sportscore.com/api/v1/h2h/
 */
async function fetchSportScoreH2H({ homeName, awayName } = {}) {
    if (!homeName || !awayName) return null;
    const cacheKey = [normalizeKey(homeName), normalizeKey(awayName)].sort().join('::');
    if (h2hMemoryCache.has(cacheKey)) {
        const cached = h2hMemoryCache.get(cacheKey);
        if (Date.now() - cached.ts < 30 * 60 * 1000) {
            return cached.data;
        }
    }

    const homeVariants = generateTeamSlugVariants(homeName);
    const awayVariants = generateTeamSlugVariants(awayName);

    // 1. Fast parallel check on top 2x2 slug variants (plus reverse)
    const hTop = homeVariants.slice(0, 2);
    const aTop = awayVariants.slice(0, 2);
    const primaryPairSet = new Map();
    for (const hv of hTop) {
        for (const av of aTop) {
            if (!hv || !av || hv === av) continue;
            primaryPairSet.set(`${hv}::${av}`, [hv, av]);
            primaryPairSet.set(`${av}::${hv}`, [av, hv]);
        }
    }
    const primaryPairs = Array.from(primaryPairSet.values()).slice(0, 6);

    const primaryResults = await Promise.all(
        primaryPairs.map(([t1, t2]) => {
            const url = `${BASE}/api/v1/h2h/?team1=${encodeURIComponent(t1)}&team2=${encodeURIComponent(t2)}`;
            return fetchJson(url, 4000).then(data => ({ t1, t2, data })).catch(() => null);
        })
    );

    for (const r of primaryResults) {
        if (r?.data?.matches && Array.isArray(r.data.matches) && r.data.matches.length > 0) {
            indexLogosFromMatches(r.data.matches);
            const result = {
                summary: r.data.summary || {
                    team1_wins: 0,
                    team2_wins: 0,
                    draws: 0,
                    meetings: r.data.matches.length
                },
                matches: r.data.matches,
                team1Slug: r.t1,
                team2Slug: r.t2
            };
            h2hMemoryCache.set(cacheKey, { ts: Date.now(), data: result });
            return result;
        }
    }

    // 2. Resolve each team's verified SportScore slug independently in parallel (O(1), 24h cached)
    //    Solves Spanish (-cf, ca-, ud-), Italian (ac-, as-), German (fc-, sv-) & worldwide slug mismatches!
    const [verifiedHome, verifiedAway] = await Promise.all([
        resolveVerifiedSportScoreSlug(homeName),
        resolveVerifiedSportScoreSlug(awayName)
    ]);
    if (verifiedHome && verifiedAway && verifiedHome !== verifiedAway) {
        const verifiedResults = await Promise.all([
            fetchJson(`${BASE}/api/v1/h2h/?team1=${encodeURIComponent(verifiedHome)}&team2=${encodeURIComponent(verifiedAway)}`, 4000).then(data => ({ t1: verifiedHome, t2: verifiedAway, data })).catch(() => null),
            fetchJson(`${BASE}/api/v1/h2h/?team1=${encodeURIComponent(verifiedAway)}&team2=${encodeURIComponent(verifiedHome)}`, 4000).then(data => ({ t1: verifiedAway, t2: verifiedHome, data })).catch(() => null)
        ]);
        for (const r of verifiedResults) {
            if (r?.data?.matches && Array.isArray(r.data.matches) && r.data.matches.length > 0) {
                indexLogosFromMatches(r.data.matches);
                const result = {
                    summary: r.data.summary || {
                        team1_wins: 0,
                        team2_wins: 0,
                        draws: 0,
                        meetings: r.data.matches.length
                    },
                    matches: r.data.matches,
                    team1Slug: r.t1,
                    team2Slug: r.t2
                };
                h2hMemoryCache.set(cacheKey, { ts: Date.now(), data: result });
                return result;
            }
        }
    }

    // 2. Secondary fallback on variants in parallel batches if primary didn't match
    const tested = new Set(primaryPairs.map(([a, b]) => `${a}::${b}`));
    const pairs = [];
    for (const h of homeVariants.slice(0, 4)) {
        for (const a of awayVariants.slice(0, 4)) {
            const k1 = `${h}::${a}`;
            const k2 = `${a}::${h}`;
            if (!tested.has(k1) && h !== a) { tested.add(k1); pairs.push([h, a]); }
            if (!tested.has(k2) && h !== a) { tested.add(k2); pairs.push([a, h]); }
            if (pairs.length >= 12) break;
        }
        if (pairs.length >= 12) break;
    }

    for (let i = 0; i < pairs.length; i += 4) {
        const batch = pairs.slice(i, i + 4);
        const batchRes = await Promise.all(
            batch.map(([t1, t2]) => {
                const url = `${BASE}/api/v1/h2h/?team1=${encodeURIComponent(t1)}&team2=${encodeURIComponent(t2)}`;
                return fetchJson(url, 3500).then(data => ({ t1, t2, data })).catch(() => null);
            })
        );
        for (const r of batchRes) {
            if (r?.data?.matches && Array.isArray(r.data.matches) && r.data.matches.length > 0) {
                indexLogosFromMatches(r.data.matches);
                const result = {
                    summary: r.data.summary || {
                        team1_wins: 0,
                        team2_wins: 0,
                        draws: 0,
                        meetings: r.data.matches.length
                    },
                    matches: r.data.matches,
                    team1Slug: r.t1,
                    team2Slug: r.t2
                };
                h2hMemoryCache.set(cacheKey, { ts: Date.now(), data: result });
                return result;
            }
        }
    }

    h2hMemoryCache.set(cacheKey, { ts: Date.now(), data: null });
    return null;
}

/**
 * Normalize SportScore match statistics into our canonical summary.boxscore shape.
 * Supports flat arrays ([{ name/label/type, home, away }]), grouped arrays ([{ group, items }]),
 * or keyed objects ({ 'Ball possession': { home, away } }).
 */
function statisticsToBoxscore(ssMatch) {
    const raw = ssMatch?.statistics || ssMatch?.stats || ssMatch?.match_statistics;
    if (!raw) return null;

    const rows = [];
    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (!entry || typeof entry !== 'object') continue;
            if (Array.isArray(entry.items)) {
                for (const sub of entry.items) {
                    if (sub && typeof sub === 'object') rows.push(sub);
                }
            } else if (Array.isArray(entry.statisticsItems)) {
                for (const sub of entry.statisticsItems) {
                    if (sub && typeof sub === 'object') rows.push(sub);
                }
            } else {
                rows.push(entry);
            }
        }
    } else if (typeof raw === 'object') {
        for (const [label, val] of Object.entries(raw)) {
            if (val && typeof val === 'object') {
                rows.push({ name: label, home: val.home ?? val.homeValue ?? val[0], away: val.away ?? val.awayValue ?? val[1] });
            }
        }
    }

    if (!rows.length) return null;

    const LABEL_TO_KEY = [
        [/ball\s*possession|possession/i, 'possessionPct', 'Possession'],
        [/expected\s*goals\s*on\s*target|\bxgot\b/i, 'expectedGoalsOnTarget', 'xG on Target'],
        [/expected\s*goals|\bxg\b/i, 'expectedGoals', 'Expected Goals (xG)'],
        [/shots?\s*on\s*target|on\s*target/i, 'shotsOnTarget', 'Shots on Target'],
        [/shots?\s*off\s*target|off\s*target/i, 'shotsOffTarget', 'Shots off Target'],
        [/blocked\s*shots?/i, 'blockedShots', 'Blocked Shots'],
        [/shots?\s*inside\s*box/i, 'shotsInsideBox', 'Shots Inside Box'],
        [/shots?\s*outside\s*box/i, 'shotsOutsideBox', 'Shots Outside Box'],
        [/total\s*shots?|shots?\s*total|\bshots\b/i, 'totalShots', 'Total Shots'],
        [/big\s*chances?\s*missed/i, 'bigChancesMissed', 'Big Chances Missed'],
        [/big\s*chances?/i, 'bigChances', 'Big Chances'],
        [/hit\s*woodwork|woodwork/i, 'hitWoodwork', 'Hit Woodwork'],
        [/dangerous\s*attacks?/i, 'dangerousAttacks', 'Dangerous Attacks'],
        [/\battacks?\b/i, 'attacks', 'Attacks'],
        [/corner\s*kicks?|corners?/i, 'wonCorners', 'Corner Kicks'],
        [/fouls?/i, 'foulsCommitted', 'Fouls'],
        [/offsides?/i, 'offsides', 'Offsides'],
        [/yellow\s*cards?/i, 'yellowCards', 'Yellow Cards'],
        [/red\s*cards?/i, 'redCards', 'Red Cards'],
        [/goalkeeper\s*saves?|saves?/i, 'saves', 'Goalkeeper Saves'],
        [/accurate\s*passes?/i, 'accuratePasses', 'Accurate Passes'],
        [/pass\s*accuracy|passes?\s*%/i, 'passAccuracyPct', 'Pass Accuracy'],
        [/total\s*passes?|\bpasses?\b/i, 'passes', 'Total Passes'],
        [/tackles?/i, 'tackles', 'Tackles'],
        [/interceptions?/i, 'interceptions', 'Interceptions'],
        [/clearances?/i, 'clearances', 'Clearances'],
        [/free\s*kicks?/i, 'freeKicks', 'Free Kicks'],
        [/crosses?/i, 'crosses', 'Crosses'],
        [/throw[- ]?ins?/i, 'throwIns', 'Throw-ins']
    ];

    const parseNumeric = (val) => {
        if (val == null || val === '') return null;
        if (typeof val === 'number') return Number.isFinite(val) ? val : null;
        const m = String(val).trim().match(/-?\d+(?:\.\d+)?/);
        return m ? parseFloat(m[0]) : null;
    };

    const homeStats = [];
    const awayStats = [];
    const seenKeys = new Set();

    for (const r of rows) {
        const rawLabel = String(r.name || r.label || r.type || r.title || '').trim();
        if (!rawLabel) continue;
        const hRaw = r.home ?? r.homeValue ?? r.home_value ?? r.h;
        const aRaw = r.away ?? r.awayValue ?? r.away_value ?? r.a;
        if (hRaw == null && aRaw == null) continue;

        let canonicalKey = null;
        let displayName = rawLabel;
        for (const [regex, key, label] of LABEL_TO_KEY) {
            if (regex.test(rawLabel)) {
                canonicalKey = key;
                displayName = label;
                break;
            }
        }
        if (!canonicalKey) {
            canonicalKey = rawLabel.toLowerCase().replace(/[^a-z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, '');
        }
        if (!canonicalKey || seenKeys.has(canonicalKey)) continue;
        seenKeys.add(canonicalKey);

        const hNum = parseNumeric(hRaw);
        const aNum = parseNumeric(aRaw);
        if (hNum == null && aNum == null) continue;

        const isPct = canonicalKey === 'possessionPct' || canonicalKey === 'passAccuracyPct' || String(hRaw).includes('%');
        const fmt = (rawVal, numVal) => {
            if (rawVal != null && String(rawVal).trim() !== '') {
                const s = String(rawVal).trim();
                return (isPct && !s.includes('%')) ? `${s}%` : s;
            }
            return isPct ? `${numVal ?? 0}%` : String(numVal ?? 0);
        };

        homeStats.push({ name: canonicalKey, displayName, displayValue: fmt(hRaw, hNum), value: hNum ?? 0 });
        awayStats.push({ name: canonicalKey, displayName, displayValue: fmt(aRaw, aNum), value: aNum ?? 0 });
    }

    if (!homeStats.length) return null;

    return {
        isDerivedTelemetry: false,
        provider: 'sportscore',
        teams: [
            {
                id: 'home',
                homeAway: 'home',
                team: { displayName: ssMatch.home || 'Home', logo: ssMatch.home_logo || '' },
                statistics: homeStats
            },
            {
                id: 'away',
                homeAway: 'away',
                team: { displayName: ssMatch.away || 'Away', logo: ssMatch.away_logo || '' },
                statistics: awayStats
            }
        ]
    };
}

module.exports = {
    ensureSportScoreCache,
    refreshSportScoreMatches,
    lookupTeamLogo,
    enrichMatchLogos,
    enrichMatchesLogos,
    fetchSportScoreMatchDetail,
    fetchSportScoreH2H,
    fetchSportScoreTeamRecentMatches,
    incidentsToTimelinePlays,
    lineupsToRosters,
    statisticsToBoxscore,
    generateTeamSlugVariants,
    isSportScoreMatchDateCompatible,
    isSportScoreOrientationCompatible,
    normalizeKey
};
