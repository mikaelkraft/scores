/**
 * Club Intelligence Service
 * Aggregates:
 *   1. Transfermarkt telemetry (squad health, players, ages, nationalities, market values, coach)
 *   2. Rich online team news (Google News RSS, BBC Sport Football RSS, ESPN Soccer RSS, Sky Sports RSS)
 *   3. Derived intelligence signals:
 *        - squadHealth (0-100, status, absences/returns)
 *        - boardMood (0-100, label, summary)
 *        - teamMotivation (0-100, label, factors)
 *
 * Uses proxyManager (static SCRAPER_PROXIES + IPcraze REST relay/lease) automatically whenever
 * any upstream source blocks direct requests (403/429/5xx/Cloudflare/timeout).
 */
const proxyManager = require('./proxyManager');

const TRANSFERMARKT_API_BASE = (process.env.TRANSFERMARKT_API_BASE || 'https://transfermarkt-api.fly.dev').replace(/\/+$/, '');
const TM_TTL_MS = 6 * 60 * 60 * 1000;          // 6h for squad & market values
const NEWS_TTL_MS = 30 * 60 * 1000;            // 30m for club news
const NEGATIVE_TTL_MS = 10 * 60 * 1000;        // 10m for unavailable lookups
const GLOBAL_FEED_TTL_MS = 15 * 60 * 1000;     // 15m for shared RSS feeds

const _tmCache = new Map();
const _tmInFlight = new Map();
const _newsCache = new Map();
const _newsInFlight = new Map();
const _globalFeedCache = new Map();

const GLOBAL_NEWS_FEEDS = [
    { source: 'BBC Sport', url: 'https://feeds.bbci.co.uk/sport/football/rss.xml' },
    { source: 'ESPN Soccer', url: 'https://www.espn.com/espn/rss/soccer/news' },
    { source: 'Sky Sports', url: 'https://www.skysports.com/rss/12040' }
];

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9'
};

const STOP_WORDS = new Set([
    'fc', 'cf', 'sc', 'ac', 'afc', 'sk', 'fk', 'bk', 'cd', 'ud', 'sd', 'rc', 'as', 'ss', 'us',
    'club', 'de', 'la', 'el', 'the', 'united', 'city', 'sporting', 'athletic', 'atletico',
    'real', 'calcio', 'football', 'soccer', 'women', 'ladies', 'u19', 'u20', 'u21', 'u23', 'ii'
]);

function normalizeClubKey(name) {
    return String(name || '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function clubKeywords(name) {
    const norm = normalizeClubKey(name);
    const parts = norm.split(/\s+/).filter(Boolean);
    const meaningful = parts.filter(p => p.length >= 3 && !STOP_WORDS.has(p));
    return meaningful.length ? meaningful : parts.filter(p => p.length >= 2);
}

function decodeXmlEntities(str) {
    return String(str || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseRssItems(xml, defaultSource = 'News') {
    if (!xml || typeof xml !== 'string') return [];
    const items = [];
    const itemRe = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = itemRe.exec(xml)) !== null) {
        const block = m[2];
        const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block);
        const linkMatch = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block) || /<link\b[^>]*href=["']([^"']+)["']/i.exec(block);
        const descMatch = /<(?:description|summary)\b[^>]*>([\s\S]*?)<\/(?:description|summary)>/i.exec(block);
        const dateMatch = /<(?:pubDate|published|updated)\b[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated)>/i.exec(block);
        const sourceMatch = /<source\b[^>]*>([\s\S]*?)<\/source>/i.exec(block);

        const title = titleMatch ? decodeXmlEntities(titleMatch[1]) : '';
        if (!title || title.length < 8) continue;
        const url = linkMatch ? decodeXmlEntities(linkMatch[1]) : '';
        const summary = descMatch ? decodeXmlEntities(descMatch[1]).slice(0, 260) : '';
        const rawDate = dateMatch ? decodeXmlEntities(dateMatch[1]) : '';
        const parsedTs = rawDate ? Date.parse(rawDate) : NaN;
        const publishedAt = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : null;
        const source = sourceMatch ? decodeXmlEntities(sourceMatch[1]) : defaultSource;

        items.push({ title, url, summary, publishedAt, source });
        if (items.length >= 60) break;
    }
    return items;
}

