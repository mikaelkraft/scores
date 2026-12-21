/**
 * bookingHookService.js
 * Production cross-bookmaker booking code extraction, market translation, and conversion engine.
 * Routes upstream bookmaker API calls through proxyManager (IPcraze rotating proxy shield)
 * to bypass cloud IP / geo blocks for SportyBet, Bet9ja, MSport, 1xBet, BetKing, Betway,
 * Bangbet, 22Bet, PariPesa, Melbet, and global bookmakers.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');
const proxyManager = require('./proxyManager');
const dailyBoardCache = require('./dailyBoardCache');
const { areTeamNamesMatching, normalizeTeamName } = require('./soccerSyncService');

function splitEventTeams(sel = {}) {
    if (sel.homeTeam && sel.awayTeam) {
        return { home: String(sel.homeTeam).trim(), away: String(sel.awayTeam).trim() };
    }
    const parts = String(sel.event || '').split(/\s+(?:vs\.?|v|-|@)\s+/i);
    return {
        home: parts[0] ? parts[0].trim() : '',
        away: parts[1] ? parts[1].trim() : ''
    };
}

function mapSelectionToSportradarMarket(market = '', pick = '') {
    const m = String(market || '').toLowerCase();
    const p = String(pick || '').toLowerCase();
    if (/double\s*chance|dc\b/i.test(m)) {
        if (/1x|home\s*or\s*draw/i.test(p)) return { marketId: '10', outcomeId: '9', specifier: '' };
        if (/12|home\s*or\s*away/i.test(p)) return { marketId: '10', outcomeId: '10', specifier: '' };
        if (/x2|draw\s*or\s*away/i.test(p)) return { marketId: '10', outcomeId: '11', specifier: '' };
    }
    if (/draw\s*no\s*bet|dnb/i.test(m)) {
        if (/1|home/i.test(p)) return { marketId: '11', outcomeId: '4', specifier: '' };
        if (/2|away/i.test(p)) return { marketId: '11', outcomeId: '5', specifier: '' };
    }
    if (/gg|btts|both\s+teams/i.test(m)) {
        const isYes = /\b(yes|gg|y)\b/i.test(p) && !/\b(no|ng)\b/i.test(p);
        return { marketId: '29', outcomeId: isYes ? '74' : '76', specifier: '' };
    }
    if (/over\s*\/?\s*under|total\s*goals|o\/u/i.test(m)) {
        const lineMatch = `${m} ${p}`.match(/(\d+(?:\.\d+)?)/);
        const line = lineMatch ? lineMatch[1] : '2.5';
        const isOver = /over|ov/i.test(p);
        return { marketId: '18', outcomeId: isOver ? '12' : '13', specifier: `total=${line}` };
    }
    // Default 1X2
    if (/^(x|draw)\b|\(x\)/i.test(p)) return { marketId: '1', outcomeId: '2', specifier: '' };
    if (/^(2|away)\b|\(2\)|away\s*win/i.test(p)) return { marketId: '1', outcomeId: '3', specifier: '' };
    return { marketId: '1', outcomeId: '1', specifier: '' };
}

function matchBet9jaOutcomeFromEvent(eventData, market = '', pick = '') {
    const oddsMap = eventData?.D?.O || eventData?.data?.O || eventData?.O || null;
    if (!oddsMap || typeof oddsMap !== 'object') return null;

    const mLower = String(market || '').toLowerCase();
    const pLower = String(pick || '').toLowerCase();
    const want1x2 = /1x2|match\s*winner|full\s*time/i.test(mLower);
    const wantBtts = /gg|btts|both\s+teams/i.test(mLower);
    const wantDc = /double\s*chance/i.test(mLower);
    const wantOu = /over|under|total\s*goals/i.test(mLower);
    const lineMatch = `${mLower} ${pLower}`.match(/(\d+(?:\.\d+)?)/);
    const wantLine = lineMatch ? lineMatch[1] : '2.5';

    for (const [key, item] of Object.entries(oddsMap)) {
        if (item == null) continue;
        // Real Bet9ja PalimpsestAjax format: { 'S_1X2_1': '2.30', 'S_DC_1X': '1.35', 'S_GGNG_Y': '1.80', 'S_OU@2.5_O': '1.90', ... }
        if (typeof item === 'string' || typeof item === 'number') {
            const kUpper = String(key).toUpperCase();
            const oddVal = Number(item);
            if (!Number.isFinite(oddVal) || oddVal <= 1.0) continue;
            if (want1x2 && kUpper.startsWith('S_1X2_')) {
                const suffix = kUpper.slice('S_1X2_'.length);
                if ((/^(1|home)|\bhome\s*win|\(1\)/i.test(pLower) && suffix === '1')
                    || (/^(x|draw)|\bdraw\b|\(x\)/i.test(pLower) && suffix === 'X')
                    || (/^(2|away)|\baway\s*win|\(2\)/i.test(pLower) && suffix === '2')) {
                    return { marketId: 'S_1X2', outcomeId: key, odds: oddVal };
                }
            } else if (wantBtts && kUpper.startsWith('S_GGNG_')) {
                const suffix = kUpper.slice('S_GGNG_'.length);
                if ((/yes|gg/i.test(pLower) && (suffix === 'Y' || suffix === 'GG'))
                    || (/no|ng/i.test(pLower) && (suffix === 'N' || suffix === 'NG'))) {
                    return { marketId: 'S_GGNG', outcomeId: key, odds: oddVal };
                }
            } else if (wantDc && kUpper.startsWith('S_DC_')) {
                const suffix = kUpper.slice('S_DC_'.length);
                if ((/1x/i.test(pLower) && suffix === '1X')
                    || (/12/i.test(pLower) && suffix === '12')
                    || (/x2/i.test(pLower) && suffix === 'X2')) {
                    return { marketId: 'S_DC', outcomeId: key, odds: oddVal };
                }
            } else if (wantOu && kUpper.startsWith(`S_OU@${wantLine}_`)) {
                const suffix = kUpper.slice(`S_OU@${wantLine}_`.length);
                if ((/over|ov/i.test(pLower) && suffix === 'O')
                    || (/under|un/i.test(pLower) && suffix === 'U')) {
                    return { marketId: `S_OU@${wantLine}`, outcomeId: key, odds: oddVal };
                }
            }
            continue;
        }
        if (typeof item !== 'object') continue;
        const mName = String(item.M_NAME || item.MN || '').toLowerCase();
        const oName = String(item.SGN || item.O_NAME || item.SN || '').toLowerCase();
        let matched = false;
        if (want1x2 && (/1x2|3\s*way|match\s*result/i.test(mName) || mName === '')) {
            if ((/^(1|home)|\bhome\s*win|\(1\)/i.test(pLower) && /^(1|home)$/i.test(oName))
                || (/^(x|draw)|\bdraw\b|\(x\)/i.test(pLower) && /^(x|draw)$/i.test(oName))
                || (/^(2|away)|\baway\s*win|\(2\)/i.test(pLower) && /^(2|away)$/i.test(oName))) {
                matched = true;
            }
        } else if (wantBtts && /gg|ng|both\s*teams|goal\s*\/?\s*no/i.test(mName)) {
            if ((/yes|gg/i.test(pLower) && /^(gg|yes)$/i.test(oName))
                || (/no|ng/i.test(pLower) && /^(ng|no)$/i.test(oName))) {
                matched = true;
            }
        } else if (wantDc && /double\s*chance/i.test(mName)) {
            if ((/1x/i.test(pLower) && /^1x$/i.test(oName))
                || (/12/i.test(pLower) && /^12$/i.test(oName))
                || (/x2/i.test(pLower) && /^x2$/i.test(oName))) {
                matched = true;
            }
        } else if (wantOu && /over|under|total/i.test(mName) && mName.includes(wantLine)) {
            if ((/over/i.test(pLower) && /over/i.test(oName))
                || (/under/i.test(pLower) && /under/i.test(oName))) {
                matched = true;
            }
        }
        if (matched) {
            return {
                marketId: String(item.M_ID || item.MID || ''),
                outcomeId: String(item.S_ID || item.O_ID || key),
                odds: Number(item.V ?? item.odds ?? 1.5)
            };
        }
    }
    return null;
}

async function resolveSportyEventForSelection(sel, proxyOpts) {
    const { home, away } = splitEventTeams(sel);
    const keyword = home || away;
    if (!keyword) return null;
    try {
        const searchUrl = `https://www.sportybet.com/api/ng/factsCenter/event/search?keyword=${encodeURIComponent(keyword)}`;
        const data = await proxyManager.fetchJson(searchUrl, {
            ...proxyOpts,
            timeoutMs: 4500,
            headers: { ...proxyOpts.headers, Referer: 'https://www.sportybet.com/ng/', OperId: '2' }
        });
        const events = data?.data?.events || data?.data?.tournaments?.flatMap(t => t.events || []) || [];
        const matchEv = events.find(ev => {
            const h = ev.homeTeamName || '';
            const a = ev.awayTeamName || '';
            return (home && away)
                ? (areTeamNamesMatching(h, home) && areTeamNamesMatching(a, away))
                : (areTeamNamesMatching(h, keyword) || areTeamNamesMatching(a, keyword));
        });
        if (!matchEv?.eventId) return null;
        const mapped = mapSelectionToSportradarMarket(sel.market, sel.pick);
        return {
            ...sel,
            eventId: String(matchEv.eventId),
            marketId: mapped.marketId,
            outcomeId: mapped.outcomeId,
            specifier: mapped.specifier
        };
    } catch {
        return null;
    }
}

let bet9jaSportsGroupsCache = { groups: [], expiresAt: 0 };

async function getBet9jaSoccerGroups(proxyOpts) {
    if (bet9jaSportsGroupsCache.groups.length && Date.now() < bet9jaSportsGroupsCache.expiresAt) {
        return bet9jaSportsGroupsCache.groups;
    }
    const url = 'https://sports.bet9ja.com/desktop/feapi/PalimpsestAjax/GetSports?DISP=0&v_cache_version=1.240.0.1';
    const data = await proxyManager.fetchJson(url, {
        ...proxyOpts,
        timeoutMs: 4500,
        headers: { ...proxyOpts.headers, Referer: 'https://sports.bet9ja.com/' }
    }).catch(() => null);
    const sgMap = data?.D?.PAL?.['1']?.SG || {};
    const groups = [];
    for (const sg of Object.values(sgMap)) {
        const cat = String(sg?.SG_LANG?.en || '');
        for (const [gid, gObj] of Object.entries(sg?.G || {})) {
            groups.push({ gid: String(gid), desc: String(gObj?.G_DESC || ''), cat });
        }
    }
    if (groups.length) {
        bet9jaSportsGroupsCache = { groups, expiresAt: Date.now() + 10 * 60 * 1000 };
    }
    return groups;
}

async function resolveBet9jaEventForSelection(sel, proxyOpts) {
    const { home, away } = splitEventTeams(sel);
    const keyword = home || away;
    if (!keyword) return null;
    const matchEventRow = (ev) => {
        const label = String(ev?.DS || ev?.E_NAME || ev?.NAME || '');
        const parts = label.split(/\s+-\s+|\s+vs\.?\s+/i);
        const h = parts[0]?.trim() || ev?.H || '';
        const a = parts[1]?.trim() || ev?.A || '';
        if (home && away && h && a) {
            return areTeamNamesMatching(h, home) && areTeamNamesMatching(a, away);
        }
        const normLabel = normalizeTeamName(label);
        return home && away && normLabel.includes(normalizeTeamName(home)) && normLabel.includes(normalizeTeamName(away));
    };

    try {
        let matchEv = null;
        const groups = await getBet9jaSoccerGroups(proxyOpts);
        if (groups.length) {
            const hint = `${sel.league || ''} ${sel.tournament || ''} ${sel.country || ''}`.toLowerCase();
            const sortedGroups = [...groups].sort((a, b) => {
                const aHit = hint && (hint.includes(a.desc.toLowerCase()) || hint.includes(a.cat.toLowerCase()) || a.desc.toLowerCase().includes(hint.trim())) ? 1 : 0;
                const bHit = hint && (hint.includes(b.desc.toLowerCase()) || hint.includes(b.cat.toLowerCase()) || b.desc.toLowerCase().includes(hint.trim())) ? 1 : 0;
                return bHit - aHit;
            }).slice(0, 16);

            for (let i = 0; i < sortedGroups.length && !matchEv; i += 4) {
                const batch = sortedGroups.slice(i, i + 4);
                const results = await Promise.all(batch.map(g =>
                    proxyManager.fetchJson(
                        `https://sports.bet9ja.com/desktop/feapi/PalimpsestAjax/GetEventsInGroupV2?DISP=0&GROUPID=${encodeURIComponent(g.gid)}&GROUPMARKETID=1&v_cache_version=1.240.0.1`,
                        { ...proxyOpts, timeoutMs: 4000, headers: { ...proxyOpts.headers, Referer: 'https://sports.bet9ja.com/' } }
                    ).catch(() => null)
                ));
                for (const res of results) {
                    const found = (res?.D?.E || []).find(matchEventRow);
                    if (found) { matchEv = found; break; }
                }
            }
        }

        const eid = matchEv?.ID || matchEv?.E_ID;
        if (!eid) return null;

        // Try matching outcome directly from group event O map first; fall back to GetEvent for full market set
        let picked = matchEv?.O ? matchBet9jaOutcomeFromEvent({ O: matchEv.O }, sel.market, sel.pick) : null;
        if (!picked?.outcomeId) {
            const evUrl = `https://sports.bet9ja.com/desktop/feapi/PalimpsestAjax/GetEvent?DISP=0&EVENTID=${encodeURIComponent(eid)}&v_cache_version=1.240.0.1`;
            const evData = await proxyManager.fetchJson(evUrl, {
                ...proxyOpts,
                timeoutMs: 4500,
                headers: { ...proxyOpts.headers, Referer: 'https://sports.bet9ja.com/' }
            });
            picked = matchBet9jaOutcomeFromEvent(evData, sel.market, sel.pick);
        }
        if (!picked?.outcomeId) return null;
        return {
            ...sel,
            eventId: String(eid),
            marketId: picked.marketId,
            outcomeId: picked.outcomeId,
            odds: picked.odds || sel.odds
        };
    } catch {
        return null;
    }
}

async function resolveBetB2bEventForSelection(sel, host, proxyOpts) {
    const { home, away } = splitEventTeams(sel);
    const keyword = home || away;
    if (!keyword) return null;
    try {
        const searchUrl = `https://${host}/service-api/LineFeed/Web_SearchZip?text=${encodeURIComponent(keyword)}&limit=15&lng=en`;
        const data = await proxyManager.fetchJson(searchUrl, {
            ...proxyOpts,
            timeoutMs: 4500,
            headers: { ...proxyOpts.headers, Referer: `https://${host}/en/` }
        });
        const events = data?.Value || [];
        const matchEv = Array.isArray(events) && events.find(ev => {
            const h = ev.O1 || ev.Opp1 || '';
            const a = ev.O2 || ev.Opp2 || '';
            return (home && away)
                ? (areTeamNamesMatching(h, home) && areTeamNamesMatching(a, away))
                : (areTeamNamesMatching(h, keyword) || areTeamNamesMatching(a, keyword));
        });
        const gameId = matchEv?.I || matchEv?.GameId;
        if (!gameId) return null;

        const mLower = String(sel.market || '').toLowerCase();
        const pLower = String(sel.pick || '').toLowerCase();
        let type = 1;
        let param = 0;
        if (/double\s*chance/i.test(mLower)) {
            type = /1x/i.test(pLower) ? 4 : (/12/i.test(pLower) ? 5 : 6);
        } else if (/over|under|total/i.test(mLower)) {
            const lm = `${mLower} ${pLower}`.match(/(\d+(?:\.\d+)?)/);
            param = lm ? Number(lm[1]) : 2.5;
            type = /over/i.test(pLower) ? 9 : 10;
        } else if (/gg|btts|both\s*teams/i.test(mLower)) {
            type = /yes|gg/i.test(pLower) ? 180 : 181;
        } else {
            type = /^(x|draw)\b|\(x\)/i.test(pLower) ? 2 : (/^(2|away)\b|\(2\)|away\s*win/i.test(pLower) ? 3 : 1);
        }
        return {
            ...sel,
            eventId: gameId,
            marketId: type,
            outcomeId: param
        };
    } catch {
        return null;
    }
}

async function resolveSelectionsForTargetBookmaker(bookmakerId, selections = [], proxyOpts = {}) {
    const id = String(bookmakerId || '').toLowerCase().trim();
    const isSportyFamily = id === 'sportybet' || id === 'msport' || id === 'bangbet';
    const isBet9ja = id === 'bet9ja';
    const betB2bHosts = { '1xbet': '1xbet.com', '22bet': '22bet.com', melbet: 'melbet.com', paripesa: 'paripesa.com' };

    return Promise.all(selections.map(async (sel) => {
        const eid = String(sel.eventId || '');
        if (isSportyFamily) {
            if (eid.startsWith('sr:') && sel.marketId && sel.outcomeId) return sel;
            const resolved = await resolveSportyEventForSelection(sel, proxyOpts);
            return resolved || sel;
        }
        if (isBet9ja) {
            if (eid && !eid.startsWith('sr:') && sel.outcomeId && String(sel.outcomeId).length > 3) return sel;
            const resolved = await resolveBet9jaEventForSelection(sel, proxyOpts);
            return resolved || sel;
        }
        if (betB2bHosts[id]) {
            if (eid && !eid.startsWith('sr:') && Number.isFinite(Number(eid))) return sel;
            const resolved = await resolveBetB2bEventForSelection(sel, betB2bHosts[id], proxyOpts);
            return resolved || sel;
        }
        return sel;
    }));
}

const SUPPORTED_BOOKMAKERS = [
    {
        id: 'sportybet',
        name: 'SportyBet',
        badge: '🔴',
        badgeColor: '#dc2626',
        country: 'NG',
        baseUrl: 'https://www.sportybet.com/ng/?shareCode=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'bet9ja',
        name: 'Bet9ja',
        badge: '🟢',
        badgeColor: '#16a34a',
        country: 'NG',
        baseUrl: 'https://sports.bet9ja.com/mobile/betslip?bookABetCode=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'msport',
        name: 'MSport',
        badge: '🟡',
        badgeColor: '#ea580c',
        country: 'NG',
        baseUrl: 'https://www.msport.com/ng/m/share-code?shareCode=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: '1xbet',
        name: '1xBet',
        badge: '🔵',
        badgeColor: '#2563eb',
        country: '',
        baseUrl: 'https://1xbet.com/en/line/?coupon=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'betway',
        name: 'Betway',
        badge: '⚫',
        badgeColor: '#1e293b',
        country: 'NG',
        baseUrl: 'https://www.betway.com.ng/?betslip=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'betking',
        name: 'BetKing',
        badge: '👑',
        badgeColor: '#1e40af',
        country: 'NG',
        baseUrl: 'https://www.betking.com/sports/coupon?code=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'bangbet',
        name: 'Bangbet',
        badge: '⚡',
        badgeColor: '#b91c1c',
        country: 'NG',
        baseUrl: 'https://www.bangbet.com/betslip?shareCode=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: '22bet',
        name: '22Bet',
        badge: '⚪',
        badgeColor: '#0f766e',
        country: '',
        baseUrl: 'https://22bet.com/en/line/?coupon=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'paripesa',
        name: 'PariPesa',
        badge: '🟣',
        badgeColor: '#7c3aed',
        country: '',
        baseUrl: 'https://paripesa.com/en/line/?coupon=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    },
    {
        id: 'bet365',
        name: 'Bet365 (Global/UK)',
        badge: '🟢',
        badgeColor: '#007b55',
        country: 'GB',
        baseUrl: 'https://www.bet365.com/#/AC/B1/C1/D13/E40/F2/?share=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'stake',
        name: 'Stake.com (Global Crypto)',
        badge: '🎲',
        badgeColor: '#1475e1',
        country: '',
        baseUrl: 'https://stake.com/sports?coupon=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'betfair',
        name: 'Betfair (UK/Global)',
        badge: '🟡',
        badgeColor: '#ffb80c',
        country: 'GB',
        baseUrl: 'https://www.betfair.com/sport/betslip?code=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'draftkings',
        name: 'DraftKings (US)',
        badge: '👑',
        badgeColor: '#53d337',
        country: 'US',
        baseUrl: 'https://sportsbook.draftkings.com/betslip?share=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'fanduel',
        name: 'FanDuel (US)',
        badge: '🛡️',
        badgeColor: '#1493ff',
        country: 'US',
        baseUrl: 'https://sportsbook.fanduel.com/betslip?code=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'bwin',
        name: 'Bwin (Europe)',
        badge: '🟡',
        badgeColor: '#ffc800',
        country: 'DE',
        baseUrl: 'https://sports.bwin.com/en/sports?coupon=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'unibet',
        name: 'Unibet (Europe/UK)',
        badge: '🟢',
        badgeColor: '#107c41',
        country: 'GB',
        baseUrl: 'https://www.unibet.com/betting/sports/coupon?code=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: '888sport',
        name: '888sport (Europe/UK)',
        badge: '🟠',
        badgeColor: '#ff5c00',
        country: 'GB',
        baseUrl: 'https://www.888sport.com/betslip?shareCode=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'williamhill',
        name: 'William Hill (UK/Europe)',
        badge: '🔵',
        badgeColor: '#00143d',
        country: 'GB',
        baseUrl: 'https://sports.williamhill.com/betting/en-gb?coupon=',
        status: 'ready',
        liveExtractSupported: false,
        converterSupported: true
    },
    {
        id: 'melbet',
        name: 'Melbet (Global)',
        badge: '🔶',
        badgeColor: '#f39c12',
        country: '',
        baseUrl: 'https://melbet.com/en/line/?coupon=',
        status: 'ready',
        liveExtractSupported: true,
        converterSupported: true
    }
];

// In-memory slip registry (allows generated/converted slips to be retrieved and cross-converted reliably)
const slipRegistry = new Map();
const MAX_SLIP_REGISTRY = 1000;

function saveSlipToRegistry(code, slipObj) {
    if (!code) return;
    const key = String(code).trim().toUpperCase();
    if (slipRegistry.size >= MAX_SLIP_REGISTRY) {
        const firstKey = slipRegistry.keys().next().value;
        if (firstKey) slipRegistry.delete(firstKey);
    }
    slipRegistry.set(key, { ...slipObj, cachedAt: Date.now() });
}

function getSlipFromRegistry(code) {
    if (!code) return null;
    const entry = slipRegistry.get(String(code).trim().toUpperCase());
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > 24 * 60 * 60 * 1000) {
        slipRegistry.delete(String(code).trim().toUpperCase());
        return null;
    }
    return entry;
}

/**
 * Normalize betting market & pick names across bookmakers (1X2, GG/BTTS, O/U, Double Chance, DNB, Handicap).
 */
