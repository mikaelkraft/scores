const STAT_ABBREVIATIONS = {
    possessionPct: 'PP',
    totalShots: 'SHOT',
    shotsOnTarget: 'SOG',
    wonCorners: 'CW',
    foulsCommitted: 'FC',
    goalAssists: 'A',
    totalGoals: 'G',
    shotAssists: 'SHAST',
    appearances: 'APP'
};

const COUNTRY_BY_SLUG_PREFIX = {
    alb: 'Albania',
    arg: 'Argentina',
    aus: 'Australia',
    aut: 'Austria',
    bel: 'Belgium',
    bhr: 'Bahrain',
    bol: 'Bolivia',
    bra: 'Brazil',
    chi: 'Chile',
    chn: 'China',
    col: 'Colombia',
    crc: 'Costa Rica',
    cyp: 'Cyprus',
    den: 'Denmark',
    ecu: 'Ecuador',
    eng: 'England',
    esp: 'Spain',
    fra: 'France',
    geo: 'Georgia',
    ger: 'Germany',
    gha: 'Ghana',
    gre: 'Greece',
    hun: 'Hungary',
    idn: 'Indonesia',
    ind: 'India',
    irl: 'Ireland',
    irq: 'Iraq',
    isr: 'Israel',
    ita: 'Italy',
    jor: 'Jordan',
    jpn: 'Japan',
    kaz: 'Kazakhstan',
    khm: 'Cambodia',
    ksa: 'Saudi Arabia',
    kwt: 'Kuwait',
    lbn: 'Lebanon',
    bgd: 'Bangladesh',
    twn: 'Taiwan',
    pol: 'Poland',
    cze: 'Czech Republic',
    bul: 'Bulgaria',
    rou: 'Romania',
    cro: 'Croatia',
    lva: 'Latvia',
    ltu: 'Lithuania',
    est: 'Estonia',
    lux: 'Luxembourg',
    fro: 'Faroe Islands',
    and: 'Andorra',
    smr: 'San Marino',
    gib: 'Gibraltar',
    mmr: 'Myanmar',
    npl: 'Nepal',
    mdv: 'Maldives',
    pan: 'Panama',
    nic: 'Nicaragua',
    tto: 'Trinidad and Tobago',
    moz: 'Mozambique',
    nam: 'Namibia',
    rwa: 'Rwanda',
    tza: 'Tanzania',
    uga: 'Uganda',
    eth: 'Ethiopia',
    mda: 'Moldova',
    mex: 'Mexico',
    mkd: 'North Macedonia',
    mlt: 'Malta',
    mys: 'Malaysia',
    ned: 'Netherlands',
    nga: 'Nigeria',
    nor: 'Norway',
    omn: 'Oman',
    par: 'Paraguay',
    per: 'Peru',
    por: 'Portugal',
    qat: 'Qatar',
    rsa: 'South Africa',
    sco: 'Scotland',
    sui: 'Switzerland',
    svk: 'Slovakia',
    svn: 'Slovenia',
    swe: 'Sweden',
    tha: 'Thailand',
    tur: 'Turkey',
    uae: 'United Arab Emirates',
    uru: 'Uruguay',
    usa: 'United States',
    uzb: 'Uzbekistan',
    ven: 'Venezuela'
};

const INTERNATIONAL_PREFIXES = new Set([
    'afc', 'caf', 'concacaf', 'conmebol', 'fifa', 'ofc', 'uefa'
]);

const COUNTRY_OVERRIDE_BY_LEAGUE = {
    'uefa.champions': 'Other'
};