function parseMarketValueEur(val) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    const s = String(val || '').trim().toLowerCase().replace(/,/g, '');
    if (!s || s === '-' || s === 'n/a') return null;
    const m = /([0-9]+(?:\.[0-9]+)?)\s*(bn|b|m|mil|mio|k|th)?/.exec(s);
    if (!m) return null;
    const num = Number(m[1]);
    if (!Number.isFinite(num)) return null;
    const unit = m[2] || '';
    if (unit === 'bn' || unit === 'b') return Math.round(num * 1e9);
    if (unit === 'm' || unit === 'mil' || unit === 'mio') return Math.round(num * 1e6);
    if (unit === 'k' || unit === 'th') return Math.round(num * 1e3);
    return Math.round(num);
}

function formatEur(val) {
    if (!Number.isFinite(val) || val <= 0) return null;
    if (val >= 1e9) return `€${(val / 1e9).toFixed(2)}bn`;
    if (val >= 1e6) return `€${(val / 1e6).toFixed(val >= 1e8 ? 0 : 1)}m`;
    if (val >= 1e3) return `€${Math.round(val / 1e3)}k`;
    return `€${Math.round(val)}`;
}

function classifyArticle(article) {
    const text = `${article.title || ''} ${article.summary || ''}`.toLowerCase();
    const topics = [];
    let sentiment = 'neutral';

    if (/\b(injur|sidelined|ruled out|hamstring|knee|acl|ankle|groin|thigh|calf|concussion|surgery|scan|doubtful|miss(?:es|ing)?|knock|fitness concern|unavailable|out for|weeks out|months out)\b/.test(text)) {
        topics.push('injury');
    }
    if (/\b(suspend|red card|banned|suspension|yellow card accumulation|dismissed)\b/.test(text)) {
        topics.push('suspension');
    }
    if (/\b(returns? to training|back in training|fit again|recovered|available for|injury boost|cleared to play|set to return)\b/.test(text)) {
        topics.push('return');
    }
    if (/\b(sacked|fired|under pressure|hot seat|crisis|brink|crisis talks|lose(?:s)? the dressing room|facing the axe|resign|part ways|interim)\b/.test(text)) {
        topics.push('board_pressure');
    }
    if (/\b(back(?:s|ed|ing)? the manager|contract extension|new contract|long-term deal|full confidence|boardroom support|new signing|transfer boost|investment|takeover completed|record fee)\b/.test(text)) {
        topics.push('board_support');
    }
    if (/\b(transfer|signing|bid|loan deal|release clause|target|negotiating|rumou?r)\b/.test(text)) {
        topics.push('transfer');
    }
    if (/\b(derby|must-win|title race|title decider|relegation|survival|promotion|cup final|semi-final|revenge|bounce back|unbeaten|winning streak|dominant|statement win|top of the table)\b/.test(text)) {
        topics.push('motivation');
    }
    if (/\b(protest|boycott|unrest|chaos|financial trouble|points deduction|embargo|bust-up|rift|dressing room|feud)\b/.test(text)) {
        topics.push('unrest');
    }

    const posScore =
        (/\b(win|victory|boost|return|fit again|contract|unbeaten|dominant|record|delight|thrilled|backs|confidence|strong|surge|clinical|clean sheet)\b/.test(text) ? 1 : 0) +
        (topics.includes('return') ? 1 : 0) +
        (topics.includes('board_support') ? 1 : 0);
    const negScore =
        (/\b(loss|defeat|injur|ruled out|suspend|sacked|crisis|pressure|boycott|protest|unrest|slump|collapse|dismal|blow|fears|doubt|setback|points deduction|rift)\b/.test(text) ? 1 : 0) +
        (topics.includes('injury') ? 1 : 0) +
        (topics.includes('board_pressure') ? 1 : 0) +
        (topics.includes('unrest') ? 1 : 0);

    if (posScore > negScore) sentiment = 'positive';
    else if (negScore > posScore) sentiment = 'negative';

    return { ...article, topics, sentiment };
}