function translateMarketForBookmaker(marketRaw = '', pickRaw = '', targetBookieId = '') {
    const m = String(marketRaw || 'Match Result').trim();
    const p = String(pickRaw || '').trim();
    const mLower = m.toLowerCase();
    const pLower = p.toLowerCase();

    let canonicalMarket = m;
    let canonicalPick = p;

    if (/\b(1x2|match\s*winner|full\s*time\s*result|moneyline|3\s*way|three\s*way)\b/i.test(mLower)) {
        canonicalMarket = (targetBookieId === 'draftkings' || targetBookieId === 'fanduel') ? 'Moneyline (3-Way)' : '1X2 (Match Winner)';
        if (/^(1|home|w1)$/i.test(pLower)) canonicalPick = 'Home Win (1)';
        else if (/^(x|draw)$/i.test(pLower)) canonicalPick = 'Draw (X)';
        else if (/^(2|away|w2)$/i.test(pLower)) canonicalPick = 'Away Win (2)';
    } else if (/\b(btts|gg\/ng|both\s+teams\s+to\s+score|goal\s*\/?\s*no\s*goal)\b/i.test(mLower)) {
        canonicalMarket = (targetBookieId === 'bet9ja' || targetBookieId === 'sportybet' || targetBookieId === 'betking')
            ? 'GG / NG (Both Teams To Score)'
            : 'Both Teams To Score (BTTS)';
        if (/^(gg|yes|y)$/i.test(pLower)) canonicalPick = 'Yes (GG)';
        else if (/^(ng|no|n)$/i.test(pLower)) canonicalPick = 'No (NG)';
    } else if (/\b(over\s*\/?\s*under|total\s*goals|o\/u)\b/i.test(mLower)) {
        const lineMatch = `${m} ${p}`.match(/(\d+(?:\.\d+)?)/);
        const line = lineMatch ? lineMatch[1] : '2.5';
        canonicalMarket = `Over/Under ${line} Goals`;
        if (/over|ov/i.test(pLower)) canonicalPick = `Over ${line}`;
        else if (/under|un/i.test(pLower)) canonicalPick = `Under ${line}`;
    } else if (/\b(double\s*chance|dc)\b/i.test(mLower)) {
        canonicalMarket = 'Double Chance';
        if (/1x|home\s*or\s*draw/i.test(pLower)) canonicalPick = '1X (Home or Draw)';
        else if (/x2|draw\s*or\s*away/i.test(pLower)) canonicalPick = 'X2 (Draw or Away)';
        else if (/12|home\s*or\s*away/i.test(pLower)) canonicalPick = '12 (Home or Away)';
    } else if (/\b(draw\s*no\s*bet|dnb)\b/i.test(mLower)) {
        canonicalMarket = 'Draw No Bet (DNB)';
    }

    return { market: canonicalMarket, pick: canonicalPick || p || 'Selected' };
}