function cleanCompetitionName(name, slug = '', country = '') {
    if (!name) return '';
    let cleaned = String(name).trim();
    // Collapse duplicate adjacent words: e.g. "Friendlies Friendlies" -> "Friendlies"
    cleaned = cleaned.replace(/\b([A-Za-z]+)(?:\s+\1\b)+/gi, '$1');
    cleaned = cleaned.replace(/^england\s+(baller\s+league(?:\s+uk)?)$/i, '$1');

    const sLower = String(slug || '').toLowerCase();
    const cLower = String(country || '').toLowerCase();
    if (sLower.startsWith('cyp.') || cLower.includes('cyprus')) {
        if (/^(?:cyprus\s+)?(?:1st|first|1\.)\s*division$/i.test(cleaned) || /^cypriot\s+first\s+division$/i.test(cleaned)) {
            cleaned = 'Cyprus 1st Division';
        } else if (/^(?:cyprus\s+)?(?:2nd|second|2\.)\s*division$/i.test(cleaned)) {
            cleaned = 'Cyprus 2nd Division';
        } else if (/^cup$/i.test(cleaned)) {
            cleaned = 'Cyprus Cup';
        }
    }

    const hasWomenWord = /\bwomen(?:'s|s)?\b/i.test(cleaned);
    const isWomenSlug = /(?:^|\.)w(?:\.|$)|wchampions/i.test(sLower);
    const isWomenKeyword = /\b(?:femenil|femminile|femenina|femenino|feminino|feminina|frauen|fraun|féminine|feminine|vrouwen|damallsvenskan|toppserien|kvinner|naisten|kansallinen|kobiet|kad[ıi]n|nadeshiko|liga\s*f|premi[eè]re\s+ligue|d1\s+arkema|nwsl|wsl)\b|frauen[-\s]?bundesliga/i.test(cleaned);
    if (!hasWomenWord && (isWomenSlug || isWomenKeyword)) {
        if (/\s*\(W\)\s*$/i.test(cleaned)) {
            cleaned = cleaned.replace(/\s*\(W\)\s*$/i, ' (Women)');
        } else if (cleaned.includes(':')) {
            const colonIdx = cleaned.indexOf(':');
            const base = cleaned.slice(0, colonIdx).trim();
            const rest = cleaned.slice(colonIdx);
            cleaned = `${base} (Women)${rest}`;
        } else {
            cleaned = `${cleaned} (Women)`;
        }
    }
    return cleaned;
}

function cleanLeagueName(name, slug = '', country = '') {
    if (!name) return '';
    let cleaned = String(name)
        .replace(/^international\s*[-–:/]\s*/i, '')
        .replace(/^international\s+clubs\s*[-–:/]\s*/i, '')
        .replace(/^international\s+/i, '')
        .trim();
    return cleanCompetitionName(cleaned, slug, country);
}

function inferLeagueCountry(league) {
    const slug = String(league.slug || '').toLowerCase();
    if (COUNTRY_OVERRIDE_BY_LEAGUE[slug]) return COUNTRY_OVERRIDE_BY_LEAGUE[slug];
    const prefix = slug.split('.')[0];
    if (prefix && COUNTRY_BY_SLUG_PREFIX[prefix]) return COUNTRY_BY_SLUG_PREFIX[prefix];
    if (league.country && league.country !== 'International' && league.country !== 'Other') return league.country;
    if (INTERNATIONAL_PREFIXES.has(prefix)) return 'International';
    return COUNTRY_BY_SLUG_PREFIX[prefix] || league.country || 'Other';
}

function toIso(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toPlainMap(value) {
    if (!value) return {};
    if (value instanceof Map) return Object.fromEntries(value);
    return { ...value };
}

function statsToArray(stats) {
    return Object.entries(toPlainMap(stats)).map(([name, value]) => ({
        name,
        abbreviation: STAT_ABBREVIATIONS[name] || name,
        displayValue: value == null ? null : String(value)
    }));
}

function formatCurrentSeason(season, league) {
    if (!season) return null;
    const now = new Date();
    const currentYear = now.getFullYear();
    let year = Number(season.year) || currentYear;
    let displayName = season.display_name || '';

    if (year < currentYear || /202[0-5][-–/]2[0-6]|202[0-5]/i.test(displayName)) {
        year = currentYear;
        const nextYearShort = String(currentYear + 1).slice(-2);
        const seasonSpan = `${currentYear}-${nextYearShort}`;
        if (displayName) {
            displayName = displayName
                .replace(/202[0-5][-–/]2[0-6]/g, seasonSpan)
                .replace(/202[0-5]/g, String(currentYear));
        } else {
            displayName = `${league?.name || 'League'} ${seasonSpan}`;
        }
    }
    return {
        ...season,
        year,
        display_name: displayName,
        current: true
    };
}

function inferCompetitionGender({ slug = '', name = '', homeName = '', awayName = '', note = '' } = {}) {
    const s = String(slug || '').trim().toLowerCase();
    if (/(?:^|\.)w(?:\.|$)|wchampions|^uefa\.wcl$|^usa\.nwsl$/i.test(s)) return 'women';
    const leagueBlob = `${name || ''} ${note || ''}`;
    if (/\b(women(?:'s|s)?|woman|ladies|femenin[oa]?|femenil|frauen|fraun|damen|vrouwen|femminile|feminine|féminine|damallsvenskan|toppserien|kvinner|naisten|kansallinen|kobiet|nadeshiko|liga\s*f|premi[eè]re\s+ligue|d1\s+arkema|nwsl|wsl)\b|frauen[-\s]?bundesliga/i.test(leagueBlob)) {
        return 'women';
    }
    const teamBlob = `${homeName || ''} ${awayName || ''}`;
    if (/\b(women|woman|ladies|femenin[oa]?|femenil|frauen|damen|vrouwen|wfc)\b|\(w\)|\s+w$/i.test(teamBlob)) {
        return 'women';
    }
    return 'men';
}

function serializeLeague(league) {
    let logo = league.logo;
    if (league.slug !== 'eng.1' && logo && String(logo).includes('/23.png')) {
        logo = null;
    }
    const country = inferLeagueCountry(league);
    const name = cleanLeagueName(league.name, league.slug, country);
    return {
        id: league.source?.source_id || league.slug,
        uid: league.source?.source_id ? `s:600~l:${league.source.source_id}` : undefined,
        name,
        abbreviation: league.abbreviation,
        slug: league.slug,
        country,
        kind: league.kind || 'club',
        gender: inferCompetitionGender({ slug: league.slug, name }),
        logo,
        season: formatCurrentSeason(league.season, league),
        calendar: league.calendar || [],
        active: league.active,
        lastSyncedAt: toIso(league.last_synced_at),
        coverage: league.coverage || {
            matches: 0,
            clubs: 0,
            dedicatedClubs: 0,
            standingsGroups: 0,
            hasData: false
        }
    };
}

function sanitizeLogoUrl(url) {
    if (!url) return '';
    return String(url).replace('https://static.livescore.com/', 'https://storage.livescore.com/images/team/medium/');
}

function serializeClub(club) {
    if (!club) return null;
    const cleanLogo = sanitizeLogoUrl(club.logo);
    return {
        id: club.source_id || club.source?.club_id,
        uid: club.uid || club.source?.uid || '',
        slug: club.slug || '',
        name: club.name || club.display_name,
        displayName: club.display_name || club.name,
        shortDisplayName: club.short_display_name || club.display_name,
        abbreviation: club.abbreviation || '',
        location: club.city || club.country || club.name,
        country: club.country || '',
        city: club.city || '',
        logo: cleanLogo,
        logos: (club.logos || []).map(l => ({ ...l, href: sanitizeLogoUrl(l.href) })),
        color: club.color || '',
        alternateColor: club.alternate_color || '',
        foundedYear: club.founded_year,
        venue: club.venue || null,
        isActive: club.active !== false,
        catalogSource: club.catalog_source || 'club-catalog'
    };
}

function isConcreteClock(str) {
    if (!str || typeof str !== 'string') return false;
    const clean = str.trim();
    if (!clean) return false;
    if (/^(live|in\s*progress|status_in_progress|scheduled|upcoming|pre|in|post)$/i.test(clean)) {
        return false;
    }
    if (/\d/.test(clean)) return true;
    if (/^(ht|half\s*time|halftime|et|aet|pen\.?|penalties|break)$/i.test(clean)) return true;
    return false;
}

function formatClockString(val) {
    if (val === undefined || val === null) return '';
    // Numeric clock >= 120 from ESPN/serializeStatus is elapsed seconds (e.g. 120 -> 2', 180 -> 3', 2700 -> 45')
    if (typeof val === 'number') {
        if (!Number.isFinite(val) || val <= 0) return '';
        if (val >= 120) return `${Math.floor(val / 60)}'`;
        return `${Math.floor(val)}'`;
    }
    const s = String(val).trim();
    if (!s) return '';
    // Raw seconds string (e.g. "120" -> 2', "2700" -> 45', "5400" -> 90')
    if (/^\d{3,}$/.test(s)) {
        const num = Number(s);
        if (!isNaN(num) && num >= 120) {
            return `${Math.floor(num / 60)}'`;
        }
    }
    // Number without apostrophe (e.g. "64" -> "64'")
    if (/^\d{1,3}$/.test(s)) {
        const num = Number(s);
        if (!isNaN(num) && num > 0 && num < 120) {
            return `${num}'`;
        }
    }
    return s;
}

function formatMatchClock(status = {}, type = {}) {
    const candidates = [
        status?.displayClock,
        typeof status?.clock === 'string' ? status.clock : null,
        status?.short_detail,
        status?.shortDetail,
        type?.shortDetail,
        status?.detail,
        type?.detail,
        status?.clock,
        type?.clock
    ];

    for (const cand of candidates) {
        const formatted = formatClockString(cand);
        if (isConcreteClock(formatted)) {
            return formatted;
        }
    }

    const clockSec = Number(status?.clock_seconds);
    if (!isNaN(clockSec) && clockSec > 0) {
        return `${Math.floor(clockSec / 60)}'`;
    }

    return 'Live';
}

function serializeStatus(status = {}) {
    const isCompleted = Boolean(status.completed) || status.state === 'post';
    const isLive = !isCompleted && (status.state === 'in' || Boolean(status.isLive));
    const concreteClock = isLive ? formatMatchClock(status, status.type) : '';
    const displayClock = isLive
        ? (isConcreteClock(concreteClock) ? concreteClock : (status.clock || 'Live'))
        : (isCompleted ? (status.detail || status.clock || 'FT') : '');
    const shortDetail = isLive
        ? (isConcreteClock(displayClock) ? displayClock : (status.short_detail || status.detail || 'Live'))
        : (isCompleted ? (status.short_detail || status.detail || 'FT') : (status.short_detail || status.detail || 'Scheduled'));

    return {
        clock: isLive ? (status.clock_seconds ?? (status.clock && !isNaN(parseInt(status.clock, 10)) ? parseInt(status.clock, 10) * 60 : 0)) : 0,
        displayClock,
        period: status.period ?? 0,
        type: {
            name: status.name || (isLive ? 'STATUS_IN_PROGRESS' : (isCompleted ? 'STATUS_FINAL' : 'STATUS_SCHEDULED')),
            state: status.state || (isLive ? 'in' : (isCompleted ? 'post' : 'pre')),
            completed: isCompleted,
            description: status.description || (isLive ? 'In Progress' : (isCompleted ? 'Full Time' : 'Scheduled')),
            detail: isLive ? (isConcreteClock(status.detail) ? status.detail : (displayClock || 'Live')) : (status.detail || (isCompleted ? 'FT' : 'Scheduled')),
            shortDetail
        }
    };
}

function serializeVenue(venue) {
    if (!venue) return null;
    return {
        id: venue.source_id || '',
        fullName: venue.name || '',
        address: {
            city: venue.city || '',
            country: venue.country || ''
        }
    };
}

function serializeCompetitor(club, homeAway) {
    return {
        id: club.source_id,
        uid: club.uid || '',
        type: 'team',
        homeAway,
        score: club.score == null ? null : String(club.score),
        aggregateScore: club.aggregate_score == null ? undefined : String(club.aggregate_score),
        shootoutScore: club.shootout_score == null ? undefined : String(club.shootout_score),
        winner: Boolean(club.winner),
        advance: club.advance,
        form: club.form || '',
        team: serializeClub(club),
        statistics: statsToArray(club.stats)
    };
}

function serializeCompetition(match) {
    const status = serializeStatus(match.status);
    return {
        id: match.source.competition_id,
        uid: match.source.uid || '',
        date: toIso(match.date),
        startDate: toIso(match.date),
        status,
        attendance: match.attendance ?? 0,
        venue: serializeVenue(match.venue),
        competitors: [
            serializeCompetitor(match.home, 'home'),
            serializeCompetitor(match.away, 'away')
        ],
        details: match.key_events || [],
        broadcasts: match.broadcasts || [],
        odds: match.odds || [],
        notes: match.note ? [{ text: match.note }] : [],
        format: match.format || null,
        playByPlayAvailable: Boolean(match.play_by_play_available),
        wasSuspended: Boolean(match.status?.suspended)
    };
}

function serializeScoreboardEvent(match) {
    return {
        id: match.source.event_id,
        uid: match.source.uid || '',
        date: toIso(match.date),
        name: match.name,
        shortName: match.short_name || match.name,
        season: match.season || null,
        competitions: [serializeCompetition(match)],
        status: serializeStatus(match.status),
        venue: match.venue ? { displayName: match.venue.name || '' } : null
    };
}

function serializeSummary(match, league, availability = {}) {
    const competition = serializeCompetition(match);
    const home = serializeCompetitor(match.home, 'home');
    const away = serializeCompetitor(match.away, 'away');
    const keyEvents = match.key_events || [];
    const hasKeyEventGoal = keyEvents.some(event => event?.scoringPlay
        || event?.scoring_play
        || event?.flags?.scoring_play);
    const hasStats = stats => stats instanceof Map
        ? stats.size > 0
        : Boolean(stats && Object.keys(stats).length);
    const timelineAvailable = Boolean(availability.timelineAvailable);
    const goalsAvailable = availability.goalsAvailable === undefined
        ? hasKeyEventGoal
        : Boolean(availability.goalsAvailable || hasKeyEventGoal);
    const statisticsAvailable = hasStats(match.home?.stats) || hasStats(match.away?.stats);

    return {
        header: {
            id: match.source.event_id,
            uid: match.source.uid || '',
            season: match.season || null,
            league: serializeLeague(league),
            competitions: [competition]
        },
        boxscore: {
            teams: [
                {
                    team: home.team,
                    statistics: home.statistics,
                    homeAway: 'home',
                    displayOrder: 1
                },
                {
                    team: away.team,
                    statistics: away.statistics,
                    homeAway: 'away',
                    displayOrder: 2
                }
            ]
        },
        keyEvents,
        rosters: match.lineups || [],
        gameInfo: {
            venue: serializeVenue(match.venue),
            officials: match.officials || []
        },
        commentary: match.commentary || [],
        broadcasts: match.broadcasts || [],
        odds: match.odds || [],
        leaders: match.leaders || [],
        news: match.news || [],
        videos: match.videos || [],
        format: match.format || null,
        meta: {
            dataSource: 'database',
            provider: match.source.provider,
            lastSyncedAt: toIso(match.last_synced_at),
            dataAvailability: {
                timeline: { available: timelineAvailable, storedIn: 'soccer_match_events' },
                matchGoals: {
                    available: goalsAvailable,
                    storedIn: ['soccer_match_events', 'soccer_matches.key_events']
                },
                statisticsAndSummary: { available: statisticsAvailable, storedIn: 'soccer_matches' },
                leagueTopScorers: {
                    available: false,
                    reason: 'Not structurally stored; raw snapshots are not exposed by the customer API.'
                }
            }
        }
    };
}

function serializePlay(event) {
    const source = event.source || {};
    const type = event.event_type || event.type || event.raw?.type || {};
    const clock = event.clock || event.raw?.clock || {};
    const flags = event.flags || {};
    const rootFlag = (snakeCase, camelCase) => {
        if (flags[snakeCase] !== undefined) return Boolean(flags[snakeCase]);
        if (event[snakeCase] !== undefined) return Boolean(event[snakeCase]);
        if (event[camelCase] !== undefined) return Boolean(event[camelCase]);
        return Boolean(event.raw?.[camelCase]);
    };

    return {
        id: source.event_key || source.event_id || event.source_event_id
            || event.event_id || String(event._id || ''),
        type: {
            id: type.id || '',
            text: type.text || type.name || type.type || '',
            type: type.name || type.type || ''
        },
        text: event.text || event.alternative_text || type.text || '',
        alternativeText: event.alternative_text || event.alternativeText || '',
        awayScore: event.away_score ?? event.awayScore ?? null,
        homeScore: event.home_score ?? event.homeScore ?? null,
        period: { number: event.period ?? 0 },
        clock: {
            value: clock.value ?? 0,
            displayValue: clock.display_value || clock.displayValue || ''
        },
        addedClock: {
            value: clock.added_value ?? clock.addedValue ?? 0,
            displayValue: clock.added_display_value || clock.addedDisplayValue || ''
        },
        valid: event.valid !== false,
        scoringPlay: rootFlag('scoring_play', 'scoringPlay'),
        scoreValue: event.score_value ?? event.scoreValue ?? 0,
        substitution: rootFlag('substitution', 'substitution'),
        wallclock: toIso(event.wallclock || event.raw?.wallclock),
        redCard: rootFlag('red_card', 'redCard'),
        yellowCard: rootFlag('yellow_card', 'yellowCard'),
        penaltyKick: rootFlag('penalty_kick', 'penaltyKick'),
        ownGoal: rootFlag('own_goal', 'ownGoal'),
        shootout: rootFlag('shootout', 'shootout'),
        modified: toIso(source.modified_at || event.modified_at),
        // Kept as `team` in the public response for provider compatibility; the
        // normalized database field is named `club`.
        team: event.club || event.team || event.raw?.team || null,
        athleteSourceIds: event.athlete_source_ids || event.athleteSourceIds || [],
        athletesInvolved: event.athletes_involved || event.athletesInvolved || [],
        participants: event.participants || event.raw?.participants || []
    };
}

function serializeStandingGroup(group) {
    const rawEntries = group.entries || [];
    const sortedEntries = rawEntries.slice().sort((a, b) => {
        const getRank = (e) => {
            if (typeof e.rank === 'number' && e.rank > 0) return e.rank;
            if (e.stats instanceof Map && e.stats.has('rank')) return Number(e.stats.get('rank'));
            if (e.stats && typeof e.stats.rank === 'number') return e.stats.rank;
            if (Array.isArray(e.stats)) {
                const s = e.stats.find(st => st.name === 'rank');
                if (s && !isNaN(Number(s.value ?? s.displayValue))) return Number(s.value ?? s.displayValue);
            }
            return 999;
        };
        const getPoints = (e) => {
            if (e.stats instanceof Map && e.stats.has('points')) return Number(e.stats.get('points'));
            if (e.stats && typeof e.stats.points === 'number') return e.stats.points;
            if (Array.isArray(e.stats)) {
                const s = e.stats.find(st => st.name === 'points');
                if (s && !isNaN(Number(s.value ?? s.displayValue))) return Number(s.value ?? s.displayValue);
            }
            return 0;
        };
        const rA = getRank(a);
        const rB = getRank(b);
        if (rA !== rB) return rA - rB;
        return getPoints(b) - getPoints(a);
    });

    const currentYear = new Date().getFullYear();
    let seasonYear = Number(group.season_year) || currentYear;
    if (seasonYear < currentYear) {
        seasonYear = currentYear;
    }

    return {
        id: group.group_id,
        name: group.group_name,
        abbreviation: group.group_name,
        standings: {
            season: seasonYear,
            entries: sortedEntries.map((entry, idx) => ({
                team: serializeClub(entry.club),
                stats: statsToArray(entry.stats),
                note: entry.note || null,
                rank: entry.rank ?? (idx + 1)
            }))
        },
        lastSyncedAt: toIso(group.last_synced_at)
    };
}

function synthesizeMatchTelemetry(match, summary = {}) {
    const homeComp = summary.header?.competitions?.[0]?.competitors?.find(c => c.homeAway === 'home')
        || { team: summary.boxscore?.teams?.[0]?.team || match?.home };
    const awayComp = summary.header?.competitions?.[0]?.competitors?.find(c => c.homeAway === 'away')
        || { team: summary.boxscore?.teams?.[1]?.team || match?.away };

    // Authentic telemetry only: NEVER synthesize dummy or artificial stats (e.g. 64%-64% possession, 5-5 shots)
    return {
        isDerivedTelemetry: false,
        teams: [
            { id: 'home', homeAway: 'home', team: homeComp.team, statistics: [] },
            { id: 'away', homeAway: 'away', team: awayComp.team, statistics: [] }
        ]
    };
}

module.exports = {
    inferLeagueCountry,
    serializeLeague,
    serializeClub,
    serializePlay,
    serializeScoreboardEvent,
    serializeStandingGroup,
    serializeSummary,
    synthesizeMatchTelemetry,
    statsToArray,
    sanitizeLogoUrl,
    isConcreteClock,
    formatClockString,
    formatMatchClock,
    serializeStatus,
    cleanCompetitionName
};
