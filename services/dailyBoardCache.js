/**
 * Render-Ready Daily Fixture Board Cache & Kickoff-Window Scheduler (WAT / UTC+1)
 *
 * Deep module hiding:
 *  - Per-day render-ready match snapshots in RAM (today, yesterday, tomorrow)
 *  - In-place live delta patching that preserves canonical league slugs (never demotes esp.1 -> other)
 *  - Kickoff-window tracking so background live polling only runs aggressively during active match windows
 *  - WAT (UTC+1 / Africa/Lagos) scheduled daily sync calculation (00:05, 09:00, 14:00 WAT)
 */

const WAT_OFFSET_MS = 60 * 60 * 1000; // UTC+1 (West Africa Time)
const DEFAULT_WAT_SYNC_SLOTS = [
    { hour: 0, minute: 5, label: '00:05 WAT' },
    { hour: 9, minute: 0, label: '09:00 WAT' },
    { hour: 14, minute: 0, label: '14:00 WAT' }
];
const MAX_CACHED_DAYS = 7;
const PRE_KICKOFF_LEAD_MS = 5 * 60 * 1000;    // Start active polling 5 min before kickoff
const POST_KICKOFF_WINDOW_MS = 135 * 60 * 1000; // Cover 90' + stoppage + HT + extra time/pens

const boardsByDate = new Map();

function normalizeDateKey(dateKey) {
    return String(dateKey || '').replace(/[^0-9]/g, '').slice(0, 8);
}

function getWatDateKey(nowMs = Date.now()) {
    const wat = new Date(nowMs + WAT_OFFSET_MS);
    const y = wat.getUTCFullYear();
    const m = String(wat.getUTCMonth() + 1).padStart(2, '0');
    const d = String(wat.getUTCDate()).padStart(2, '0');
    return `${y}${m}${d}`;
}

function isGenericSlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    return !s || s === 'other' || s === 'w.other' || s === 'international' || s === 'all' || s === 'unknown' || s.endsWith('.lower');
}

function getBoardMatchTier(m) {
    const slug = String(m?.league?.slug || m?.league_slug || '').toLowerCase();
    const h = String(m?.home?.name || m?.home?.displayName || m?.home?.display_name || '').trim();
    const a = String(m?.away?.name || m?.away?.displayName || m?.away?.display_name || '').trim();
    const blob = `${h} ${a} ${slug} ${m?.league?.name || ''}`;
    const isTeamWomen = (name) => /\(w\)|\bw\b$/i.test(name) || /\b(women|woman|ladies|femenin[oa]?|frauen|damen|vrouwen|fem|wfc)\b/i.test(name);
    const isWomen = isTeamWomen(h) || isTeamWomen(a) || /\.w\.|\.w$|^w\./.test(slug) || /\b(women|woman|ladies|femenil|femenino|femenina|frauen|damen|vrouwen|wsl|nwsl|uwcl|wfc|liga\s+f)\b/i.test(blob);
    const isTeamYouthOrB = (name) =>
        /\b(u-?2[0-3]|u-?1[5-9]|youth|primavera|pl2|reserves?|development|academy|castilla|atl[eè]tic|fortuna|promesas|fabril|vetusta|filial|next\s+gen|futuro|b\s+team)\b/i.test(name) ||
        /^jong\s+/i.test(name) ||
        /\s+(?:ii|b|2)$/i.test(name) ||
        /\((?:b|ii|res)\)/i.test(name);
    const isYouth = isTeamYouthOrB(h) || isTeamYouthOrB(a) || /\b(youth|u21|u20|u19|u18|u17|primavera)\b/.test(slug);
    return `${isWomen ? 'w' : 'm'}_${isYouth ? 'y' : 's'}`;
}

function canonicalBoardSlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    if (!s) return '';
    if (s === 'sau.1' || s === 'ksa.1' || s === 'ksa.pro' || s === 'sau.pro') return 'ksa.1';
    if (s === 'sau.cup' || s === 'ksa.cup' || s === 'ksa.kings_cup') return 'ksa.cup';
    if (s === 'ned.cup' || s.startsWith('ned.knvb')) return 'ned.cup';
    if (s === 'por.cup' || s.startsWith('por.taca')) return 'por.cup';
    return s;
}

function areSlugsCompatibleForBoardPatch(slugA, slugB) {
    const a = canonicalBoardSlug(slugA);
    const b = canonicalBoardSlug(slugB);
    if (!a || !b || a === b) return true;
    if (isGenericSlug(a) || isGenericSlug(b)) return true;
    return false;
}

function normalizeBoardTeamToken(raw) {
    let s = String(raw || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/\b(fc|cf|sc|ac|cd|sd|afc|sfc|fk|sk|sv|hsv|udg|vv|rv|as|rc|ud|club|clube|rotterdam|veenendaal|riyadh|jeddah|saudi|saihat|lamontville)\b/g, ' ')
        .replace(/[^a-z0-9]/g, '');
    if (s === 'alfeyha' || s === 'alfeiha') s = 'alfayha';
    if (s === 'alnasr') s = 'alnassr';
    if (s === 'alittifaq') s = 'alettifaq';
    if (s === 'altaawon' || s === 'altawon' || s === 'altawoun') s = 'altaawoun';
    if (s === 'alqadisiyah' || s === 'alqadisiya') s = 'alqadsiah';
    if (s === 'alakhdoud' || s === 'alakhdood') s = 'alokhdood';
    if (s === 'alorouba') s = 'alorobah';
    if (s === 'alkhulood') s = 'alkholood';
    if (s === 'alhazm') s = 'alhazem';
    if (s === 'dhamk') s = 'damac';
    if (s === 'ollyonnes') s = 'lyon';
    if (s === 'austriavienna') s = 'austriawien';
    if (s === 'rapidvienna') s = 'rapidwien';
    if (s === 'brightonhovealbion') s = 'brighton';
    if (s === 'lusitania') s = 'lusitanialourosa';
    if (s === '1nuremberg' || s === '1nurnberg' || s === 'nuremberg') s = 'nurnberg';
    if (s === 'avironbayonnais') s = 'bayonne';
    if (s === 'clermontfoot63') s = 'clermontfoot';
    if (s === 'redstar93') s = 'redstar';
    if (s === 'oberlauterbacheberbach') s = 'oberlauterbach';
    if (s === 'versailles78') s = 'versailles';
    if (s === 'unioncosnoise' || s === 'cosneucsfootball') s = 'cosne';
    if (s === 'esperancesportivedetunis' || s === 'esperance') s = 'esperancetunis';
    if (s === 'petrodeluanda' || s === 'petroatletico') s = 'petroluanda';
    if (s === 'maghrebasdefes') s = 'masfes';
    if (s === 'elzamalek') s = 'zamalek';
    if (s === 'heraclesalmelo') s = 'heracles';
    if (s === 'jongazalkmaar' || s === 'jongazalkmar') s = 'jongaz';
    return s;
}