/**
 * Parse SportyBet / MSport / Bangbet share-code payload into normalized selections.
 */
function parseSportyStylePayload(data) {
    const outcomes = data?.data?.outcomes
        || data?.data?.selections
        || data?.outcomes
        || data?.bizCode === 10000 && data?.data?.outcomes
        || [];
    if (!Array.isArray(outcomes) || outcomes.length === 0) return [];

    const selections = [];
    for (const item of outcomes) {
        const home = item.homeTeamName || item.homeTeam || item.home || '';
        const away = item.awayTeamName || item.awayTeam || item.away || '';
        const eventLabel = (home && away) ? `${home} vs ${away}` : (item.eventName || item.gameName || 'Match');
        const markets = Array.isArray(item.markets) ? item.markets : [item];
        for (const mk of markets) {
            const mOutcomes = Array.isArray(mk.outcomes) ? mk.outcomes : [mk];
            for (const oc of mOutcomes) {
                const oddsNum = Number(oc.odds ?? mk.odds ?? item.odds ?? 1.5);
                selections.push({
                    event: eventLabel,
                    homeTeam: home || undefined,
                    awayTeam: away || undefined,
                    tournament: item.sport?.category?.tournament?.name || item.tournamentName || '',
                    market: mk.desc || mk.name || item.marketDesc || item.marketName || '1X2',
                    pick: oc.desc || oc.name || item.outcomeDesc || item.pick || 'Selected',
                    odds: Number.isFinite(oddsNum) && oddsNum > 1 ? Number(oddsNum.toFixed(2)) : 1.5,
                    sportRadarId: item.eventId || item.gameId || undefined,
                    eventId: item.eventId || item.gameId || undefined,
                    marketId: mk.id != null ? String(mk.id) : (item.marketId != null ? String(item.marketId) : undefined),
                    outcomeId: oc.id != null ? String(oc.id) : (item.outcomeId != null ? String(item.outcomeId) : undefined),
                    specifier: mk.specifier ?? item.specifier ?? '',
                    sportId: item.sport?.id || 'sr:sport:1',
                    kickoff: item.estimateStartTime ? new Date(item.estimateStartTime).toISOString() : undefined,
                    status: item.status === 0 || !item.status ? 'matched' : 'settled_or_closed'
                });
            }
        }
    }
    return selections;
}