function isRelevantToClub(article, clubName) {
    const normTitle = normalizeClubKey(`${article.title || ''} ${article.summary || ''}`);
    const normClub = normalizeClubKey(clubName);
    if (!normClub || normClub.length < 3) return false;
    if (normTitle.includes(normClub)) return true;
    const kw = clubKeywords(clubName);
    if (!kw.length) return false;
    const matched = kw.filter(k => normTitle.includes(k));
    if (kw.length === 1) return matched.length === 1;
    return matched.length >= Math.min(2, kw.length);
}

/**
 * Fetch Transfermarkt club profile, squad players & market values.
 * Tries community Transfermarkt API first, then Transfermarkt direct quickselect
 * via proxyManager (which automatically routes through IPcraze on 403/429/blocks).
 */
async function fetchTransfermarktClub(teamName, { timeoutMs = 4500 } = {}) {
    const key = normalizeClubKey(teamName);
    if (!key || key.length < 2) {
        return { available: false, source: 'unavailable', players: [], totalMarketValue: null, totalMarketValueEur: null };
    }

    const cached = _tmCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }
    if (_tmInFlight.has(key)) return _tmInFlight.get(key);

    const promise = (async () => {
        const result = {
            available: false,
            source: 'unavailable',
            clubId: null,
            clubName: teamName,
            totalMarketValue: null,
            totalMarketValueEur: null,
            squadSize: null,
            averageAge: null,
            foreignersCount: null,
            nationalTeamPlayers: null,
            stadiumName: null,
            coachName: null,
            players: [],
            injuriesCount: 0,
            fetchedAt: new Date().toISOString()
        };

        // Strategy 1: Transfermarkt community JSON API (transfermarkt-api.fly.dev or configured base)
        try {
            const searchUrl = `${TRANSFERMARKT_API_BASE}/clubs/search/${encodeURIComponent(teamName)}?page_number=1`;
            const searchData = await proxyManager.fetchJson(searchUrl, {
                headers: BROWSER_HEADERS,
                timeoutMs,
                useProxy: true
            });
            const hits = Array.isArray(searchData?.results) ? searchData.results : (Array.isArray(searchData) ? searchData : []);
            const normTarget = normalizeClubKey(teamName);
            const kw = clubKeywords(teamName);
            let best = hits.find(c => normalizeClubKey(c.name) === normTarget);
            if (!best && kw.length) {
                best = hits.find(c => {
                    const cn = normalizeClubKey(c.name);
                    return kw.every(k => cn.includes(k));
                });
            }
            if (!best) best = hits[0];

            if (best && best.id) {
                const clubId = String(best.id);
                result.clubId = clubId;
                result.clubName = best.name || teamName;
                result.available = true;
                result.source = 'transfermarkt-api';

                const [profileRes, playersRes] = await Promise.allSettled([
                    proxyManager.fetchJson(`${TRANSFERMARKT_API_BASE}/clubs/${encodeURIComponent(clubId)}/profile`, {
                        headers: BROWSER_HEADERS,
                        timeoutMs,
                        useProxy: true
                    }),
                    proxyManager.fetchJson(`${TRANSFERMARKT_API_BASE}/clubs/${encodeURIComponent(clubId)}/players`, {
                        headers: BROWSER_HEADERS,
                        timeoutMs,
                        useProxy: true
                    })
                ]);

                if (profileRes.status === 'fulfilled' && profileRes.value) {
                    const prof = profileRes.value;
                    const mvRaw = prof.currentMarketValue ?? prof.marketValue ?? best.marketValue;
                    const mvEur = parseMarketValueEur(mvRaw);
                    result.totalMarketValueEur = mvEur;
                    result.totalMarketValue = formatEur(mvEur) || (typeof mvRaw === 'string' ? mvRaw : null);
                    result.squadSize = Number(prof.squad?.size ?? prof.squadSize) || null;
                    result.averageAge = Number(prof.squad?.averageAge ?? prof.averageAge) || null;
                    result.foreignersCount = Number(prof.squad?.foreigners ?? prof.foreignersCount) || null;
                    result.nationalTeamPlayers = Number(prof.squad?.nationalTeamPlayers ?? prof.nationalTeamPlayers) || null;
                    result.stadiumName = prof.stadiumName || prof.stadium?.name || null;
                    result.coachName = prof.coach?.name || prof.manager?.name || null;
                }

                if (playersRes.status === 'fulfilled' && playersRes.value) {
                    const rawPlayers = Array.isArray(playersRes.value?.players)
                        ? playersRes.value.players
                        : (Array.isArray(playersRes.value) ? playersRes.value : []);
                    const mapped = rawPlayers.map(p => {
                        const mvEur = parseMarketValueEur(p.marketValue);
                        const injuryRaw = p.injury || p.injuryStatus || (p.injured ? 'Injured' : null);
                        return {
                            id: p.id ? String(p.id) : null,
                            name: String(p.name || '').trim(),
                            position: String(p.position || '').trim() || null,
                            age: Number(p.age) || null,
                            nationality: Array.isArray(p.nationality) ? p.nationality.join(', ') : (p.nationality || null),
                            marketValueEur: mvEur,
                            marketValue: formatEur(mvEur) || (typeof p.marketValue === 'string' ? p.marketValue : null),
                            injuryStatus: typeof injuryRaw === 'string' ? injuryRaw : (injuryRaw?.name || null)
                        };
                    }).filter(p => p.name);

                    mapped.sort((a, b) => (b.marketValueEur || 0) - (a.marketValueEur || 0));
                    result.players = mapped.slice(0, 25);
                    result.injuriesCount = mapped.filter(p => p.injuryStatus).length;
                    if (!result.squadSize && mapped.length) result.squadSize = mapped.length;
                    if (!result.totalMarketValueEur && mapped.length) {
                        const sum = mapped.reduce((acc, p) => acc + (p.marketValueEur || 0), 0);
                        if (sum > 0) {
                            result.totalMarketValueEur = sum;
                            result.totalMarketValue = formatEur(sum);
                        }
                    }
                    if (!result.averageAge && mapped.length) {
                        const aged = mapped.filter(p => Number.isFinite(p.age) && p.age > 14 && p.age < 50);
                        if (aged.length) {
                            result.averageAge = Number((aged.reduce((a, p) => a + p.age, 0) / aged.length).toFixed(1));
                        }
                    }
                }
            }
        } catch (_) {
            // Fall through to Strategy 2 (Transfermarkt direct via proxyManager)
        }

        // Strategy 2: Direct Transfermarkt quick-search + HTML parse (proxy-first anti-bot routing)
        if (!result.available) {
            try {
                const tmSearchUrl = `https://www.transfermarkt.com/schnellsuche/ergebnis/schnellsuche?query=${encodeURIComponent(teamName)}`;
                const html = await proxyManager.fetchText(tmSearchUrl, {
                    headers: {
                        ...BROWSER_HEADERS,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                    },
                    timeoutMs: Math.max(timeoutMs, 5500),
                    useProxy: true,
                    preferProxy: true
                });
                if (html && typeof html === 'string' && /verein\/(\d+)/i.test(html)) {
                    const linkRe = /<a[^>]*title="([^"]+)"[^>]*href="\/[^"]+\/startseite\/verein\/(\d+)"[^>]*>/i;
                    const match = linkRe.exec(html);
                    const idMatch = match ? match[2] : (/\/verein\/(\d+)/i.exec(html)?.[1] || null);
                    if (idMatch) {
                        result.available = true;
                        result.source = 'transfermarkt-proxy';
                        result.clubId = String(idMatch);
                        if (match && match[1]) result.clubName = decodeXmlEntities(match[1]);

                        // Parse market value right next to the matching club row if present
                        const mvMatch = /€\s*[0-9]+(?:[.,][0-9]+)?\s*(?:bn|m|k|Th\.?|Mio\.?)/i.exec(
                            html.slice(Math.max(0, (match?.index || 0)), Math.min(html.length, (match?.index || 0) + 1200))
                        );
                        if (mvMatch) {
                            const eur = parseMarketValueEur(mvMatch[0].replace('€', '').trim());
                            if (eur) {
                                result.totalMarketValueEur = eur;
                                result.totalMarketValue = formatEur(eur);
                            }
                        }
                    }
                }
            } catch (_) {
                // Leave unavailable honestly
            }
        }

        const ttl = result.available ? TM_TTL_MS : NEGATIVE_TTL_MS;
        _tmCache.set(key, { data: result, expiresAt: Date.now() + ttl });
        return result;
    })();

    _tmInFlight.set(key, promise);
    try {
        return await promise;
    } finally {
        _tmInFlight.delete(key);
    }
}