function boardTeamNamesFuzzyMatch(rawA, rawB) {
    const a = normalizeBoardTeamToken(rawA);
    const b = normalizeBoardTeamToken(rawB);
    if (!a || !b) return false;
    if (a === b) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length > b.length ? a : b;
    return shorter.length >= 4 && (longer.startsWith(shorter) || longer.includes(shorter));
}

function matchIdentityKeys(m) {
    const keys = [];
    if (m?.id) keys.push(`id:${String(m.id)}`);
    if (m?.uid) keys.push(`uid:${String(m.uid)}`);
    if (m?.source?.event_id) keys.push(`ev:${String(m.source.event_id)}`);
    if (m?.source?.livescore_id) keys.push(`ls:${String(m.source.livescore_id)}`);
    if (m?.source?.espn_id) keys.push(`espn:${String(m.source.espn_id)}`);
    const h = String(m?.home?.name || m?.home?.displayName || m?.home?.display_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const a = String(m?.away?.name || m?.away?.displayName || m?.away?.display_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (h && a) {
        const tier = getBoardMatchTier(m);
        const slug = String(m?.league?.slug || m?.league_slug || '').trim().toLowerCase();
        const rawDate = m?.scoreboard_date || m?.scoreboardDate || (m?.date ? new Date(m.date).toISOString().slice(0, 10).replace(/-/g, '') : '');
        const dKey = /^\d{8}$/.test(String(rawDate)) ? String(rawDate) : '';
        if (dKey) {
            if (slug && !isGenericSlug(slug)) {
                keys.push(`pair:${h}_vs_${a}_${tier}_${slug}_${dKey}`);
            }
            keys.push(`pair:${h}_vs_${a}_${tier}_${dKey}`);
        }
        if (slug && !isGenericSlug(slug)) {
            keys.push(`pair:${h}_vs_${a}_${tier}_${slug}`);
        }
        keys.push(`pair:${h}_vs_${a}_${tier}`);
    }
    return keys;
}

function isMatchLive(m) {
    return Boolean(m?.status?.isLive || m?.status?.state === 'in');
}

function isMatchFinished(m) {
    return Boolean(
        m?.status?.completed ||
        m?.status?.state === 'post' ||
        /^(FT|AET|AP|Final|Postp|Canc|Abd)/i.test(String(m?.status?.detail || m?.status?.clock || ''))
    );
}

function extractKickoffTimes(matches) {
    const times = [];
    for (const m of matches) {
        if (!m?.date) continue;
        const ts = Date.parse(m.date);
        if (Number.isFinite(ts)) times.push(ts);
    }
    return times;
}

function setReadyBoard(dateKey, matches) {
    const key = normalizeDateKey(dateKey);
    if (!key || !Array.isArray(matches)) return null;

    // Shallow-clone entries so callers mutating response arrays cannot corrupt cache
    const storedMatches = matches.map((m) => ({ ...m }));
    const indexByKey = new Map();
    for (let i = 0; i < storedMatches.length; i++) {
        for (const k of matchIdentityKeys(storedMatches[i])) {
            if (!indexByKey.has(k)) indexByKey.set(k, i);
        }
    }

    const entry = {
        dateKey: key,
        generatedAt: Date.now(),
        lastPatchedAt: Date.now(),
        matches: storedMatches,
        indexByKey,
        kickoffTimes: extractKickoffTimes(storedMatches)
    };
    boardsByDate.set(key, entry);

    while (boardsByDate.size > MAX_CACHED_DAYS) {
        const oldestKey = boardsByDate.keys().next().value;
        boardsByDate.delete(oldestKey);
    }
    return entry;
}

function parseClockMinutes(m) {
    const raw = (typeof m === 'string')
        ? m.trim()
        : String(m?.status?.clock || m?.status?.detail || '').trim();
    if (!raw) return 0;
    if (/^(FT|Full\s*Time|Final|AET|AP|Finished|Postp|Canc|Abd)/i.test(raw)) return 130;
    if (/^(HT|Half[\s-]*Time|Halftime|Break)$/i.test(raw)) return 45.5;
    if (/^(ET|Pen\.?|Penalties)$/i.test(raw)) return 105;
    // Stoppage time: 45'+1' / 45+6' -> 45.01..45.30 (strictly < HT 45.5 < 46'); 90'+4' -> 90.04
    const stopMatch = raw.match(/^(\d{1,3})['’]?\s*\+\s*(\d{1,2})['’]?$/);
    if (stopMatch) {
        const base = parseInt(stopMatch[1], 10);
        const added = Math.min(parseInt(stopMatch[2], 10), 30);
        return base + (added * 0.01);
    }
    const match = raw.match(/(\d{1,3})/);
    return match ? parseInt(match[1], 10) : 0;
}

function finalizeMatchToFt(m) {
    const hScore = Number(m?.home?.score ?? 0);
    const aScore = Number(m?.away?.score ?? 0);
    const hasScores = !Number.isNaN(hScore) && !Number.isNaN(aScore);
    return {
        ...m,
        _missedLivePolls: 0,
        _autoFinalized: true,
        _autoFinalizedAt: Date.now(),
        status: {
            ...(m.status || {}),
            state: 'post',
            name: 'STATUS_FULL_TIME',
            description: 'Full Time',
            clock: 'FT',
            detail: 'FT',
            short_detail: 'FT',
            completed: true,
            isLive: false
        },
        home: {
            ...(m.home || {}),
            ...(hasScores ? { winner: hScore > aScore } : {})
        },
        away: {
            ...(m.away || {}),
            ...(hasScores ? { winner: aScore > hScore } : {})
        }
    };
}

function getReadyBoard(dateKey, { status = 'all', maxAgeMs = 12 * 60 * 60 * 1000 } = {}) {
    const key = normalizeDateKey(dateKey);
    const entry = boardsByDate.get(key);
    if (!entry) return null;
    if (maxAgeMs > 0 && (Date.now() - entry.generatedAt > maxAgeMs)) return null;

    // Auto-finalize any match stuck in live state well past full-time (e.g., 90+ games after kickoff + 120m, or 155m hard cap)
    const nowMs = Date.now();
    for (let i = 0; i < entry.matches.length; i++) {
        const m = entry.matches[i];
        if (!isMatchLive(m)) continue;
        const kickoffTs = m.date ? Date.parse(m.date) : NaN;
        if (!Number.isFinite(kickoffTs)) continue;
        const elapsedMs = nowMs - kickoffTs;
        const mins = parseClockMinutes(m);
        if (elapsedMs > 155 * 60 * 1000 || (mins >= 90 && elapsedMs > 120 * 60 * 1000)) {
            entry.matches[i] = finalizeMatchToFt(m);
        }
    }

    const activeMatches = entry.matches.filter((m) => !(m._crossDayLive && !isMatchLive(m)));
    let filtered = activeMatches;
    if (status === 'live') {
        filtered = activeMatches.filter(isMatchLive);
    } else if (status === 'finished') {
        filtered = activeMatches.filter(isMatchFinished);
    } else if (status === 'scheduled') {
        filtered = activeMatches.filter((m) => !isMatchLive(m) && !isMatchFinished(m));
    }

    return {
        dateKey: entry.dateKey,
        generatedAt: entry.generatedAt,
        lastPatchedAt: entry.lastPatchedAt,
        hasLive: activeMatches.some(isMatchLive),
        matches: filtered
    };
}

function patchLiveMatchesInBoard(dateKey, liveMatches, { isFullSnapshot = true } = {}) {
    const key = normalizeDateKey(dateKey);
    const entry = boardsByDate.get(key);
    if (!entry || !Array.isArray(liveMatches)) return 0;

    const nowMs = Date.now();
    const liveKeySet = new Set();
    let patchedCount = 0;

    for (const live of liveMatches) {
        if (!live) continue;
        const keys = matchIdentityKeys(live);
        if (!live._fromDbFallback) {
            for (const k of keys) liveKeySet.add(k);
        }

        let existingIdx = -1;
        for (const k of keys) {
            if (entry.indexByKey.has(k)) {
                existingIdx = entry.indexByKey.get(k);
                break;
            }
        }
        // Fuzzy fallback: prevent duplicate live rows when one feed has a city/transliteration variant (e.g. GVVV Veenendaal vs GVVV, Al Feyha vs Al Fayha)
        if (existingIdx < 0) {
            const liveTier = getBoardMatchTier(live);
            const liveSlug = live.league?.slug || live.league_slug || '';
            const liveH = live.home?.name || live.home?.displayName || live.home?.display_name || '';
            const liveA = live.away?.name || live.away?.displayName || live.away?.display_name || '';
            for (let i = 0; i < entry.matches.length; i++) {
                const ex = entry.matches[i];
                if (!ex || getBoardMatchTier(ex) !== liveTier) continue;
                const exSlug = ex.league?.slug || ex.league_slug || '';
                if (!areSlugsCompatibleForBoardPatch(exSlug, liveSlug)) continue;
                const exH = ex.home?.name || ex.home?.displayName || ex.home?.display_name || '';
                const exA = ex.away?.name || ex.away?.displayName || ex.away?.display_name || '';
                if ((boardTeamNamesFuzzyMatch(liveH, exH) && boardTeamNamesFuzzyMatch(liveA, exA)) ||
                    (boardTeamNamesFuzzyMatch(liveH, exA) && boardTeamNamesFuzzyMatch(liveA, exH))) {
                    existingIdx = i;
                    break;
                }
            }
        }

        if (existingIdx >= 0) {
            const existing = entry.matches[existingIdx];
            const exFinished = isMatchFinished(existing);
            const lvFinished = isMatchFinished(live);
            const exH = parseNumericScore(existing.home?.score);
            const exA = parseNumericScore(existing.away?.score);
            const lvH = parseNumericScore(live.home?.score);
            const lvA = parseNumericScore(live.away?.score);
            const existingGoals = (exH ?? 0) + (exA ?? 0);
            const liveGoals = (lvH ?? 0) + (lvA ?? 0);

            // Protect legitimately finished matches from reverting to live,
            // EXCEPT when heuristically auto-finalized, when within an impossible-FT window (< 102m) with an active live clock,
            // or when within a plausible live window with new goals scored.
            if (exFinished && !lvFinished) {
                const kickoffTs = existing.date ? Date.parse(existing.date) : NaN;
                const elapsedMs = Number.isFinite(kickoffTs) ? (nowMs - kickoffTs) : Infinity;
                const isPostpOrCanc = /^(Postp|Canc|Abd)/i.test(String(existing.status?.detail || existing.status?.clock || ''));
                const hasConcreteLiveClock = Boolean(
                    live.status?.isLive ||
                    /^(HT|\d{1,3}(?:\+\d{1,2})?'?)$/i.test(String(live.status?.clock || live.status?.detail || '').trim())
                );
                const canRevive = Boolean(existing._autoFinalized)
                    || (!isPostpOrCanc && elapsedMs >= 0 && elapsedMs < 102 * 60 * 1000 && hasConcreteLiveClock)
                    || (!isPostpOrCanc && elapsedMs >= 0 && elapsedMs < 155 * 60 * 1000 && liveGoals > existingGoals);
                if (!canRevive) continue;
            } else if (exFinished && lvFinished) {
                // Both finished: only update if healing an auto-finalized entry or incoming has a higher score
                const canUpgradeFt = Boolean(existing._autoFinalized && lvH !== null && lvA !== null)
                    || (lvH !== null && lvA !== null && liveGoals > existingGoals);
                if (!canUpgradeFt) continue;
            }

            // Guard against stale DB fallback rows locking an existing live match at an old clock/score
            if (live._fromDbFallback && !exFinished && !lvFinished && parseClockMinutes(existing) >= parseClockMinutes(live)) {
                continue;
            }

            // Guard against lagging live sources (e.g. stale DB snapshot at 45' 1-0) regressing a newer live state (78' 2-1)
            const preventLiveRegression = !exFinished && !lvFinished &&
                exH !== null && exA !== null && lvH !== null && lvA !== null &&
                existingGoals > liveGoals &&
                parseClockMinutes(existing) > parseClockMinutes(live);

            // Preserve canonical specific league metadata (e.g., esp.1, Netherlands) over generic live slugs (other/.lower) or International fallback
            const existingSlug = existing.league?.slug || existing.league_slug || '';
            const liveSlug = live.league?.slug || live.league_slug || '';
            const exCountryGeneric = !existing.league?.country || /^(international|world|other)$/i.test(String(existing.league.country).trim());
            const lvCountryGeneric = !live.league?.country || /^(international|world|other)$/i.test(String(live.league.country).trim());
            const keepExistingLeague = (!isGenericSlug(existingSlug) && (isGenericSlug(liveSlug) || (existingSlug !== liveSlug && lvCountryGeneric)))
                || (!exCountryGeneric && lvCountryGeneric);
            const mergedLeague = keepExistingLeague
                ? { ...(live.league || {}), ...(existing.league || {}) }
                : { ...(existing.league || {}), ...(live.league || {}) };
            if (!exCountryGeneric && lvCountryGeneric && mergedLeague) mergedLeague.country = existing.league.country;
            if (exCountryGeneric && !lvCountryGeneric && mergedLeague) mergedLeague.country = live.league.country;

            const finalHScore = preventLiveRegression ? existing.home?.score : (live.home?.score ?? existing.home?.score);
            const finalAScore = preventLiveRegression ? existing.away?.score : (live.away?.score ?? existing.away?.score);
            const mergedFinished = preventLiveRegression ? exFinished : lvFinished;
            const hasValidMergedScores = Number.isFinite(Number(finalHScore)) && Number.isFinite(Number(finalAScore));

            const merged = {
                ...existing,
                _missedLivePolls: 0,
                _autoFinalized: false,
                _lastSeenLiveAt: nowMs,
                status: preventLiveRegression
                    ? existing.status
                    : {
                        ...(existing.status || {}),
                        ...(live.status || {})
                    },
                home: {
                    ...(existing.home || {}),
                    ...(live.home || {}),
                    ...(preventLiveRegression ? { score: existing.home.score } : {}),
                    winner: mergedFinished && hasValidMergedScores ? Number(finalHScore) > Number(finalAScore) : false,
                    logo: existing.home?.logo || live.home?.logo || ''
                },
                away: {
                    ...(existing.away || {}),
                    ...(live.away || {}),
                    ...(preventLiveRegression ? { score: existing.away.score } : {}),
                    winner: mergedFinished && hasValidMergedScores ? Number(finalAScore) > Number(finalHScore) : false,
                    logo: existing.away?.logo || live.away?.logo || ''
                },
                league: mergedLeague,
                league_slug: mergedLeague?.slug || (keepExistingLeague ? existingSlug : (liveSlug || existingSlug))
            };
            entry.matches[existingIdx] = merged;
            for (const k of keys) entry.indexByKey.set(k, existingIdx);
            for (const k of matchIdentityKeys(existing)) liveKeySet.add(k);
            patchedCount++;
        } else {
            // Only append genuinely live in-play matches not yet in board (never completed/old, stale, future, or scheduled matches)
            if (!isMatchLive(live) || isMatchFinished(live)) continue;
            let crossDayLive = false;
            if (live.date) {
                const liveDateObj = live.date instanceof Date ? live.date : new Date(live.date);
                if (!isNaN(liveDateObj.getTime())) {
                    const elapsedMs = nowMs - liveDateObj.getTime();
                    if (elapsedMs > 160 * 60 * 1000 || elapsedMs < -10 * 60 * 1000) continue;
                    const liveUtcKey = `${liveDateObj.getUTCFullYear()}${String(liveDateObj.getUTCMonth() + 1).padStart(2, '0')}${String(liveDateObj.getUTCDate()).padStart(2, '0')}`;
                    if (liveUtcKey !== key) {
                        crossDayLive = true;
                    }
                }
            }
            const idx = entry.matches.length;
            const copy = {
                ...live,
                _missedLivePolls: 0,
                _autoFinalized: false,
                _lastSeenLiveAt: nowMs,
                ...(crossDayLive ? { _crossDayLive: true } : {})
            };
            entry.matches.push(copy);
            for (const k of keys) {
                if (!entry.indexByKey.has(k)) entry.indexByKey.set(k, idx);
            }
            if (copy.date) {
                const ts = Date.parse(copy.date);
                if (Number.isFinite(ts)) entry.kickoffTimes.push(ts);
            }
            patchedCount++;
        }
    }

    // Reconcile matches that were live in the cached board but dropped out of the latest full live snapshot -> FT
    // Guard against premature FT during 1st half / HT / mid-2nd half provider hiccups (a 90m+HT match needs >= 105m).
    if (isFullSnapshot) {
        for (let i = 0; i < entry.matches.length; i++) {
            const m = entry.matches[i];
            if (!isMatchLive(m)) continue;
            const keys = matchIdentityKeys(m);
            const stillLive = keys.some((k) => liveKeySet.has(k));
            if (stillLive) continue;

            const missed = (m._missedLivePolls || 0) + 1;
            const mins = parseClockMinutes(m);
            const kickoffTs = m.date ? Date.parse(m.date) : NaN;
            const hasKickoff = Number.isFinite(kickoffTs);
            const elapsedMs = hasKickoff ? (nowMs - kickoffTs) : 0;

            const shouldFinalize = hasKickoff
                ? (
                    (mins >= 90 && elapsedMs >= 115 * 60 * 1000) ||
                    (mins >= 88 && missed >= 2 && elapsedMs >= 115 * 60 * 1000) ||
                    (elapsedMs >= 135 * 60 * 1000 && missed >= 2) ||
                    (elapsedMs >= 160 * 60 * 1000)
                )
                : ((mins >= 90 && missed >= 2) || missed >= 6);

            if (shouldFinalize) {
                entry.matches[i] = finalizeMatchToFt(m);
                patchedCount++;
            } else {
                entry.matches[i] = { ...m, _missedLivePolls: missed };
            }
        }
    }

    if (patchedCount > 0) {
        entry.lastPatchedAt = nowMs;
    }
    return patchedCount;
}

function hasActiveMatchWindow(nowMs = Date.now(), dateKey = null) {
    const key = normalizeDateKey(dateKey || getWatDateKey(nowMs));
    const entry = boardsByDate.get(key);
    // If today's board isn't cached yet, assume active so boot/first sync runs normally
    if (!entry) return true;

    if (entry.matches.some(isMatchLive)) return true;

    for (const kickoffTs of entry.kickoffTimes) {
        if (nowMs >= (kickoffTs - PRE_KICKOFF_LEAD_MS) && nowMs <= (kickoffTs + POST_KICKOFF_WINDOW_MS)) {
            return true;
        }
    }
    return false;
}

function getNextWatSyncDelayMs(nowMs = Date.now(), slots = DEFAULT_WAT_SYNC_SLOTS) {
    const watNow = new Date(nowMs + WAT_OFFSET_MS);
    const y = watNow.getUTCFullYear();
    const m = watNow.getUTCMonth();
    const d = watNow.getUTCDate();

    let bestDelay = Infinity;
    let bestLabel = slots[0]?.label || '09:00 WAT';

    for (const dayDelta of [0, 1]) {
        for (const slot of slots) {
            const targetWatUtc = Date.UTC(y, m, d + dayDelta, slot.hour, slot.minute, 0, 0) - WAT_OFFSET_MS;
            const delay = targetWatUtc - nowMs;
            if (delay > 1000 && delay < bestDelay) {
                bestDelay = delay;
                bestLabel = slot.label;
            }
        }
    }

    return {
        delayMs: Number.isFinite(bestDelay) ? bestDelay : 6 * 60 * 60 * 1000,
        label: bestLabel
    };
}

function findMatchInBoards(matchOrId) {
    if (!matchOrId || boardsByDate.size === 0) return null;
    const keys = typeof matchOrId === 'string' || typeof matchOrId === 'number'
        ? [`id:${String(matchOrId)}`, `ev:${String(matchOrId)}`, `ls:${String(matchOrId)}`, `espn:${String(matchOrId)}`, `uid:${String(matchOrId)}`]
        : matchIdentityKeys(matchOrId);
    if (!keys.length) return null;

    // Check most recently cached boards first
    const entries = Array.from(boardsByDate.values()).reverse();
    for (const entry of entries) {
        for (const k of keys) {
            if (entry.indexByKey.has(k)) {
                const idx = entry.indexByKey.get(k);
                const m = entry.matches[idx];
                if (m) return m;
            }
        }
    }
    return null;
}

function patchMatchInBoards(matchUpdate, { authoritative = false } = {}) {
    if (!matchUpdate || boardsByDate.size === 0) return false;
    const keys = matchIdentityKeys(matchUpdate);
    if (!keys.length) return false;

    const isAuthoritative = Boolean(authoritative || matchUpdate._authoritative);
    let patched = false;
    for (const entry of boardsByDate.values()) {
        let idx = -1;
        let matchedKey = '';
        for (const k of keys) {
            if (entry.indexByKey.has(k)) {
                idx = entry.indexByKey.get(k);
                matchedKey = k;
                break;
            }
        }
        if (idx < 0) continue;
        const existing = entry.matches[idx];
        if (!existing) continue;

        // When matched only by team pair (no exact ID match), guard against cross-day & cross-league collisions
        if (matchedKey.startsWith('pair:')) {
            const exSlug = existing.league?.slug || existing.league_slug || '';
            const upSlug = matchUpdate.league?.slug || matchUpdate.league_slug || '';
            if (!areSlugsCompatibleForBoardPatch(exSlug, upSlug)) continue;
            const exTs = existing.date ? Date.parse(existing.date) : NaN;
            const upTs = matchUpdate.date ? Date.parse(matchUpdate.date) : NaN;
            if (Number.isFinite(exTs) && Number.isFinite(upTs) && Math.abs(exTs - upTs) > 36 * 3600 * 1000) {
                continue;
            }
        }

        const exH = parseNumericScore(existing.home?.score);
        const exA = parseNumericScore(existing.away?.score);
        const upH = parseNumericScore(matchUpdate.home?.score);
        const upA = parseNumericScore(matchUpdate.away?.score);
        const exGoals = (exH ?? 0) + (exA ?? 0);
        const upGoals = (upH ?? 0) + (upA ?? 0);

        const exFinished = isMatchFinished(existing);
        const exLive = !exFinished && isMatchLive(existing);
        const upFinished = isMatchFinished(matchUpdate);
        const upLive = !upFinished && isMatchLive(matchUpdate);
        const nowMs = Date.now();
        const kickoffTs = existing.date ? Date.parse(existing.date) : NaN;
        const elapsedMs = Number.isFinite(kickoffTs) ? (nowMs - kickoffTs) : Infinity;
        const exIsPostpOrCanc = /^(Postp|Canc|Abd|PST|PPD)/i.test(String(existing.status?.detail || existing.status?.clock || '')) ||
            /STATUS_POSTPONED|STATUS_CANCELED/i.test(String(existing.status?.name || ''));
        const upIsPostpOrCanc = /^(Postp|Canc|Abd|PST|PPD)/i.test(String(matchUpdate.status?.detail || matchUpdate.status?.clock || '')) ||
            /STATUS_POSTPONED|STATUS_CANCELED/i.test(String(matchUpdate.status?.name || '')) ||
            String(matchUpdate.status?.state || '').toLowerCase() === 'postponed';

        if (upIsPostpOrCanc && (!exIsPostpOrCanc || exH !== null || exA !== null)) {
            entry.matches[idx] = {
                ...existing,
                _autoFinalized: false,
                status: {
                    ...(existing.status || {}),
                    ...(matchUpdate.status || {}),
                    state: 'postponed',
                    name: matchUpdate.status?.name || 'STATUS_POSTPONED',
                    description: matchUpdate.status?.description || 'Postponed',
                    detail: matchUpdate.status?.detail || 'Postp.',
                    clock: matchUpdate.status?.clock || 'Postp.',
                    completed: false,
                    isLive: false
                },
                home: { ...(existing.home || {}), score: null, winner: false },
                away: { ...(existing.away || {}), score: null, winner: false }
            };
            entry.lastPatchedAt = nowMs;
            patched = true;
            continue;
        }

        const hasConcreteLiveClock = Boolean(
            matchUpdate.status?.isLive ||
            /^(HT|\d{1,3}(?:\+\d{1,2})?'?)$/i.test(String(matchUpdate.status?.clock || matchUpdate.status?.detail || '').trim())
        );
        const canReviveFromFt = Boolean(
            exFinished && upLive && !exIsPostpOrCanc && (
                Boolean(existing._autoFinalized) ||
                (elapsedMs >= 0 && elapsedMs < 102 * 60 * 1000 && hasConcreteLiveClock) ||
                (elapsedMs >= 0 && elapsedMs < 155 * 60 * 1000 && upH !== null && upA !== null && upGoals > exGoals)
            )
        );
        const transitionedToLive = Boolean(!exFinished && !exLive && upLive);
        const canHealAutoFinalized = Boolean(
            existing._autoFinalized && upFinished && upH !== null && upA !== null &&
            (isAuthoritative || upH !== exH || upA !== exA)
        );
        const authoritativeFtCorrection = Boolean(
            isAuthoritative && upFinished && upH !== null && upA !== null &&
            (upH !== exH || upA !== exA)
        );
        const scoreChangedOnFinish = Boolean(
            !exFinished && upFinished && upH !== null && upA !== null && (upH !== exH || upA !== exA)
        );
        const liveVarDisallowedCorrection = Boolean(
            !exFinished && upLive && upH !== null && upA !== null &&
            upGoals < exGoals &&
            (isAuthoritative || parseClockMinutes(matchUpdate) >= parseClockMinutes(existing))
        );
        const scoreImproved = upH !== null && upA !== null && (
            upGoals > exGoals ||
            (exH === null || exA === null) ||
            canHealAutoFinalized ||
            authoritativeFtCorrection ||
            scoreChangedOnFinish ||
            liveVarDisallowedCorrection ||
            (canReviveFromFt && upGoals >= exGoals)
        );
        const statusImproved = (!exFinished && upFinished);
        const liveClockAdvanced = Boolean(
            !exFinished && upLive &&
            parseClockMinutes(matchUpdate) > parseClockMinutes(existing) &&
            (upH === null || upA === null || upGoals >= exGoals || liveVarDisallowedCorrection)
        );
        const shouldApplyLiveStatus = canReviveFromFt || transitionedToLive || liveClockAdvanced;

        if (scoreImproved || statusImproved || shouldApplyLiveStatus) {
            const nextH = scoreImproved ? upH : existing.home?.score;
            const nextA = scoreImproved ? upA : existing.away?.score;
            const nextStatus = statusImproved
                ? {
                    ...(existing.status || {}),
                    ...(matchUpdate.status || {}),
                    state: 'post',
                    completed: true,
                    isLive: false,
                    clock: matchUpdate.status?.clock || 'FT',
                    detail: matchUpdate.status?.detail || 'FT'
                }
                : (shouldApplyLiveStatus
                    ? (() => {
                        const liveClockStr = String(matchUpdate.status?.clock || matchUpdate.status?.detail || existing.status?.clock || '').trim();
                        const liveDescStr = String(matchUpdate.status?.description || existing.status?.description || '').trim();
                        const liveShortRaw = String(matchUpdate.status?.shortDetail || '').trim();
                        const liveShort = (liveShortRaw && !/^scheduled$/i.test(liveShortRaw))
                            ? liveShortRaw
                            : (liveClockStr || 'Live');
                        const clkMatch = /^(\d{1,3})/.exec(liveClockStr);
                        const clkMin = clkMatch ? Number(clkMatch[1]) : NaN;
                        let fixedPeriod = Number(matchUpdate.status?.period ?? existing.status?.period);
                        if (/1st\s*half|first\s*half/i.test(liveDescStr) || (Number.isFinite(clkMin) && clkMin >= 1 && clkMin <= 45 && !/\+/.test(liveClockStr))) {
                            fixedPeriod = 1;
                        } else if (!Number.isFinite(fixedPeriod) || fixedPeriod < 1) {
                            fixedPeriod = (Number.isFinite(clkMin) && clkMin >= 46) ? 2 : 1;
                        }
                        return {
                            ...(existing.status || {}),
                            ...(matchUpdate.status || {}),
                            state: 'in',
                            completed: false,
                            isLive: true,
                            shortDetail: liveShort,
                            period: fixedPeriod
                        };
                    })()
                    : existing.status);

            entry.matches[idx] = {
                ...existing,
                ...((upFinished && (isAuthoritative || scoreImproved)) || canReviveFromFt ? { _autoFinalized: false } : {}),
                ...(shouldApplyLiveStatus ? { _missedLivePolls: 0, _lastSeenLiveAt: nowMs } : {}),
                status: nextStatus,
                home: {
                    ...(existing.home || {}),
                    ...(nextH !== undefined ? { score: nextH } : {}),
                    ...(nextStatus?.completed && Number.isFinite(Number(nextH)) && Number.isFinite(Number(nextA))
                        ? { winner: Number(nextH) > Number(nextA) }
                        : (shouldApplyLiveStatus ? { winner: false } : {}))
                },
                away: {
                    ...(existing.away || {}),
                    ...(nextA !== undefined ? { score: nextA } : {}),
                    ...(nextStatus?.completed && Number.isFinite(Number(nextH)) && Number.isFinite(Number(nextA))
                        ? { winner: Number(nextA) > Number(nextH) }
                        : (shouldApplyLiveStatus ? { winner: false } : {}))
                }
            };
            entry.lastPatchedAt = nowMs;
            patched = true;
        }
    }
    return patched;
}

function patchMatchesInBoards(matchUpdates, opts = {}) {
    if (!Array.isArray(matchUpdates) || matchUpdates.length === 0 || boardsByDate.size === 0) return 0;
    let count = 0;
    for (const m of matchUpdates) {
        if (m && patchMatchInBoards(m, opts)) count++;
    }
    return count;
}

function extractScoreFromKeyEvents(keyEvents = []) {
    if (!Array.isArray(keyEvents) || keyEvents.length === 0) return null;
    let bestH = -1;
    let bestA = -1;
    let homeGoals = 0;
    let awayGoals = 0;
    let countedGoals = 0;

    for (const ev of keyEvents) {
        if (!ev) continue;
        const typeStr = String(ev.type?.text || ev.type || '');
        const txt = String(ev.text || '');
        const isNonScoring = /\b(miss|missed|saved|disallowed|cancelled|canceled|overturned|no goal|awarded)\b/i.test(`${typeStr} ${txt}`);
        const isGoal = !isNonScoring && (
            Boolean(ev.scoringPlay) ||
            /\b(goal|own goal|penalty\s*-\s*scored|penalty\s+goal)\b/i.test(typeStr)
        );
        if (!isGoal) continue;

        if (Array.isArray(ev.Sc) && ev.Sc.length >= 2) {
            const h = Number(ev.Sc[0]);
            const a = Number(ev.Sc[1]);
            if (Number.isFinite(h) && Number.isFinite(a) && (h + a) >= (bestH + bestA)) {
                bestH = h;
                bestA = a;
            }
        }
        const scoreTag = txt.match(/\((\d+)\s*[-–:]\s*(\d+)\)\s*$/);
        if (scoreTag) {
            const h = parseInt(scoreTag[1], 10);
            const a = parseInt(scoreTag[2], 10);
            if (Number.isFinite(h) && Number.isFinite(a) && (h + a) >= (bestH + bestA)) {
                bestH = h;
                bestA = a;
            }
        }
        if (ev.team?.side === 'home' || ev.team?.homeAway === 'home') {
            homeGoals++;
            countedGoals++;
        } else if (ev.team?.side === 'away' || ev.team?.homeAway === 'away') {
            awayGoals++;
            countedGoals++;
        }
    }

    if (bestH >= 0 && bestA >= 0) return { home: bestH, away: bestA, hasExplicitSc: true };
    if (countedGoals > 0) return { home: homeGoals, away: awayGoals, hasExplicitSc: false };
    return null;
}

function normalizeCandidateState(statusObj) {
    if (!statusObj) return { state: 'unknown', completed: false, isLive: false, clock: '', detail: '' };
    const type = statusObj.type || {};
    const rawState = String(statusObj.state || type.state || '').toLowerCase();
    // Numeric statusObj.clock (from ESPN / serializeStatus) is raw SECONDS (e.g. 120 = 2'), NEVER minutes!
    const safeClockStr = (typeof statusObj.clock === 'number')
        ? (statusObj.clock >= 60 ? `${Math.floor(statusObj.clock / 60)}'` : (statusObj.clock > 0 ? "1'" : ''))
        : String(statusObj.clock || '').trim();
    const displayClockStr = String(statusObj.displayClock || '').trim();
    const detail = String(statusObj.detail || statusObj.short_detail || type.shortDetail || type.detail || displayClockStr || safeClockStr || '').trim();
    const clock = String(displayClockStr || type.shortDetail || statusObj.short_detail || safeClockStr || detail || '').trim();
    const completed = Boolean(
        statusObj.completed ||
        type.completed ||
        rawState === 'post' ||
        /^(FT|AET|AP|Final|Postp|Canc|Abd)/i.test(detail)
    );
    const isLive = !completed && Boolean(statusObj.isLive || rawState === 'in');
    const state = completed ? 'post' : (isLive ? 'in' : (rawState === 'pre' ? 'pre' : 'unknown'));
    return { state, completed, isLive, clock, detail };
}

function parseNumericScore(val) {
    if (val === null || val === undefined || val === '' || val === '—' || val === '-') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Reconcile a serialized match summary header against dailyBoardCache, live feed, LiveScore details,
 * and the summary's own goal timeline so Home Display and Match Detail/Telemetry NEVER disagree.
 */
function reconcileSummaryWithBoardAndEvents(summary, { boardMatch = null, liveMatch = null, lsData = null, nowMs = Date.now() } = {}) {
    if (!summary?.header?.competitions?.[0]) return { summary, boardNeedsHeal: false };
    const comp = summary.header.competitions[0];
    const competitors = Array.isArray(comp.competitors) ? comp.competitors : [];
    const homeComp = competitors.find(c => c.homeAway === 'home') || competitors[0];
    const awayComp = competitors.find(c => c.homeAway === 'away') || competitors[1];
    if (!homeComp || !awayComp) return { summary, boardNeedsHeal: false };

    const curStatus = normalizeCandidateState(comp.status);
    const curH = parseNumericScore(homeComp.score);
    const curA = parseNumericScore(awayComp.score);

    const candidates = [
        { source: 'summary', status: curStatus, home: curH, away: curA }
    ];

    if (boardMatch) {
        candidates.push({
            source: 'board',
            status: normalizeCandidateState(boardMatch.status),
            home: parseNumericScore(boardMatch.home?.score),
            away: parseNumericScore(boardMatch.away?.score)
        });
    }
    if (liveMatch) {
        candidates.push({
            source: 'live',
            status: normalizeCandidateState(liveMatch.status),
            home: parseNumericScore(liveMatch.home?.score),
            away: parseNumericScore(liveMatch.away?.score)
        });
    }
    if (lsData && (lsData.score || lsData.status)) {
        candidates.push({
            source: 'livescore',
            status: normalizeCandidateState(lsData.status),
            home: parseNumericScore(lsData.score?.home),
            away: parseNumericScore(lsData.score?.away)
        });
    }

    const timelineScore = extractScoreFromKeyEvents(summary.keyEvents || comp.details || []);
    const authoritativeCandidates = candidates.filter(c => c.home !== null && c.away !== null);
    const lsExplicitFinalScore = candidates.find(c =>
        c.source === 'livescore' && c.home !== null && c.away !== null && c.status.completed
    );
    // Only consider timeline-derived score if no authoritative scoreboard score exists,
    // OR if timeline carries explicit provider running-score arrays (`Sc`) and LiveScore FT didn't explicitly contradict it.
    // Prevents missed penalties / stray SportScore incidents from turning an authentic 0-0 into 0-1.
    if (timelineScore && (
        authoritativeCandidates.length === 0 ||
        (timelineScore.hasExplicitSc && !lsExplicitFinalScore)
    )) {
        candidates.push({
            source: 'timeline',
            status: { state: 'unknown', completed: false, isLive: false, clock: '', detail: '' },
            home: timelineScore.home,
            away: timelineScore.away
        });
    }

    const kickoffTs = comp.date ? Date.parse(comp.date) : (boardMatch?.date ? Date.parse(boardMatch.date) : NaN);
    const elapsedMs = Number.isFinite(kickoffTs) ? (nowMs - kickoffTs) : NaN;
    const isPostponedHint = candidates.some(c => /^(Postp|Canc|Abd|PST|PPD)/i.test(String(c.status.detail || c.status.clock || '')) || /STATUS_POSTPONED|STATUS_CANCELED/i.test(String(comp.status?.name || comp.status?.type?.name || '')));
    const isFutureUnplayed = Number.isFinite(kickoffTs) && kickoffTs > (nowMs + 5 * 60 * 1000) && !isPostponedHint;

    // Hard postponed/cancelled guard: postponed matches never played and must NEVER display a scoreline (e.g. 1-0) or FT
    if (isPostponedHint) {
        const postpLabel = candidates.some(c => /^Canc/i.test(String(c.status.detail || c.status.clock || ''))) ? 'Canc.' : 'Postp.';
        homeComp.score = '';
        awayComp.score = '';
        homeComp.winner = false;
        awayComp.winner = false;
        summary.keyEvents = [];
        comp.details = [];
        comp.status = {
            ...(comp.status || {}),
            state: 'post',
            displayClock: postpLabel,
            clock: postpLabel,
            detail: postpLabel,
            completed: true,
            isLive: false,
            type: {
                ...(comp.status?.type || {}),
                name: postpLabel === 'Canc.' ? 'STATUS_CANCELED' : 'STATUS_POSTPONED',
                state: 'post',
                completed: true,
                shortDetail: postpLabel,
                detail: postpLabel,
                description: postpLabel === 'Canc.' ? 'Cancelled' : 'Postponed'
            }
        };
        return {
            summary,
            boardNeedsHeal: false,
            reconciled: {
                homeScore: null,
                awayScore: null,
                status: { state: 'post', completed: true, isLive: false, clock: postpLabel, detail: postpLabel }
            }
        };
    }

    // Hard pre-kickoff guard: a match whose kickoff is in the future cannot be Live, Finished, or carry a score/timeline
    if (isFutureUnplayed) {
        homeComp.score = '';
        awayComp.score = '';
        homeComp.winner = false;
        awayComp.winner = false;
        summary.keyEvents = [];
        comp.details = [];
        comp.status = {
            ...(comp.status || {}),
            state: 'pre',
            displayClock: '',
            clock: '',
            detail: 'Scheduled',
            completed: false,
            isLive: false,
            type: {
                ...(comp.status?.type || {}),
                state: 'pre',
                completed: false,
                shortDetail: 'Scheduled',
                detail: 'Scheduled',
                description: 'Scheduled'
            }
        };
        return {
            summary,
            boardNeedsHeal: false,
            reconciled: {
                homeScore: null,
                awayScore: null,
                status: { state: 'pre', completed: false, isLive: false, clock: '', detail: 'Scheduled' }
            }
        };
    }

    // 1. Resolve authoritative status (always pick the plausible live candidate with the HIGHEST clock minute!)
    // Guard against bogus 120' clocks on games that just kicked off (e.g. 120 seconds serialized as 120 minutes).
    let bestStatus = curStatus;
    const elapsedMin = Number.isFinite(elapsedMs) ? (elapsedMs / 60000) : NaN;
    const isClockPlausibleForElapsed = (cand) => {
        if (!Number.isFinite(elapsedMin) || elapsedMin < -5 || elapsedMin > 115) return true;
        const cMin = parseClockMinutes({ status: cand.status });
        if (!Number.isFinite(cMin) || cMin <= 0) return true;
        return cMin <= Math.max(elapsedMin + 25, 50);
    };
    const allLiveWithClock = candidates.filter(c =>
        c.status.isLive && /^(HT|\d{1,3}(?:\+\d{1,2})?'?)$/i.test(String(c.status.clock || c.status.detail || '').trim())
    );
    const plausibleLiveWithClock = allLiveWithClock.filter(isClockPlausibleForElapsed);
    const liveCandidatesWithClock = (plausibleLiveWithClock.length ? plausibleLiveWithClock : allLiveWithClock)
        .sort((a, b) => parseClockMinutes({ status: b.status }) - parseClockMinutes({ status: a.status }));
    const anyLiveWithConcreteClock = liveCandidatesWithClock[0] || null;
    const anyCompleted = candidates.find(c => c.status.completed);

    if (anyCompleted) {
        const isPostp = /^(Postp|Canc|Abd)/i.test(anyCompleted.status.detail);
        const insideImpossibleFtWindow = Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < 102 * 60 * 1000;
        if (!isPostp && insideImpossibleFtWindow && anyLiveWithConcreteClock) {
            bestStatus = anyLiveWithConcreteClock.status;
        } else {
            bestStatus = anyCompleted.status;
        }
    } else if (anyLiveWithConcreteClock) {
        bestStatus = anyLiveWithConcreteClock.status;
    } else {
        const anyIn = candidates.find(c => c.status.state === 'in');
        if (anyIn) bestStatus = anyIn.status;
    }

    // Hard stale-Live protection: a match > 155m past kickoff with no live-feed confirmation cannot still be "Live"
    const confirmedActiveInLiveFeed = Boolean(liveMatch && isMatchLive(liveMatch));
    if (bestStatus.state === 'in' && Number.isFinite(elapsedMs) && elapsedMs > 155 * 60 * 1000 && !confirmedActiveInLiveFeed) {
        bestStatus = {
            state: 'post',
            completed: true,
            isLive: false,
            clock: 'FT',
            detail: 'FT'
        };
    }

    // 2. Resolve authoritative score:
    // - If LiveScore explicitly reports a completed FT score (Tr1/Tr2), trust it over stale/corrupted higher scores.
    // - During live play, if a strictly fresher live clock (e.g. board at 112' vs stale summary at 90+7') reports
    //   a lower score (e.g. 0-0 after VAR overturn or entering ET with 0 confirmed goals in timeline), trust the fresher live clock!
    // - Otherwise take the highest non-regressing score among authoritative candidates.
    let bestH = curH;
    let bestA = curA;
    const scoredLiveWithClock = liveCandidatesWithClock.filter(c => c.home !== null && c.away !== null);
    const freshestLive = scoredLiveWithClock[0] || null;
    const curClockMin = parseClockMinutes({ status: curStatus });
    const freshestClockMin = freshestLive ? parseClockMinutes({ status: freshestLive.status }) : 0;
    const hasConfirmedTimelineGoals = Boolean(timelineScore && (timelineScore.home + timelineScore.away) > 0);
    const summaryHasUnconfirmedHigherScore = Boolean(
        freshestLive &&
        curH !== null && curA !== null &&
        (freshestLive.home + freshestLive.away) < (curH + curA) &&
        (
            (freshestClockMin >= curClockMin + 2 && !hasConfirmedTimelineGoals) ||
            (freshestLive.source !== 'summary' && freshestClockMin >= curClockMin && !hasConfirmedTimelineGoals && Array.isArray(summary.keyEvents) && summary.keyEvents.length > 0)
        )
    );

    if (lsExplicitFinalScore) {
        bestH = lsExplicitFinalScore.home;
        bestA = lsExplicitFinalScore.away;
    } else if (summaryHasUnconfirmedHigherScore) {
        bestH = freshestLive.home;
        bestA = freshestLive.away;
    } else {
        for (const c of candidates) {
            if (c.home === null || c.away === null) continue;
            if (bestH === null || bestA === null) {
                bestH = c.home;
                bestA = c.away;
                continue;
            }
            const curTot = bestH + bestA;
            const candTot = c.home + c.away;
            if (candTot > curTot) {
                bestH = c.home;
                bestA = c.away;
            }
        }
    }

    // Apply reconciled score & status back onto summary.header.competitions[0]
    if (bestH !== null && bestA !== null && bestStatus.state !== 'pre') {
        homeComp.score = String(bestH);
        awayComp.score = String(bestA);
        if (bestStatus.completed) {
            homeComp.winner = bestH > bestA;
            awayComp.winner = bestA > bestH;
        } else {
            homeComp.winner = false;
            awayComp.winner = false;
        }
    }

    const detailLabel = bestStatus.completed
        ? (bestStatus.detail && /^(FT|AET|AP|Final|Postp|Canc|Abd)/i.test(bestStatus.detail) ? bestStatus.detail : 'FT')
        : (bestStatus.isLive
            ? (bestStatus.clock || bestStatus.detail || 'Live')
            : (bestStatus.detail || comp.status?.type?.shortDetail || 'Scheduled'));

    comp.status = {
        ...(comp.status || {}),
        state: bestStatus.state === 'unknown' ? (comp.status?.state || 'pre') : bestStatus.state,
        displayClock: detailLabel,
        clock: detailLabel,
        detail: detailLabel,
        completed: bestStatus.completed,
        isLive: bestStatus.isLive,
        type: {
            ...(comp.status?.type || {}),
            state: bestStatus.state === 'unknown' ? (comp.status?.type?.state || 'pre') : bestStatus.state,
            completed: bestStatus.completed,
            shortDetail: detailLabel,
            detail: detailLabel,
            description: bestStatus.completed ? 'Full Time' : (bestStatus.isLive ? 'In Progress' : 'Scheduled')
        }
    };

    // Determine whether dailyBoardCache should be healed with the reconciled score/status
    // Never let a mismatched-date summary (> 3 days apart) overwrite a live/scheduled board entry!
    let boardNeedsHeal = false;
    const compDateMs = comp.date ? Date.parse(comp.date) : NaN;
    const boardDateMs = boardMatch?.date ? Date.parse(boardMatch.date) : NaN;
    const summaryDateMatchesBoard = !Number.isFinite(compDateMs) || !Number.isFinite(boardDateMs)
        || Math.abs(compDateMs - boardDateMs) <= 3 * 24 * 3600 * 1000;
    if (boardMatch && summaryDateMatchesBoard && bestH !== null && bestA !== null) {
        const bH = parseNumericScore(boardMatch.home?.score) ?? 0;
        const bA = parseNumericScore(boardMatch.away?.score) ?? 0;
        const bFinished = isMatchFinished(boardMatch);
        if ((bestH + bestA) > (bH + bA) || (!bFinished && bestStatus.completed)) {
            boardNeedsHeal = true;
        }
    }

    return {
        summary,
        boardNeedsHeal,
        reconciled: {
            homeScore: bestH,
            awayScore: bestA,
            status: bestStatus
        }
    };
}

function clearBoardCache() {
    boardsByDate.clear();
}

module.exports = {
    WAT_OFFSET_MS,
    DEFAULT_WAT_SYNC_SLOTS,
    getWatDateKey,
    setReadyBoard,
    getReadyBoard,
    patchLiveMatchesInBoard,
    findMatchInBoards,
    patchMatchInBoards,
    patchMatchesInBoards,
    reconcileSummaryWithBoardAndEvents,
    extractScoreFromKeyEvents,
    parseClockMinutes,
    hasActiveMatchWindow,
    getNextWatSyncDelayMs,
    clearBoardCache
};