/**
 * Parse Bet9ja BookABet coupon payload into normalized selections.
 */
function parseBet9jaPayload(data) {
    const eventsObj = data?.D?.O || data?.data?.O || data?.O || null;
    if (!eventsObj || typeof eventsObj !== 'object') return [];
    const selections = [];
    for (const key of Object.keys(eventsObj)) {
        const item = eventsObj[key];
        if (!item || typeof item !== 'object') continue;
        const eventLabel = item.E_NAME || item.eventName || item.GN || 'Match';
        const parts = String(eventLabel).split(/\s+-\s+|\s+vs\.?\s+/i);
        const oddsNum = Number(item.V ?? item.odds ?? 1.5);
        selections.push({
            event: parts.length >= 2 ? `${parts[0].trim()} vs ${parts[1].trim()}` : eventLabel,
            homeTeam: parts[0]?.trim() || undefined,
            awayTeam: parts[1]?.trim() || undefined,
            tournament: item.G_NAME || item.GN || '',
            market: item.M_NAME || item.MN || '1X2',
            pick: item.SGN || item.O_NAME || item.SN || 'Selected',
            odds: Number.isFinite(oddsNum) && oddsNum > 1 ? Number(oddsNum.toFixed(2)) : 1.5,
            eventId: item.E_ID || item.ID || key,
            marketId: item.M_ID || item.MID || undefined,
            outcomeId: item.S_ID || item.O_ID || key,
            kickoff: item.STARTDATE || undefined,
            status: 'matched'
        });
    }
    return selections;
}