async function fetchGlobalFeedItems(feedDef, timeoutMs = 4200) {
    const cached = _globalFeedCache.get(feedDef.url);
    if (cached && cached.expiresAt > Date.now()) return cached.items;
    try {
        const xml = await proxyManager.fetchText(feedDef.url, {
            headers: BROWSER_HEADERS,
            timeoutMs,
            useProxy: true
        });
        const items = parseRssItems(xml, feedDef.source);
        _globalFeedCache.set(feedDef.url, { items, expiresAt: Date.now() + GLOBAL_FEED_TTL_MS });
        return items;
    } catch (_) {
        return cached ? cached.items : [];
    }
}

/**
 * Aggregate fresh club-specific news from Google News RSS + BBC Sport + ESPN Soccer + Sky Sports.
 * Automatically fails over to IPcraze proxy on any 403/429/timeout blockade.
 */
async function fetchClubTeamNews(teamName, { maxItems = 10, timeoutMs = 4200 } = {}) {
    const key = normalizeClubKey(teamName);
    if (!key || key.length < 2) return [];

    const cached = _newsCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data.slice(0, maxItems);
    }
    if (_newsInFlight.has(key)) {
        const items = await _newsInFlight.get(key);
        return items.slice(0, maxItems);
    }

    const promise = (async () => {
        const googleQuery = `"${teamName}" (football OR soccer OR injury OR manager OR transfer OR lineup)`;
        const googleUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(googleQuery)}&hl=en-GB&gl=GB&ceid=GB:en`;

        const [googleRes, ...globalResults] = await Promise.allSettled([
            proxyManager.fetchText(googleUrl, { headers: BROWSER_HEADERS, timeoutMs, useProxy: true }).then(xml => parseRssItems(xml, 'Google News')),
            ...GLOBAL_NEWS_FEEDS.map(f => fetchGlobalFeedItems(f, timeoutMs))
        ]);

        const rawItems = [];
        if (googleRes.status === 'fulfilled' && Array.isArray(googleRes.value)) {
            rawItems.push(...googleRes.value.slice(0, 20));
        }
        for (const gr of globalResults) {
            if (gr.status === 'fulfilled' && Array.isArray(gr.value)) {
                rawItems.push(...gr.value.filter(it => isRelevantToClub(it, teamName)));
            }
        }

        // Deduplicate by normalized title prefix
        const seen = new Set();
        const deduped = [];
        for (const item of rawItems) {
            const titleKey = normalizeClubKey(item.title).slice(0, 64);
            if (!titleKey || seen.has(titleKey)) continue;
            seen.add(titleKey);
            deduped.push(classifyArticle(item));
        }

        deduped.sort((a, b) => {
            const ta = a.publishedAt ? Date.parse(a.publishedAt) : 0;
            const tb = b.publishedAt ? Date.parse(b.publishedAt) : 0;
            return tb - ta;
        });

        const ttl = deduped.length > 0 ? NEWS_TTL_MS : NEGATIVE_TTL_MS;
        _newsCache.set(key, { data: deduped.slice(0, 20), expiresAt: Date.now() + ttl });
        return deduped.slice(0, 20);
    })();

    _newsInFlight.set(key, promise);
    try {
        const items = await promise;
        return items.slice(0, maxItems);
    } finally {
        _newsInFlight.delete(key);
    }
}

function clamp(num, min, max) {
    return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Derive squadHealth, boardMood, and teamMotivation from Transfermarkt telemetry,
 * online team news sentiment/topics, standings, and recent form analytics.
 */
function computeClubSignals({ teamName, tmData = null, newsItems = [], standing = null, analytics = null } = {}) {
    const basis = [];
    if (tmData && tmData.available) basis.push(tmData.source || 'transfermarkt');
    if (Array.isArray(newsItems) && newsItems.length > 0) basis.push('team_news');
    if (standing && standing.rank) basis.push('standings');
    if (analytics && Number(analytics.matchesAnalyzed) > 0) basis.push('recent_form');

    const injuryItems = newsItems.filter(n => n.topics?.includes('injury'));
    const suspensionItems = newsItems.filter(n => n.topics?.includes('suspension'));
    const returnItems = newsItems.filter(n => n.topics?.includes('return'));
    const tmInjuries = Number(tmData?.injuriesCount) || 0;

    // 1. Squad Health (0-100)
    let healthScore = 82;
    healthScore -= Math.min(28, tmInjuries * 6);
    healthScore -= Math.min(24, injuryItems.length * 6);
    healthScore -= Math.min(12, suspensionItems.length * 6);
    healthScore += Math.min(10, returnItems.length * 5);
    healthScore = clamp(healthScore, 25, 98);
    const healthStatus = healthScore >= 80 ? 'Fit & Strong' : (healthScore >= 65 ? 'Mostly Fit' : (healthScore >= 48 ? 'Injury Concerns' : 'Depleted Squad'));

    // 2. Board Mood (0-100)
    let boardScore = 62;
    const ppg = analytics?.pointsPerGame != null ? Number(analytics.pointsPerGame) : null;
    if (ppg != null && Number.isFinite(ppg)) {
        if (ppg >= 2.1) boardScore += 18;
        else if (ppg >= 1.6) boardScore += 10;
        else if (ppg >= 1.1) boardScore += 0;
        else if (ppg >= 0.7) boardScore -= 12;
        else boardScore -= 20;
    }
    const rank = Number(standing?.rank) || null;
    if (rank) {
        if (rank <= 4) boardScore += 10;
        else if (rank <= 8) boardScore += 4;
        else if (rank >= 17) boardScore -= 12;
        else if (rank >= 14) boardScore -= 6;
    }
    const pressureNews = newsItems.filter(n => n.topics?.includes('board_pressure') || n.topics?.includes('unrest')).length;
    const supportNews = newsItems.filter(n => n.topics?.includes('board_support')).length;
    boardScore -= Math.min(24, pressureNews * 8);
    boardScore += Math.min(16, supportNews * 6);
    boardScore = clamp(boardScore, 18, 96);
    const boardLabel = boardScore >= 76 ? 'Supportive' : (boardScore >= 58 ? 'Stable' : (boardScore >= 40 ? 'Cautious' : 'Under Pressure'));

    // 3. Team Motivation (0-100)
    let motScore = 64;
    const motFactors = [];
    if (rank) {
        if (rank <= 3) {
            motScore += 14;
            motFactors.push('Title/top-3 race stakes');
        } else if (rank <= 6) {
            motScore += 8;
            motFactors.push('Continental/playoff chase');
        } else if (rank >= 16) {
            motScore += 10;
            motFactors.push('Relegation survival fight');
        }
    }
    if (ppg != null && Number.isFinite(ppg)) {
        if (ppg >= 2.0) {
            motScore += 10;
            motFactors.push('Strong winning momentum');
        } else if (ppg <= 0.7) {
            motScore -= 8;
            motFactors.push('Poor recent run weighing on morale');
        }
    }
    const motNews = newsItems.filter(n => n.topics?.includes('motivation')).length;
    const posNews = newsItems.filter(n => n.sentiment === 'positive').length;
    const negNews = newsItems.filter(n => n.sentiment === 'negative').length;
    if (motNews > 0) {
        motScore += Math.min(12, motNews * 4);
        motFactors.push('High-stakes fixture coverage');
    }
    motScore += Math.min(8, posNews * 2) - Math.min(10, negNews * 3);
    motScore = clamp(motScore, 22, 97);
    const motLabel = motScore >= 78 ? 'Very High' : (motScore >= 64 ? 'High' : (motScore >= 48 ? 'Normal' : 'Low'));

    const confidence = basis.length >= 3 ? 'high' : (basis.length === 2 ? 'moderate' : 'limited');

    return {
        squadHealth: {
            score: healthScore,
            status: healthStatus,
            injuriesMentioned: tmInjuries + injuryItems.length,
            suspensionsMentioned: suspensionItems.length,
            returnsMentioned: returnItems.length,
            alerts: [...injuryItems, ...suspensionItems, ...returnItems].slice(0, 4).map(a => ({
                title: a.title,
                source: a.source,
                type: a.topics.find(t => t === 'injury' || t === 'suspension' || t === 'return') || 'fitness'
            }))
        },
        boardMood: {
            score: boardScore,
            label: boardLabel,
            pressureSignals: pressureNews,
            supportSignals: supportNews,
            summary: pressureNews > 0
                ? `${teamName} boardroom/managerial pressure signals detected in recent coverage.`
                : (supportNews > 0 ? `Positive backing & recruitment momentum noted around ${teamName}.` : `${teamName} boardroom outlook appears ${boardLabel.toLowerCase()}.`)
        },
        teamMotivation: {
            score: motScore,
            label: motLabel,
            factors: motFactors.length ? motFactors : ['Standard league fixture motivation']
        },
        confidence,
        basis
    };
}

/**
 * Full Club Intelligence payload (Transfermarkt telemetry + aggregated team news + derived signals).
 */
async function getClubIntelligence(teamName, { standing = null, analytics = null, maxNews = 8, includePlayers = true, timeoutMs = 4500 } = {}) {
    const cleanName = String(teamName || '').trim();
    if (!cleanName) return null;

    const [tmRes, newsRes] = await Promise.allSettled([
        fetchTransfermarktClub(cleanName, { timeoutMs }),
        fetchClubTeamNews(cleanName, { maxItems: maxNews, timeoutMs })
    ]);

    const tmData = tmRes.status === 'fulfilled' ? tmRes.value : { available: false, source: 'unavailable', players: [] };
    const newsItems = newsRes.status === 'fulfilled' ? newsRes.value : [];
    const signals = computeClubSignals({ teamName: cleanName, tmData, newsItems, standing, analytics });

    return {
        teamName: cleanName,
        marketValue: {
            available: Boolean(tmData.available && (tmData.totalMarketValue || tmData.totalMarketValueEur)),
            total: tmData.totalMarketValue || null,
            totalEur: tmData.totalMarketValueEur || null,
            squadSize: tmData.squadSize || null,
            averageAge: tmData.averageAge || null,
            foreignersCount: tmData.foreignersCount || null,
            nationalTeamPlayers: tmData.nationalTeamPlayers || null,
            stadiumName: tmData.stadiumName || null,
            coachName: tmData.coachName || null,
            source: tmData.source || 'unavailable'
        },
        players: includePlayers ? (tmData.players || []) : [],
        squadHealth: signals.squadHealth,
        boardMood: signals.boardMood,
        teamMotivation: signals.teamMotivation,
        teamNews: newsItems.slice(0, maxNews),
        confidence: signals.confidence,
        basis: signals.basis,
        fetchedAt: new Date().toISOString()
    };
}

module.exports = {
    fetchTransfermarktClub,
    fetchClubTeamNews,
    computeClubSignals,
    getClubIntelligence,
    parseRssItems,
    parseMarketValueEur,
    formatEur,
    classifyArticle
};