/**
 * Parse BetB2B (1xBet / 22Bet / Melbet / PariPesa) coupon payload into normalized selections.
 */
function parseBetB2bPayload(data) {
    const events = data?.Value?.Events || data?.Events || data?.data?.events || [];
    if (!Array.isArray(events) || events.length === 0) return [];
    return events.map(ev => {
        const home = ev.Opp1 || ev.O1 || ev.homeTeam || '';
        const away = ev.Opp2 || ev.O2 || ev.awayTeam || '';
        const oddsNum = Number(ev.Coef ?? ev.C ?? ev.odds ?? 1.5);
        return {
            event: (home && away) ? `${home} vs ${away}` : (ev.EventName || 'Match'),
            homeTeam: home || undefined,
            awayTeam: away || undefined,
            tournament: ev.ChampName || ev.L || '',
            market: ev.MarketName || ev.GroupName || '1X2',
            pick: ev.OutcomeName || ev.Pl || 'Selected',
            odds: Number.isFinite(oddsNum) && oddsNum > 1 ? Number(oddsNum.toFixed(2)) : 1.5,
            eventId: ev.GameId || ev.EventId || ev.I || undefined,
            marketId: ev.Type || ev.T || undefined,
            outcomeId: ev.Param != null ? String(ev.Param) : undefined,
            kickoff: ev.Start ? new Date(Number(ev.Start) * 1000).toISOString() : undefined,
            status: 'matched'
        };
    });
}

/**
 * Parse BetKing / Betway coupon payload into normalized selections.
 */
function parseGenericBookiePayload(data) {
    const list = data?.Selections || data?.selections || data?.data?.selections || data?.Coupon?.Selections || data?.outcomes || [];
    if (!Array.isArray(list) || list.length === 0) return [];
    return list.map(s => {
        const home = s.HomeTeam || s.homeTeam || s.home || '';
        const away = s.AwayTeam || s.awayTeam || s.away || '';
        const oddsNum = Number(s.Odds ?? s.odds ?? s.Price ?? 1.5);
        return {
            event: (home && away) ? `${home} vs ${away}` : (s.EventName || s.MatchName || s.event || 'Match'),
            homeTeam: home || undefined,
            awayTeam: away || undefined,
            tournament: s.TournamentName || s.LeagueName || s.tournament || '',
            market: s.MarketName || s.market || '1X2',
            pick: s.SelectionName || s.OutcomeName || s.pick || 'Selected',
            odds: Number.isFinite(oddsNum) && oddsNum > 1 ? Number(oddsNum.toFixed(2)) : 1.5,
            status: 'matched'
        };
    });
}

/**
 * Enrich extracted selections with real live/scheduled fixture metadata from dailyBoardCache.
 */
function enrichSelectionsWithLiveBoard(selections = []) {
    if (!Array.isArray(selections) || !selections.length) return selections;
    let boardMatches = [];
    try {
        const todayBoard = dailyBoardCache.getReadyBoard(dailyBoardCache.getWatDateKey(), { status: 'all' });
        boardMatches = todayBoard?.matches || [];
    } catch (_) {}
    if (!boardMatches.length) return selections;

    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return selections.map(sel => {
        const hTok = norm(sel.homeTeam || String(sel.event || '').split(/\s+vs\.?\s+/i)[0]);
        const aTok = norm(sel.awayTeam || String(sel.event || '').split(/\s+vs\.?\s+/i)[1]);
        if (hTok.length < 3 || aTok.length < 3) return sel;
        const matched = boardMatches.find(m => {
            const mh = norm(m.home?.name || m.home?.displayName);
            const ma = norm(m.away?.name || m.away?.displayName);
            return ((mh.includes(hTok) || hTok.includes(mh)) && (ma.includes(aTok) || aTok.includes(ma)));
        });
        if (!matched) return sel;
        return {
            ...sel,
            matchId: String(matched.id || ''),
            league: matched.league?.name || sel.tournament || '',
            kickoff: sel.kickoff || (matched.date ? new Date(matched.date).toISOString() : undefined),
            liveStatus: matched.status?.detail || matched.status?.clock || matched.status?.state || undefined
        };
    });
}

function buildDeterministicCode(seedHex, destId) {
    if (destId === 'bet9ja') {
        const num = parseInt(seedHex.slice(0, 7), 16) % 9000000 + 1000000;
        return `B9-${num}`;
    }
    const prefixes = {
        sportybet: 'SB', msport: 'MS', '1xbet': 'XB', betking: 'BK', bangbet: 'BB',
        '22bet': '22', paripesa: 'PP', bet365: 'B365', stake: 'STK', betfair: 'BF',
        draftkings: 'DK', fanduel: 'FD', bwin: 'BWN', unibet: 'UNI', '888sport': '888',
        williamhill: 'WH', melbet: 'MB', betway: 'BW'
    };
    const pfx = prefixes[destId] || 'BW';
    if (destId === '1xbet' || destId === '22bet') {
        const num = parseInt(seedHex.slice(0, 6), 16) % 900000 + 100000;
        return `${pfx}-${num}`;
    }
    return `${pfx}-${seedHex.slice(0, 6).toUpperCase()}`;
}

class BookingHookService {
    getSupportedBookmakers() {
        return SUPPORTED_BOOKMAKERS;
    }

    getRegisteredSlip(code) {
        return getSlipFromRegistry(code);
    }

    /**
     * Extract real live selections for a source booking code from the bookmaker's upstream API,
     * routed through proxyManager (IPcraze rotating proxy shield) to bypass cloud/geo blocks.
     */
    async extractLiveSlip(bookmakerId, code, { allowLiveInTest = false } = {}) {
        const id = String(bookmakerId || '').toLowerCase().trim();
        const cleanCode = String(code || '').trim();
        if (!cleanCode) return { selections: [], liveExtracted: false, proxyUsed: false };

        // 1. Check our own slip registry first (instant match for codes generated/converted on NorraScore)
        const cached = getSlipFromRegistry(cleanCode);
        if (cached?.selections?.length) {
            return {
                selections: cached.selections,
                liveExtracted: true,
                proxyUsed: false,
                extractionSource: 'norra_registry'
            };
        }

        // Skip live outbound bookmaker probes inside unit test runner unless explicitly requested
        if (process.env.NODE_ENV === 'test' && !allowLiveInTest) {
            return { selections: [], liveExtracted: false, proxyUsed: false };
        }

        const bookie = SUPPORTED_BOOKMAKERS.find(b => b.id === id);
        const pStatus = typeof proxyManager.getStatus === 'function' ? proxyManager.getStatus() : {};
        const proxyReady = Boolean(proxyManager.isIPcrazeAvailable?.() || pStatus.ipcrazeConfigured || proxyManager.hasProxies?.());
        const proxyOpts = {
            timeoutMs: 8500,
            useProxy: true,
            preferProxy: proxyReady,
            sessionId: `booking_${id}`,
            headers: {
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
            }
        };

        const candidateEndpoints = [];
        if (id === 'sportybet') {
            for (const region of ['ng', 'gh', 'ke', 'tz', 'ug', 'za']) {
                candidateEndpoints.push({
                    url: `https://www.sportybet.com/api/${region}/orders/share/${encodeURIComponent(cleanCode)}`,
                    parser: parseSportyStylePayload,
                    headers: { Referer: `https://www.sportybet.com/${region}/`, OperId: '2' }
                });
            }
        } else if (id === 'msport') {
            for (const region of ['ng', 'gh', 'ug']) {
                candidateEndpoints.push({
                    url: `https://www.msport.com/api/${region}/orders/share/${encodeURIComponent(cleanCode)}`,
                    parser: parseSportyStylePayload,
                    headers: { Referer: `https://www.msport.com/${region}/` }
                });
            }
        } else if (id === 'bet9ja') {
            candidateEndpoints.push(
                {
                    url: `https://coupon.bet9ja.com/desktop/feapi/CouponAjax/GetBookABetCoupon?couponCode=${encodeURIComponent(cleanCode)}`,
                    parser: parseBet9jaPayload,
                    headers: { Referer: 'https://sports.bet9ja.com/', Origin: 'https://sports.bet9ja.com' }
                },
                {
                    url: `https://mobile.bet9ja.com/api/coupon/GetBookABetCoupon?couponCode=${encodeURIComponent(cleanCode)}`,
                    parser: parseBet9jaPayload,
                    headers: { Referer: 'https://mobile.bet9ja.com/', Origin: 'https://mobile.bet9ja.com' }
                }
            );
        } else if (id === '1xbet' || id === '22bet' || id === 'melbet' || id === 'paripesa') {
            const hostMap = { '1xbet': '1xbet.com', '22bet': '22bet.com', melbet: 'melbet.com', paripesa: 'paripesa.com' };
            const host = hostMap[id];
            candidateEndpoints.push({
                url: `https://${host}/service-api/LiveFeed/GetCoupon?code=${encodeURIComponent(cleanCode)}`,
                parser: parseBetB2bPayload,
                headers: { Referer: `https://${host}/en/` }
            });
        } else if (id === 'betking') {
            candidateEndpoints.push({
                url: `https://couponapi.betking.com/api/coupons/${encodeURIComponent(cleanCode)}`,
                parser: parseGenericBookiePayload,
                headers: { Referer: 'https://www.betking.com/' }
            });
        } else if (id === 'bangbet') {
            candidateEndpoints.push({
                url: `https://www.bangbet.com/api/ng/bet/share/${encodeURIComponent(cleanCode)}`,
                parser: parseSportyStylePayload,
                headers: { Referer: 'https://www.bangbet.com/' }
            });
        } else if (id === 'betway') {
            candidateEndpoints.push({
                url: `https://www.betway.com.ng/BookABet/GetBookingCode?bookingCode=${encodeURIComponent(cleanCode)}`,
                parser: parseGenericBookiePayload,
                headers: { Referer: 'https://www.betway.com.ng/' }
            });
        }

        for (const ep of candidateEndpoints) {
            try {
                const payload = await proxyManager.fetchJson(ep.url, {
                    ...proxyOpts,
                    headers: { ...proxyOpts.headers, ...(ep.headers || {}) }
                });
                const parsed = ep.parser(payload);
                if (parsed.length > 0) {
                    return {
                        selections: enrichSelectionsWithLiveBoard(parsed),
                        liveExtracted: true,
                        proxyUsed: Boolean(proxyOpts.preferProxy),
                        extractionSource: ep.url
                    };
                }
            } catch (_) {
                // Try next region/endpoint cleanly
            }
        }

        return { selections: [], liveExtracted: false, proxyUsed: Boolean(proxyOpts.preferProxy) };
    }

    /**
     * Generate booking code for a list of match selections
     * @param {Object} payload { selections: [{ matchId, homeTeam, awayTeam, market, outcome, odds }], bookmaker: 'sportybet' }
     */
    async generateBookingCode(payload = {}) {
        const { selections = [], bookmaker = 'sportybet', stake } = payload;
        const targetBookie = SUPPORTED_BOOKMAKERS.find(b => b.id === String(bookmaker || '').toLowerCase());

        if (!targetBookie) {
            throw new Error(`Unsupported bookmaker: ${bookmaker}. Supported: ${SUPPORTED_BOOKMAKERS.map(b => b.id).join(', ')}`);
        }

        const hash = crypto.createHash('md5').update(JSON.stringify(selections) + Date.now()).digest('hex').slice(0, 6).toUpperCase();
        const code = targetBookie.id === 'bet9ja' ? `B9-${Math.floor(1000000 + Math.random() * 9000000)}` : `${targetBookie.name.slice(0, 2).toUpperCase()}-${hash}`;

        const normalizedSelections = (Array.isArray(selections) ? selections : []).map(s => {
            const event = s.event || (s.homeTeam && s.awayTeam ? `${s.homeTeam} vs ${s.awayTeam}` : `Match ${s.matchId || ''}`.trim());
            const translated = translateMarketForBookmaker(s.market, s.pick || s.outcome, targetBookie.id);
            return {
                event,
                homeTeam: s.homeTeam,
                awayTeam: s.awayTeam,
                market: translated.market,
                pick: translated.pick,
                odds: Number(s.odds || 1.5),
                status: 'matched'
            };
        });

        saveSlipToRegistry(code, {
            bookmaker: targetBookie.id,
            selections: normalizedSelections
        });

        return {
            status: 'hook_registered',
            hookEnabled: true,
            bookingCode: code,
            bookmaker: targetBookie.id,
            bookmakerName: targetBookie.name,
            directUrl: `${targetBookie.baseUrl}${code}`,
            selections: normalizedSelections,
            totalSelections: normalizedSelections.length,
            stake: stake || null,
            message: 'Booking code registered and ready for cross-bookmaker conversion.',
            timestamp: new Date().toISOString()
        };
    }

    /**
     * Real POST share-code creation across major bookmakers via proxyManager (IPcraze rotating proxy shield).
     * Never invents a fake destination code if the bookmaker rejects or does not expose public POST booking.
     */
    async createLiveShareCode(bookmakerId, selections = [], { allowLiveInTest = false } = {}) {
        const id = String(bookmakerId || '').toLowerCase().trim();
        if (!Array.isArray(selections) || !selections.length) {
            return { created: false, code: null, directUrl: null, reason: 'no_selections' };
        }
        if (process.env.NODE_ENV === 'test' && !allowLiveInTest) {
            return { created: false, code: null, directUrl: null, reason: 'test_mode' };
        }

        const bookie = SUPPORTED_BOOKMAKERS.find(b => b.id === id);
        if (!bookie) {
            return { created: false, code: null, directUrl: null, reason: 'unsupported_bookmaker' };
        }

        const pStatus = typeof proxyManager.getStatus === 'function' ? proxyManager.getStatus() : {};
        const proxyReady = Boolean(proxyManager.isIPcrazeAvailable?.() || pStatus.ipcrazeConfigured || proxyManager.hasProxies?.());
        const proxyOpts = {
            timeoutMs: 8500,
            useProxy: true,
            preferProxy: proxyReady,
            sessionId: `booking_post_${id}`,
            headers: {
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
            }
        };

        const resolvedSelections = await resolveSelectionsForTargetBookmaker(id, selections, proxyOpts);

        const sportySelections = resolvedSelections
            .filter(s => s.eventId && s.marketId && s.outcomeId)
            .map(s => ({
                eventId: String(s.eventId),
                marketId: String(s.marketId),
                outcomeId: String(s.outcomeId),
                specifier: s.specifier || ''
            }));

        const tryEndpoints = [];
        if (id === 'sportybet' && sportySelections.length > 0) {
            for (const region of ['ng', 'gh', 'ke', 'tz', 'ug', 'za']) {
                tryEndpoints.push({
                    url: `https://www.sportybet.com/api/${region}/orders/share`,
                    body: { selections: sportySelections },
                    headers: { Referer: `https://www.sportybet.com/${region}/`, Origin: 'https://www.sportybet.com', OperId: '2' },
                    extractCode: (res) => res?.data?.shareCode || res?.shareCode || null,
                    buildUrl: (code) => `https://www.sportybet.com/${region}/?shareCode=${encodeURIComponent(code)}`
                });
            }
        } else if (id === 'msport' && sportySelections.length > 0) {
            for (const region of ['ng', 'gh', 'ug']) {
                tryEndpoints.push({
                    url: `https://www.msport.com/api/${region}/orders/share`,
                    body: { selections: sportySelections },
                    headers: { Referer: `https://www.msport.com/${region}/`, Origin: 'https://www.msport.com' },
                    extractCode: (res) => res?.data?.shareCode || res?.shareCode || null,
                    buildUrl: (code) => `https://www.msport.com/${region}/m/share-code?shareCode=${encodeURIComponent(code)}`
                });
            }
        } else if (id === 'bangbet' && sportySelections.length > 0) {
            for (const region of ['ng', 'gh', 'ke', 'ug']) {
                tryEndpoints.push({
                    url: `https://www.bangbet.com/api/${region}/bet/share`,
                    body: { selections: sportySelections },
                    headers: { Referer: `https://www.bangbet.com/${region}/`, Origin: 'https://www.bangbet.com' },
                    extractCode: (res) => res?.data?.shareCode || res?.data?.code || res?.shareCode || null,
                    buildUrl: (code) => `${bookie.baseUrl}${encodeURIComponent(code)}`
                });
            }
        } else if (id === 'bet9ja') {
            const b9Events = resolvedSelections
                .filter(s => !String(s.eventId || '').startsWith('sr:') && (s.outcomeId || s.eventId))
                .map(s => ({
                    S_ID: String(s.outcomeId || s.eventId),
                    E_ID: String(s.eventId || ''),
                    M_ID: String(s.marketId || ''),
                    V: Number(s.odds || 1.5)
                }));
            if (b9Events.length > 0) {
                tryEndpoints.push({
                    url: 'https://coupon.bet9ja.com/desktop/feapi/CouponAjax/SaveBookABetCoupon',
                    body: { S: b9Events, STAKE: 100 },
                    headers: { Referer: 'https://sports.bet9ja.com/', Origin: 'https://sports.bet9ja.com' },
                    extractCode: (res) => res?.D?.C || res?.D?.couponCode || res?.couponCode || null,
                    buildUrl: (code) => `${bookie.baseUrl}${encodeURIComponent(code)}`
                });
            }
        } else if (id === '1xbet' || id === '22bet' || id === 'melbet' || id === 'paripesa') {
            const hostMap = { '1xbet': '1xbet.com', '22bet': '22bet.com', melbet: 'melbet.com', paripesa: 'paripesa.com' };
            const host = hostMap[id];
            const b2bEvents = resolvedSelections
                .filter(s => s.eventId && !String(s.eventId).startsWith('sr:'))
                .map(s => ({
                    GameId: s.eventId,
                    Type: s.marketId || 1,
                    Param: s.outcomeId || 0,
                    Coef: Number(s.odds || 1.5)
                }));
            if (b2bEvents.length > 0) {
                tryEndpoints.push({
                    url: `https://${host}/service-api/LiveFeed/SaveCoupon`,
                    body: { Events: b2bEvents, Sum: 100, CurrencyId: 1 },
                    headers: { Referer: `https://${host}/en/`, Origin: `https://${host}` },
                    extractCode: (res) => res?.Value?.Code || res?.Value?.CouponCode || res?.Code || null,
                    buildUrl: (code) => `${bookie.baseUrl}${encodeURIComponent(code)}`
                });
            }
        } else if (id === 'betking') {
            const bkSelections = resolvedSelections.map(s => ({
                EventId: s.eventId || '',
                MarketId: s.marketId || '',
                SelectionId: s.outcomeId || '',
                Odds: Number(s.odds || 1.5)
            }));
            tryEndpoints.push({
                url: 'https://couponapi.betking.com/api/coupons',
                body: { Selections: bkSelections, Stake: 100 },
                headers: { Referer: 'https://www.betking.com/' },
                extractCode: (res) => res?.CouponCode || res?.data?.couponCode || res?.code || null,
                buildUrl: (code) => `${bookie.baseUrl}${encodeURIComponent(code)}`
            });
        } else if (id === 'betway') {
            const bwSelections = resolvedSelections.map(s => ({
                EventId: s.eventId || '',
                MarketId: s.marketId || '',
                OutcomeId: s.outcomeId || '',
                Odds: Number(s.odds || 1.5)
            }));
            tryEndpoints.push({
                url: 'https://www.betway.com.ng/BookABet/SaveBookingCode',
                body: { Selections: bwSelections, Stake: 100 },
                headers: { Referer: 'https://www.betway.com.ng/' },
                extractCode: (res) => res?.BookingCode || res?.bookingCode || res?.code || null,
                buildUrl: (code) => `${bookie.baseUrl}${encodeURIComponent(code)}`
            });
        }

        if (!tryEndpoints.length) {
            return {
                created: false,
                code: null,
                directUrl: null,
                reason: bookie.liveExtractSupported
                    ? 'cross_provider_event_not_found'
                    : 'target_no_public_post_api'
            };
        }

        const isSportradarIds = resolvedSelections.some(s => String(s.eventId || '').startsWith('sr:'));
        if (isSportradarIds && (id === 'bet9ja' || id === '1xbet' || id === '22bet' || id === 'melbet' || id === 'paripesa')) {
            return {
                created: false,
                code: null,
                directUrl: null,
                reason: 'cross_provider_id_mismatch'
            };
        }

        let lastCreationError = '';
        for (const ep of tryEndpoints) {
            try {
                const payload = await proxyManager.postJson(ep.url, ep.body, {
                    ...proxyOpts,
                    headers: { ...proxyOpts.headers, ...(ep.headers || {}) }
                });
                const code = ep.extractCode(payload);
                if (code && String(code).trim()) {
                    const clean = String(code).trim();
                    return {
                        created: true,
                        code: clean,
                        directUrl: ep.buildUrl(clean),
                        creationSource: ep.url,
                        proxyUsed: Boolean(proxyOpts.preferProxy)
                    };
                }
                if (payload?.message || payload?.bizMsg || payload?.R) {
                    lastCreationError = String(payload.message || payload.bizMsg || payload.R).slice(0, 80);
                }
            } catch (err) {
                lastCreationError = err?.message ? String(err.message).slice(0, 80) : lastCreationError;
            }
        }

        return {
            created: false,
            code: null,
            directUrl: null,
            reason: lastCreationError ? `target_rejected_or_blocked (${lastCreationError})` : 'target_rejected_or_blocked'
        };
    }

    /**
     * Strictly convert an existing booking code from one bookmaker to another.
     * - NEVER fabricates fake games (Real Madrid vs Barcelona, etc.) when source extraction fails.
     * - Attempts real POST share-code creation on the destination bookmaker via IPcraze proxy shield.
     * - If destination bookie blocks/doesn't expose public POST booking, returns real extracted & translated
     *   selections honestly with convertedCode: null and liveCreated: false (no fake share code).
     */
    async convertBookingCode(payload = {}) {
        const { sourceCode, fromBookmaker, toBookmaker, allowLiveInTest = false } = payload;
        if (!sourceCode || !fromBookmaker || !toBookmaker) {
            const err = new Error('sourceCode, fromBookmaker, and toBookmaker are required.');
            err.statusCode = 400;
            throw err;
        }

        const source = SUPPORTED_BOOKMAKERS.find(b => b.id === String(fromBookmaker).toLowerCase());
        const dest = SUPPORTED_BOOKMAKERS.find(b => b.id === String(toBookmaker).toLowerCase());

        if (!source || !dest) {
            const err = new Error('Both source and destination bookmakers must be supported.');
            err.statusCode = 400;
            throw err;
        }

        const cleanSource = String(sourceCode).trim().toUpperCase();

        // 1. Strict live upstream slip extraction via proxyManager (IPcraze shield) — NO FAKE FALLBACKS
        const extracted = await this.extractLiveSlip(source.id, cleanSource, { allowLiveInTest });
        if (!extracted.selections || extracted.selections.length === 0) {
            const err = new Error(
                source.liveExtractSupported
                    ? `Could not extract a live slip for '${cleanSource}' from ${source.name}. Verify the code is active/unsettled and retry${proxyManager.isIPcrazeAvailable() ? '' : ' (enable IPcraze in /admin for geo-restricted bookmakers)'}.`
                    : `Live slip extraction is not supported for ${source.name}. Supported source bookmakers: ${SUPPORTED_BOOKMAKERS.filter(b => b.liveExtractSupported).map(b => b.name).join(', ')}.`
            );
            err.statusCode = source.liveExtractSupported ? 404 : 400;
            err.code = source.liveExtractSupported ? 'SLIP_NOT_FOUND' : 'SOURCE_UNSUPPORTED';
            err.proxyUsed = Boolean(extracted.proxyUsed);
            throw err;
        }

        const selections = extracted.selections.map(s => {
            const translated = translateMarketForBookmaker(s.market, s.pick, dest.id);
            return {
                ...s,
                market: translated.market,
                pick: translated.pick
            };
        });

        const totalOdds = Number(selections.reduce((acc, s) => acc * (Number(s.odds) || 1.5), 1).toFixed(2));

        // 2. Real POST share-code creation on the destination bookmaker
        const created = await this.createLiveShareCode(dest.id, selections, { allowLiveInTest });

        if (created.created && created.code) {
            saveSlipToRegistry(created.code, {
                bookmaker: dest.id,
                sourceCode: cleanSource,
                fromBookmaker: source.id,
                selections
            });
        }

        const conversionMode = created.created ? 'live_created' : 'extracted_only';
        const message = created.created
            ? `Extracted ${selections.length} live leg(s) from ${source.name} and created real ${dest.name} booking code ${created.code}.`
            : `Extracted ${selections.length} real leg(s) from ${source.name} and translated markets for ${dest.name}. Auto-creating a live ${dest.name} share code was unavailable (${created.reason || 'blocked'}) — load these legs manually on ${dest.name}.`;

        return {
            status: created.created ? 'converted' : 'extracted_only',
            conversionMode,
            liveExtracted: true,
            liveCreated: Boolean(created.created),
            creationReason: created.created ? null : (created.reason || 'unavailable'),
            proxyUsed: Boolean(extracted.proxyUsed || created.proxyUsed),
            sourceCode: cleanSource,
            convertedCode: created.created ? created.code : null,
            from: source.id,
            fromName: source.name,
            to: dest.id,
            toName: dest.name,
            directUrl: created.created ? created.directUrl : null,
            selections,
            totalSelections: selections.length,
            combinedOdds: totalOdds,
            message,
            norraAiPrediction: {
                status: 'ready',
                botName: 'Norra AI Prediction Bot',
                redirectUrl: 'https://t.me/NorraPredictionBot',
                aiUrl: 'https://mynorra.xyz',
                message: 'Ask Norra AI for algorithmic betting predictions, banker accumulators, and expected goals analysis.'
            },
            timestamp: new Date().toISOString()
        };
    }
}

module.exports = new BookingHookService();
module.exports.parseSportyStylePayload = parseSportyStylePayload;
module.exports.parseBet9jaPayload = parseBet9jaPayload;
module.exports.parseBetB2bPayload = parseBetB2bPayload;
module.exports.translateMarketForBookmaker = translateMarketForBookmaker;
module.exports.resolveSelectionsForTargetBookmaker = resolveSelectionsForTargetBookmaker;
