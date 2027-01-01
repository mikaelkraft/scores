/**
 * Norra AI Soccer Live Telemetry & Scoreboard Synchronization Service
 * 
 * Ingests multi-date match schedules, real-time scores, standings,
 * club rosters and crests across the top 7 world leagues into MongoDB Atlas.
 */

const https = require('https');
const zlib = require('zlib');
const mongoose = require('mongoose');
const SoccerLeague = require('../models/soccerLeague');
const SoccerClub = require('../models/soccerClub');
const SoccerMatch = require('../models/soccerMatch');
const SoccerMatchEvent = require('../models/soccerMatchEvent');
const SoccerStanding = require('../models/soccerStanding');
const SoccerSyncState = require('../models/soccerSyncState');
const { synthesizeMatchTelemetry } = require('./soccerSerializer');
const dailyBoardCache = require('./dailyBoardCache');


/** Canonical country labels for UI flags/grouping (Turkey not Türkiye, Ivory Coast not Côte d'Ivoire, etc.) */
function normalizeCountryName(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const key = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const map = {
        'turkey': 'Turkey', 'turkiye': 'Turkey', 'türkiye': 'Turkey', 'turkiye cumhuriyeti': 'Turkey',
        'ivory coast': 'Ivory Coast', "cote d'ivoire": 'Ivory Coast', "cote divoire": 'Ivory Coast',
        'cote d ivoire': 'Ivory Coast', 'côte d\'ivoire': 'Ivory Coast', 'côte d’ivoire': 'Ivory Coast',
        'civ': 'Ivory Coast',
        'united states': 'United States', 'usa': 'United States', 'us': 'United States',
        'korea republic': 'South Korea', 'republic of korea': 'South Korea', 'korea': 'South Korea',
        'czech republic': 'Czech Republic', 'czechia': 'Czech Republic',
        'russia': 'Russia', 'russian federation': 'Russia',
        'hong kong': 'Hong Kong', 'hong kong, china': 'Hong Kong',
        'bosnia and herzegovina': 'Bosnia and Herzegovina', 'bosnia-herzegovina': 'Bosnia and Herzegovina', 'bosnia': 'Bosnia and Herzegovina',
        'north macedonia': 'North Macedonia', 'macedonia': 'North Macedonia',
        'uae': 'UAE', 'united arab emirates': 'UAE',
        'dr congo': 'DR Congo', 'congo dr': 'DR Congo', 'democratic republic of the congo': 'DR Congo',
        'congo': 'Congo', 'republic of the congo': 'Congo',
        'england': 'England', 'scotland': 'Scotland', 'wales': 'Wales', 'northern ireland': 'Northern Ireland',
        'holland': 'Netherlands', 'the netherlands': 'Netherlands',
        'vietnam': 'Vietnam', 'viet nam': 'Vietnam',
        'nigeria': 'Nigeria', 'niger': 'Niger'
    };
    if (map[key]) return map[key];
    // Title-case fallback for unknown labels
    return s.replace(/\w+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

const TARGET_LEAGUES = [
    { slug: 'eng.1', name: 'English Premier League', abbreviation: 'Premier League', country: 'England', kind: 'club', sort_order: 1, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/23.png' },
    { slug: 'esp.1', name: 'Spanish La Liga', abbreviation: 'La Liga', country: 'Spain', kind: 'club', sort_order: 2, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/15.png' },
    { slug: 'uefa.champions', name: 'UEFA Champions League', abbreviation: 'Champions League', country: 'International', kind: 'club', sort_order: 3, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2.png' },
    { slug: 'ita.1', name: 'Italian Serie A', abbreviation: 'Serie A', country: 'Italy', kind: 'club', sort_order: 4, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/12.png' },
    { slug: 'ger.1', name: 'German Bundesliga', abbreviation: 'Bundesliga', country: 'Germany', kind: 'club', sort_order: 5, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/10.png' },
    { slug: 'fra.1', name: 'French Ligue 1', abbreviation: 'Ligue 1', country: 'France', kind: 'club', sort_order: 6, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/9.png' },
    { slug: 'uefa.europa', name: 'UEFA Europa League', abbreviation: 'Europa League', country: 'International', kind: 'club', sort_order: 7, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2054.png' },
    { slug: 'uefa.europa.conf', name: 'UEFA Conference League', abbreviation: 'Conference League', country: 'International', kind: 'club', sort_order: 8, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/20420.png' },
    { slug: 'ned.1', name: 'Dutch Eredivisie', abbreviation: 'Eredivisie', country: 'Netherlands', kind: 'club', sort_order: 9, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/11.png' },
    { slug: 'ned.2', name: 'Keuken Kampioen Divisie', abbreviation: 'Eerste Divisie', country: 'Netherlands', kind: 'club', sort_order: 55 },
    { slug: 'por.1', name: 'Portuguese Primeira Liga', abbreviation: 'Primeira Liga', country: 'Portugal', kind: 'club', sort_order: 10, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/14.png' },
    { slug: 'eng.2', name: 'EFL Championship', abbreviation: 'Championship', country: 'England', kind: 'club', sort_order: 11, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/24.png' },
    { slug: 'esp.2', name: 'Spanish Segunda División', abbreviation: 'La Liga 2', country: 'Spain', kind: 'club', sort_order: 12, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/16.png' },
    { slug: 'ita.2', name: 'Italian Serie B', abbreviation: 'Serie B', country: 'Italy', kind: 'club', sort_order: 13, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/13.png' },
    { slug: 'ger.2', name: 'German 2. Bundesliga', abbreviation: '2. Bundesliga', country: 'Germany', kind: 'club', sort_order: 14, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/255.png' },
    { slug: 'fra.2', name: 'French Ligue 2', abbreviation: 'Ligue 2', country: 'France', kind: 'club', sort_order: 15, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/17.png' },
    { slug: 'bel.1', name: 'Belgian Pro League', abbreviation: 'Pro League', country: 'Belgium', kind: 'club', sort_order: 16, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/62.png' },
    { slug: 'tur.1', name: 'Turkish Süper Lig', abbreviation: 'Süper Lig', country: 'Turkey', kind: 'club', sort_order: 17, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/18.png' },
    { slug: 'sco.1', name: 'Scottish Premiership', abbreviation: 'Premiership', country: 'Scotland', kind: 'club', sort_order: 18, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/45.png' },
    { slug: 'usa.1', name: 'Major League Soccer', abbreviation: 'MLS', country: 'United States', kind: 'club', sort_order: 19, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/19.png' },
    { slug: 'ksa.1', name: 'Saudi Pro League', abbreviation: 'Saudi League', country: 'Saudi Arabia', kind: 'club', sort_order: 20, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2157.png' },
    { slug: 'ksa.2', name: 'Saudi First Division (Yelo League)', abbreviation: 'Saudi Div 1', country: 'Saudi Arabia', kind: 'club', sort_order: 21, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2157.png' },
    { slug: 'bra.1', name: 'Brasileirão Série A', abbreviation: 'Brasileirão', country: 'Brazil', kind: 'club', sort_order: 21, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/85.png' },
    { slug: 'arg.1', name: 'Argentine Primera División', abbreviation: 'Liga Profesional', country: 'Argentina', kind: 'club', sort_order: 22, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/1.png' },
    { slug: 'mex.1', name: 'Liga MX', abbreviation: 'Liga MX', country: 'Mexico', kind: 'club', sort_order: 23, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/22.png' },
    { slug: 'conmebol.libertadores', name: 'Copa Libertadores', abbreviation: 'Libertadores', country: 'South America', kind: 'club', sort_order: 24, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2056.png' },
    { slug: 'conmebol.sudamericana', name: 'Copa Sudamericana', abbreviation: 'Sudamericana', country: 'South America', kind: 'club', sort_order: 25, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2057.png' },
    { slug: 'uefa.nations', name: 'UEFA Nations League', abbreviation: 'Nations League', country: 'International', kind: 'international', sort_order: 26, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2059.png' },
    { slug: 'eng.fa', name: 'English FA Cup', abbreviation: 'FA Cup', country: 'England', kind: 'club', sort_order: 27, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/21.png' },
    { slug: 'eng.league_cup', name: 'English Carabao Cup', abbreviation: 'EFL Cup', country: 'England', kind: 'club', sort_order: 28, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/22.png' },
    { slug: 'esp.copa_del_rey', name: 'Copa del Rey', abbreviation: 'Copa del Rey', country: 'Spain', kind: 'club', sort_order: 29, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/80.png' },
    { slug: 'ita.coppa_italia', name: 'Coppa Italia', abbreviation: 'Coppa Italia', country: 'Italy', kind: 'club', sort_order: 30, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2064.png' },
    { slug: 'ger.dfb_pokal', name: 'German Cup', abbreviation: 'DFB-Pokal', country: 'Germany', kind: 'club', sort_order: 31, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2063.png' },
    { slug: 'fra.coupe_de_france', name: 'Coupe de France', abbreviation: 'Coupe de France', country: 'France', kind: 'club', sort_order: 32, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/275.png' },
    { slug: 'aut.1', name: 'Austrian Bundesliga', abbreviation: 'Austrian Bundesliga', country: 'Austria', kind: 'club', sort_order: 33 },
    { slug: 'sui.1', name: 'Swiss Super League', abbreviation: 'Swiss Super League', country: 'Switzerland', kind: 'club', sort_order: 34 },
    { slug: 'den.1', name: 'Danish Superliga', abbreviation: 'Superliga', country: 'Denmark', kind: 'club', sort_order: 35 },
    { slug: 'gre.1', name: 'Super League Greece', abbreviation: 'Super League', country: 'Greece', kind: 'club', sort_order: 36 },
    { slug: 'swe.1', name: 'Swedish Allsvenskan', abbreviation: 'Allsvenskan', country: 'Sweden', kind: 'club', sort_order: 37 },
    { slug: 'nor.1', name: 'Norwegian Eliteserien', abbreviation: 'Eliteserien', country: 'Norway', kind: 'club', sort_order: 38 },
    { slug: 'jpn.1', name: 'Japanese J1 League', abbreviation: 'J1 League', country: 'Japan', kind: 'club', sort_order: 39 },
    { slug: 'aus.1', name: 'Australian A-League', abbreviation: 'A-League', country: 'Australia', kind: 'club', sort_order: 40 },
    { slug: 'kor.1', name: 'South Korean K League 1', abbreviation: 'K League 1', country: 'South Korea', kind: 'club', sort_order: 41 },
    { slug: 'kor.2', name: 'South Korean K League 2', abbreviation: 'K League 2', country: 'South Korea', kind: 'club', sort_order: 42 },
    { slug: 'kor.cup', name: 'Korean FA Cup', abbreviation: 'Korea Cup', country: 'South Korea', kind: 'cup', sort_order: 43 },
    { slug: 'chn.1', name: 'Chinese Super League', abbreviation: 'CSL', country: 'China', kind: 'club', sort_order: 44 },
    { slug: 'chn.2', name: 'China League One', abbreviation: 'China L1', country: 'China', kind: 'club', sort_order: 45 },
    { slug: 'chn.cup', name: 'Chinese FA Cup', abbreviation: 'Chinese FA Cup', country: 'China', kind: 'cup', sort_order: 46, logo: 'https://flagcdn.com/w80/cn.png' },
    { slug: 'eng.trophy', name: 'EFL Trophy', abbreviation: 'EFL Trophy', country: 'England', kind: 'cup', sort_order: 47 },
    { slug: 'fin.1', name: 'Finnish Veikkausliiga', abbreviation: 'Veikkausliiga', country: 'Finland', kind: 'club', sort_order: 48 },
    { slug: 'concacaf.champions', name: 'CONCACAF Champions Cup', abbreviation: 'Champions Cup', country: 'International', kind: 'club', sort_order: 43 },
    { slug: 'concacaf.nations', name: 'CONCACAF Nations League', abbreviation: 'Nations League', country: 'International', kind: 'international', sort_order: 44, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2060.png' },
    { slug: 'caf.champions', name: 'CAF Champions League', abbreviation: 'CAF Champions', country: 'International', kind: 'club', sort_order: 44 },
    { slug: 'afc.champions', name: 'AFC Champions League Elite', abbreviation: 'AFC Champions', country: 'International', kind: 'club', sort_order: 45 },
    { slug: 'fifa.cwc', name: 'FIFA Club World Cup', abbreviation: 'Club World Cup', country: 'International', kind: 'club', sort_order: 46 },
    { slug: 'uefa.super_cup', name: 'UEFA Super Cup', abbreviation: 'Super Cup', country: 'International', kind: 'club', sort_order: 47 },
    { slug: 'conmebol.recopa', name: 'CONMEBOL Recopa', abbreviation: 'Recopa', country: 'International', kind: 'club', sort_order: 48 },
    { slug: 'eng.w.1', name: 'Women\'s Super League', abbreviation: 'WSL', country: 'England', kind: 'club', sort_order: 49 },
    { slug: 'eng.w.2', name: 'Women\'s Championship', abbreviation: 'Championship W', country: 'England', kind: 'club', sort_order: 50 },
    { slug: 'usa.w.1', name: 'National Women\'s Soccer League', abbreviation: 'NWSL', country: 'United States', kind: 'club', sort_order: 51 },
    { slug: 'usa.usl.1', name: 'USL Championship', abbreviation: 'USL Championship', country: 'United States', kind: 'club', sort_order: 51 },
    { slug: 'usa.open', name: 'U.S. Open Cup', abbreviation: 'US Open Cup', country: 'United States', kind: 'cup', sort_order: 52 },
    { slug: 'caf.confed', name: 'CAF Confederation Cup', abbreviation: 'CAF Confed Cup', country: 'Africa', kind: 'club', sort_order: 53 },
    { slug: 'caf.nations', name: 'Africa Cup of Nations', abbreviation: 'AFCON', country: 'International', kind: 'international', sort_order: 54 },
    { slug: 'rsa.1', name: 'South African Premiership', abbreviation: 'PSL', country: 'South Africa', kind: 'club', sort_order: 55 },
    { slug: 'egy.1', name: 'Egyptian Premier League', abbreviation: 'Egyptian PL', country: 'Egypt', kind: 'club', sort_order: 56 },
    { slug: 'egy.2', name: 'Egyptian Division 2', abbreviation: 'Egypt Div 2', country: 'Egypt', kind: 'club', sort_order: 57 },
    { slug: 'mar.1', name: 'Moroccan Botola Pro', abbreviation: 'Botola Pro', country: 'Morocco', kind: 'club', sort_order: 57 },
    { slug: 'nga.1', name: 'Nigeria Premier Football League', abbreviation: 'NPFL', country: 'Nigeria', kind: 'club', sort_order: 58, logo: 'https://flagcdn.com/w80/ng.png' },
    { slug: 'eng.3', name: 'EFL League One', abbreviation: 'League One', country: 'England', kind: 'club', sort_order: 59 },
    { slug: 'eng.4', name: 'EFL League Two', abbreviation: 'League Two', country: 'England', kind: 'club', sort_order: 60 },
    { slug: 'col.1', name: 'Colombian Primera A', abbreviation: 'Liga BetPlay', country: 'Colombia', kind: 'club', sort_order: 61 },
    { slug: 'mex.2', name: 'Liga de Expansión MX', abbreviation: 'Expansión MX', country: 'Mexico', kind: 'club', sort_order: 62 },
    { slug: 'bra.2', name: 'Brasileirão Série B', abbreviation: 'Série B', country: 'Brazil', kind: 'club', sort_order: 63 },
    { slug: 'arg.copa', name: 'Copa Argentina', abbreviation: 'Copa Argentina', country: 'Argentina', kind: 'cup', sort_order: 64 },
    { slug: 'bol.copa', name: 'Copa Bolivia', abbreviation: 'Copa Bolivia', country: 'Bolivia', kind: 'cup', sort_order: 65 },
    { slug: 'uefa.youth', name: 'UEFA Youth League', abbreviation: 'Youth League', country: 'Europe', kind: 'club', sort_order: 66 },
    { slug: 'fifa.u20', name: 'FIFA U-20 World Cup', abbreviation: 'U20 World Cup', country: 'International', kind: 'international', sort_order: 67 },
    { slug: 'fifa.u17', name: 'FIFA U-17 World Cup', abbreviation: 'U17 World Cup', country: 'International', kind: 'international', sort_order: 68 },
    { slug: 'conmebol.u20', name: 'U-20 Copa Libertadores', abbreviation: 'Libertadores U20', country: 'South America', kind: 'club', sort_order: 69 },
    { slug: 'club.friendly', name: 'Club Friendlies', abbreviation: 'Friendlies', country: 'International', kind: 'club', sort_order: 70 },
    { slug: 'idn.1', name: 'Indonesian Super League', abbreviation: 'Liga 1', country: 'Indonesia', kind: 'club', sort_order: 68 },
    { slug: 'tha.1', name: 'Thai League 1', abbreviation: 'Thai League 1', country: 'Thailand', kind: 'club', sort_order: 69 },
    { slug: 'mys.1', name: 'Malaysian Super League', abbreviation: 'Super League', country: 'Malaysia', kind: 'club', sort_order: 70 },
    { slug: 'sgp.1', name: 'Singapore Premier League', abbreviation: 'SPL', country: 'Singapore', kind: 'club', sort_order: 71 },
    { slug: 'ken.1', name: 'Kenyan Premier League', abbreviation: 'FKF Premier', country: 'Kenya', kind: 'club', sort_order: 72 },
    { slug: 'gha.1', name: 'Ghana Premier League', abbreviation: 'Ghana Premier', country: 'Ghana', kind: 'club', sort_order: 73 },
    { slug: 'uga.1', name: 'Uganda Premier League', abbreviation: 'Uganda Premier', country: 'Uganda', kind: 'club', sort_order: 74 },
    { slug: 'uga.cup', name: 'Uganda Cup', abbreviation: 'Uganda Cup', country: 'Uganda', kind: 'cup', sort_order: 75 },
    { slug: 'ind.1', name: 'Indian Super League', abbreviation: 'ISL', country: 'India', kind: 'club', sort_order: 75 },
    { slug: 'ind.2', name: 'Indian I-League', abbreviation: 'I-League', country: 'India', kind: 'club', sort_order: 76 },
    { slug: 'afc.cup', name: 'AFC Champions League Two', abbreviation: 'ACL Two', country: 'International', kind: 'club', sort_order: 77 },
    { slug: 'per.1', name: 'Peruvian Liga 1', abbreviation: 'Liga 1 Peru', country: 'Peru', kind: 'club', sort_order: 78 },
    { slug: 'bol.1', name: 'Bolivian Liga Profesional', abbreviation: 'Liga Bolivia', country: 'Bolivia', kind: 'club', sort_order: 79 },
    { slug: 'ecu.1', name: 'LigaPro Ecuador', abbreviation: 'LigaPro', country: 'Ecuador', kind: 'club', sort_order: 80 },
    { slug: 'par.1', name: 'Paraguayan Primera División', abbreviation: 'División de Honor', country: 'Paraguay', kind: 'club', sort_order: 81 },
    { slug: 'ven.1', name: 'Venezuelan Primera División', abbreviation: 'Liga FUTVE', country: 'Venezuela', kind: 'club', sort_order: 82 },
    { slug: 'uru.1', name: 'Liga AUF Uruguaya', abbreviation: 'Primera Uruguay', country: 'Uruguay', kind: 'club', sort_order: 83 },
    { slug: 'crc.1', name: 'Costa Rican Primera División', abbreviation: 'Primera Costa Rica', country: 'Costa Rica', kind: 'club', sort_order: 84 },
    { slug: 'crc.w.1', name: 'Costa Rica Liga Femenina (Women)', abbreviation: 'Liga Fem CRC', country: 'Costa Rica', kind: 'club', sort_order: 84 },
    { slug: 'hon.1', name: 'Honduran Liga Nacional', abbreviation: 'Liga Betcris', country: 'Honduras', kind: 'club', sort_order: 85 },
    { slug: 'gua.1', name: 'Guatemalan Liga Nacional', abbreviation: 'Liga Mayor', country: 'Guatemala', kind: 'club', sort_order: 86 },
    { slug: 'slv.1', name: 'Primera División de El Salvador', abbreviation: 'Primera El Sal', country: 'El Salvador', kind: 'club', sort_order: 87, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/slv.1.png' },
    { slug: 'intl.friendly', name: 'International Friendlies', abbreviation: 'Intl Friendlies', country: 'International', kind: 'international', sort_order: 88, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/friendly.png' },
    { slug: 'vie.1', name: 'Vietnamese V.League 1', abbreviation: 'V.League 1', country: 'Vietnam', kind: 'club', sort_order: 89 },
    { slug: 'irn.1', name: 'Persian Gulf Pro League', abbreviation: 'Pro League', country: 'Iran', kind: 'club', sort_order: 88 },
    { slug: 'uae.1', name: 'UAE President\'s Cup', abbreviation: 'President\'s Cup', country: 'United Arab Emirates', kind: 'cup', sort_order: 89 },
    { slug: 'uae.u21', name: 'UAE U21 Cup', abbreviation: 'UAE U21 Cup', country: 'United Arab Emirates', kind: 'cup', sort_order: 90 },
    { slug: 'uzb.1', name: 'Uzbekistan Super League', abbreviation: 'Superliga', country: 'Uzbekistan', kind: 'club', sort_order: 90 },
    { slug: 'rou.2', name: 'Romanian Liga II', abbreviation: 'Liga II', country: 'Romania', kind: 'club', sort_order: 91 },
    { slug: 'mne.1', name: 'Montenegrin First League', abbreviation: '1. CFL', country: 'Montenegro', kind: 'club', sort_order: 92 },
    { slug: 'qat.1', name: 'Qatar Stars League', abbreviation: 'Stars League', country: 'Qatar', kind: 'club', sort_order: 93 },
    { slug: 'irq.1', name: 'Iraq Stars League', abbreviation: 'Stars League', country: 'Iraq', kind: 'club', sort_order: 94 },
    { slug: 'jor.1', name: 'Jordanian Pro League', abbreviation: 'Pro League', country: 'Jordan', kind: 'club', sort_order: 95 },
    { slug: 'bhr.1', name: 'Bahraini Premier League', abbreviation: 'Premier League', country: 'Bahrain', kind: 'club', sort_order: 96 },
    { slug: 'isl.1', name: 'Icelandic Besta deild', abbreviation: 'Besta deild', country: 'Iceland', kind: 'club', sort_order: 97 },
    { slug: 'cyp.1', name: 'Cyprus 1st Division', abbreviation: 'Cyprus 1st Div', country: 'Cyprus', kind: 'club', sort_order: 97 },
    { slug: 'esp.w.1', name: 'Liga F (Women)', abbreviation: 'Liga F', country: 'Spain', kind: 'club', sort_order: 98 },
    { slug: 'ger.w.1', name: 'Frauen-Bundesliga (Women)', abbreviation: 'Frauen-BL', country: 'Germany', kind: 'club', sort_order: 99 },
    { slug: 'fra.w.1', name: 'Première Ligue (Women)', abbreviation: 'D1 Arkema', country: 'France', kind: 'club', sort_order: 100 },
    { slug: 'ita.w.1', name: 'Serie A Femminile (Women)', abbreviation: 'Serie A Fem', country: 'Italy', kind: 'club', sort_order: 101 },
    { slug: 'uefa.w.champions', name: 'UEFA Women\'s Champions League', abbreviation: 'UWCL', country: 'International', kind: 'club', sort_order: 102 },
    { slug: 'eng.w.cup', name: 'WSL Players Cup (Women)', abbreviation: 'WSL Cup', country: 'England', kind: 'cup', sort_order: 103 },
    { slug: 'eng.w.fa', name: 'Women\'s FA Cup', abbreviation: 'Women\'s FA Cup', country: 'England', kind: 'cup', sort_order: 104 },
    { slug: 'aus.w.1', name: 'A-League Women', abbreviation: 'A-League W', country: 'Australia', kind: 'club', sort_order: 105 },
    { slug: 'mex.w.1', name: 'Liga MX Femenil (Women)', abbreviation: 'Liga MX Fem', country: 'Mexico', kind: 'club', sort_order: 106 },
    { slug: 'jpn.w.1', name: "Japan Women's WE League", abbreviation: 'WE League', country: 'Japan', kind: 'club', sort_order: 107 },
    { slug: 'sui.w.1', name: 'Swiss Women\'s Super League', abbreviation: 'Swiss WSL', country: 'Switzerland', kind: 'club', sort_order: 107 },
    { slug: 'bel.w.1', name: 'Belgian Super League Women', abbreviation: 'Super League W', country: 'Belgium', kind: 'club', sort_order: 108 },
    { slug: 'sco.w.1', name: 'Scottish Women\'s Premier League', abbreviation: 'SWPL', country: 'Scotland', kind: 'club', sort_order: 109 },
    { slug: 'bra.w.1', name: 'Brasileirão Feminino (Women)', abbreviation: 'Brasileirão Fem', country: 'Brazil', kind: 'club', sort_order: 110 },
    { slug: 'usa.w.usl', name: 'USL Super League (Women)', abbreviation: 'USL Super League', country: 'United States', kind: 'club', sort_order: 110 },
    { slug: 'w.international', name: 'Women\'s International Football', abbreviation: 'Women Intl', country: 'International', kind: 'international', sort_order: 111 },
    { slug: 'eng.u21', name: 'Premier League 2', abbreviation: 'PL2 / U21', country: 'England', kind: 'club', sort_order: 112 },
    { slug: 'eng.5', name: 'National League', abbreviation: 'National League', country: 'England', kind: 'club', sort_order: 104 },
    { slug: 'eng.northern', name: 'Northern Premier League', abbreviation: 'Northern PL', country: 'England', kind: 'club', sort_order: 105 },
    { slug: 'eng.southern', name: 'Southern Premier League', abbreviation: 'Southern PL', country: 'England', kind: 'club', sort_order: 106 },
    { slug: 'eng.isthmian', name: 'Isthmian Premier League', abbreviation: 'Isthmian PL', country: 'England', kind: 'club', sort_order: 107 },
    { slug: 'can.1', name: 'Canadian Premier League', abbreviation: 'CPL', country: 'Canada', kind: 'club', sort_order: 108 },
    { slug: 'kwt.1', name: 'Kuwait Premier League', abbreviation: 'Kuwait PL', country: 'Kuwait', kind: 'club', sort_order: 109 },
    { slug: 'rus.1', name: 'Russian Premier League', abbreviation: 'Russian PL', country: 'Russia', kind: 'club', sort_order: 110 },
    { slug: 'ukr.1', name: 'Ukrainian Premier League', abbreviation: 'Ukrainian PL', country: 'Ukraine', kind: 'club', sort_order: 111 },
    { slug: 'nzl.1', name: 'New Zealand National League', abbreviation: 'NZ National', country: 'New Zealand', kind: 'club', sort_order: 112 },
    { slug: 'tza.1', name: 'Tanzanian Premier League', abbreviation: 'NBC Premier League', country: 'Tanzania', kind: 'club', sort_order: 113 },
    { slug: 'tza.cup', name: 'Tanzania Federation Cup', abbreviation: 'FA Cup TZA', country: 'Tanzania', kind: 'cup', sort_order: 113 },
    { slug: 'egy.w.1', name: "Egyptian Women's Premier League", abbreviation: 'Egypt W', country: 'Egypt', kind: 'club', sort_order: 111 },
    { slug: 'zmb.1', name: 'Zambian Super League', abbreviation: 'Zambia SL', country: 'Zambia', kind: 'club', sort_order: 114 },
    { slug: 'zwe.1', name: 'Zimbabwe Premier Soccer League', abbreviation: 'Zimbabwe PSL', country: 'Zimbabwe', kind: 'club', sort_order: 115 },
    { slug: 'eth.1', name: 'Ethiopian Premier League', abbreviation: 'Ethiopian PL', country: 'Ethiopia', kind: 'club', sort_order: 116 },
    { slug: 'eth.w.1', name: "Ethiopian Women's League", abbreviation: 'Ethiopia W', country: 'Ethiopia', kind: 'club', sort_order: 116 },
    { slug: 'rwa.1', name: 'Rwanda Premier League', abbreviation: 'Rwanda PL', country: 'Rwanda', kind: 'club', sort_order: 117 },
    { slug: 'rwa.cup', name: 'Rwanda Peace Cup', abbreviation: 'Peace Cup', country: 'Rwanda', kind: 'cup', sort_order: 117 },
    { slug: 'cod.1', name: 'DR Congo Linafoot', abbreviation: 'Linafoot', country: 'DR Congo', kind: 'club', sort_order: 118 },
    { slug: 'cmr.1', name: 'Cameroon Elite One', abbreviation: 'Elite One', country: 'Cameroon', kind: 'club', sort_order: 119 },
    { slug: 'civ.1', name: 'Ivory Coast Ligue 1', abbreviation: 'Ligue 1 CIV', country: 'Ivory Coast', kind: 'club', sort_order: 120 },
    { slug: 'dza.1', name: 'Algerian Ligue 1', abbreviation: 'Ligue 1 Algeria', country: 'Algeria', kind: 'club', sort_order: 121 },
    { slug: 'dza.w.1', name: "Algerian Women's League", abbreviation: 'Algeria W', country: 'Algeria', kind: 'club', sort_order: 121 },
    { slug: 'tun.1', name: 'Tunisian Ligue Professionnelle 1', abbreviation: 'Ligue 1 Tunisia', country: 'Tunisia', kind: 'club', sort_order: 122 },
    { slug: 'sdn.1', name: 'Sudan Premier League', abbreviation: 'Sudan PL', country: 'Sudan', kind: 'club', sort_order: 123 },
    { slug: 'ago.1', name: 'Angola Girabola', abbreviation: 'Girabola', country: 'Angola', kind: 'club', sort_order: 124 },
    { slug: 'bwa.1', name: 'Botswana Premier League', abbreviation: 'Botswana PL', country: 'Botswana', kind: 'club', sort_order: 125 },
    { slug: 'mwi.1', name: 'Malawi Super League', abbreviation: 'Malawi SL', country: 'Malawi', kind: 'club', sort_order: 126 },
    { slug: 'jam.1', name: 'Jamaica Premier League', abbreviation: 'Jamaica PL', country: 'Jamaica', kind: 'club', sort_order: 127 },
    { slug: 'lby.1', name: 'Libyan Premier League', abbreviation: 'Libya PL', country: 'Libya', kind: 'club', sort_order: 128 },
    { slug: 'isr.1', name: 'Israeli Premier League', abbreviation: 'Israeli PL', country: 'Israel', kind: 'club', sort_order: 129 },
    { slug: 'aze.1', name: 'Azerbaijan Premier League', abbreviation: 'Azerbaijan PL', country: 'Azerbaijan', kind: 'club', sort_order: 130 },
    { slug: 'blr.1', name: 'Belarusian Premier League', abbreviation: 'Belarus PL', country: 'Belarus', kind: 'club', sort_order: 131 },
    { slug: 'arm.1', name: 'Armenian Premier League', abbreviation: 'Armenia PL', country: 'Armenia', kind: 'club', sort_order: 132 },
    { slug: 'bih.1', name: 'Bosnian Premier League', abbreviation: 'Premijer Liga BiH', country: 'Bosnia and Herzegovina', kind: 'club', sort_order: 133 },
    { slug: 'nir.1', name: 'NIFL Premiership', abbreviation: 'NIFL Premiership', country: 'Northern Ireland', kind: 'club', sort_order: 134 },
    { slug: 'nir.2', name: 'NIFL Championship', abbreviation: 'NIFL Championship', country: 'Northern Ireland', kind: 'club', sort_order: 135 },
    { slug: 'wal.1', name: 'Cymru Premier', abbreviation: 'Cymru Premier', country: 'Wales', kind: 'club', sort_order: 135 },
    { slug: 'irl.1', name: 'League of Ireland Premier Division', abbreviation: 'LOI Premier', country: 'Ireland', kind: 'club', sort_order: 136 },
    { slug: 'hkg.1', name: 'Hong Kong Premier League', abbreviation: 'HKPL', country: 'Hong Kong', kind: 'club', sort_order: 137 },
    { slug: 'bgd.1', name: 'Bangladesh Premier League', abbreviation: 'BPL', country: 'Bangladesh', kind: 'club', sort_order: 138 },
    { slug: 'mlt.1', name: 'Maltese Premier League', abbreviation: 'Malta PL', country: 'Malta', kind: 'club', sort_order: 139 },
    { slug: 'kaz.1', name: 'Kazakhstan Premier League', abbreviation: 'KPL', country: 'Kazakhstan', kind: 'club', sort_order: 140 },
    { slug: 'por.2', name: 'Liga Portugal 2', abbreviation: 'Liga 2', country: 'Portugal', kind: 'club', sort_order: 141 },
    { slug: 'ecu.2', name: 'LigaPro Serie B', abbreviation: 'Serie B', country: 'Ecuador', kind: 'club', sort_order: 142 },
    { slug: 'ben.1', name: 'Benin Ligue 1', abbreviation: 'Benin L1', country: 'Benin', kind: 'club', sort_order: 143 },
    { slug: 'bfa.1', name: 'Burkina Faso Premier League', abbreviation: 'Burkina PL', country: 'Burkina Faso', kind: 'club', sort_order: 144 },
    { slug: 'sen.1', name: 'Senegal Ligue 1', abbreviation: 'Senegal L1', country: 'Senegal', kind: 'club', sort_order: 145 },
    { slug: 'mli.1', name: 'Mali Première Division', abbreviation: 'Mali L1', country: 'Mali', kind: 'club', sort_order: 146 },
    { slug: 'gin.1', name: 'Guinea Ligue 1', abbreviation: 'Guinea L1', country: 'Guinea', kind: 'club', sort_order: 147 },
    { slug: 'sle.1', name: 'Sierra Leone Premier League', abbreviation: 'Sierra Leone PL', country: 'Sierra Leone', kind: 'club', sort_order: 147, logo: 'https://flagcdn.com/w80/sl.png' },
    { slug: 'twn.1', name: 'Taiwan Football Premier League', abbreviation: 'Taiwan PL', country: 'Taiwan', kind: 'club', sort_order: 148 },
    { slug: 'khm.1', name: 'Cambodian Premier League', abbreviation: 'Cambodian PL', country: 'Cambodia', kind: 'club', sort_order: 149 },
    { slug: 'mda.1', name: 'Moldovan Super Liga', abbreviation: 'Super Liga', country: 'Moldova', kind: 'club', sort_order: 149 },
    { slug: 'kvx.1', name: 'Kosovar Superliga', abbreviation: 'Superliga Kosovo', country: 'Kosovo', kind: 'club', sort_order: 150, logo: 'https://flagcdn.com/w80/xk.png' },
    { slug: 'tur.2', name: 'Turkish 1. Lig', abbreviation: '1. Lig', country: 'Turkey', kind: 'club', sort_order: 151, logo: 'https://flagcdn.com/w80/tr.png' },
    { slug: 'tur.3', name: 'Turkish 2. Lig', abbreviation: '2. Lig', country: 'Turkey', kind: 'club', sort_order: 152, logo: 'https://flagcdn.com/w80/tr.png' },
    { slug: 'tur.4', name: 'Turkish 3. Lig', abbreviation: '3. Lig', country: 'Turkey', kind: 'club', sort_order: 152, logo: 'https://flagcdn.com/w80/tr.png' },
    { slug: 'tur.cup', name: 'Turkish Cup (Türkiye Kupası)', abbreviation: 'Türkiye Kupası', country: 'Turkey', kind: 'cup', sort_order: 152, logo: 'https://flagcdn.com/w80/tr.png' },
    { slug: 'tur.super_cup', name: 'Turkish Super Cup', abbreviation: 'Süper Kupa', country: 'Turkey', kind: 'cup', sort_order: 152, logo: 'https://flagcdn.com/w80/tr.png' },
    { slug: 'aut.2', name: 'Austrian 2. Liga', abbreviation: '2. Liga', country: 'Austria', kind: 'club', sort_order: 153, logo: 'https://flagcdn.com/w80/at.png' },
    { slug: 'bih.2', name: 'Bosnian Prva Liga', abbreviation: 'Prva Liga', country: 'Bosnia and Herzegovina', kind: 'club', sort_order: 154, logo: 'https://flagcdn.com/w80/ba.png' },
    { slug: 'intl.u21', name: 'Under-21 International Friendlies', abbreviation: 'U21 Friendlies', country: 'International', kind: 'international', sort_order: 155, logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/friendly.png' },
    { slug: 'esp.3', name: 'Spanish Primera Federación', abbreviation: 'Primera RFEF', country: 'Spain', kind: 'club', sort_order: 156, logo: 'https://flagcdn.com/w80/es.png' },
    { slug: 'ger.3', name: 'German 3. Liga', abbreviation: '3. Liga', country: 'Germany', kind: 'club', sort_order: 157, logo: 'https://flagcdn.com/w80/de.png' },
    { slug: 'ita.u19', name: 'Campionato Primavera 1', abbreviation: 'Primavera 1', country: 'Italy', kind: 'club', sort_order: 158, logo: 'https://flagcdn.com/w80/it.png' },
    { slug: 'esp.u19', name: 'División de Honor Juvenil', abbreviation: 'División Honor', country: 'Spain', kind: 'club', sort_order: 159, logo: 'https://flagcdn.com/w80/es.png' },
    { slug: 'ger.u19', name: 'U19 DFB-Nachwuchsliga', abbreviation: 'U19 Bundesliga', country: 'Germany', kind: 'club', sort_order: 160, logo: 'https://flagcdn.com/w80/de.png' },
    { slug: 'fra.u19', name: 'Championnat National U19', abbreviation: 'National U19', country: 'France', kind: 'club', sort_order: 161, logo: 'https://flagcdn.com/w80/fr.png' },
    { slug: 'afc.saff', name: 'SAFF Championship', abbreviation: 'SAFF', country: 'Asia', kind: 'international', sort_order: 162, logo: 'https://flagcdn.com/w80/un.png' },
    { slug: 'srb.1', name: 'Serbian SuperLiga', abbreviation: 'SuperLiga', country: 'Serbia', kind: 'club', sort_order: 163, logo: 'https://flagcdn.com/w80/rs.png' },
    { slug: 'srb.lower', name: 'Serbian Prva Liga', abbreviation: 'Prva Liga', country: 'Serbia', kind: 'club', sort_order: 164, logo: 'https://flagcdn.com/w80/rs.png' },
    { slug: 'mex.lower', name: 'Liga Premier de México', abbreviation: 'Liga Premier', country: 'Mexico', kind: 'club', sort_order: 165, logo: 'https://flagcdn.com/w80/mx.png' },
    { slug: 'qat.2', name: 'Qatar Second Division', abbreviation: 'QSL 2', country: 'Qatar', kind: 'club', sort_order: 166 },
    { slug: 'qat.cup', name: 'Qatar Amir Cup', abbreviation: 'Amir Cup', country: 'Qatar', kind: 'cup', sort_order: 167 },
    { slug: 'bhr.2', name: 'Bahraini Second Division', abbreviation: 'Bahrain 2nd', country: 'Bahrain', kind: 'club', sort_order: 168 },
    { slug: 'bhr.cup', name: "Bahrain King's Cup", abbreviation: "King's Cup", country: 'Bahrain', kind: 'cup', sort_order: 169 },
    { slug: 'omn.1', name: 'Oman Professional League', abbreviation: 'Oman PL', country: 'Oman', kind: 'club', sort_order: 170 },
    { slug: 'lbn.1', name: 'Lebanese Premier League', abbreviation: 'Lebanon PL', country: 'Lebanon', kind: 'club', sort_order: 171 },
    { slug: 'geo.1', name: 'Georgian Erovnuli Liga', abbreviation: 'Erovnuli Liga', country: 'Georgia', kind: 'club', sort_order: 172 },
    { slug: 'hun.1', name: 'Hungarian NB I', abbreviation: 'NB I', country: 'Hungary', kind: 'club', sort_order: 173 },
    { slug: 'alb.1', name: 'Albanian Kategoria Superiore', abbreviation: 'Superiore', country: 'Albania', kind: 'club', sort_order: 174 },
    { slug: 'mkd.1', name: 'North Macedonian First League', abbreviation: '1. MFL', country: 'North Macedonia', kind: 'club', sort_order: 175 },
    { slug: 'svk.1', name: 'Slovak Niké Liga', abbreviation: 'Niké Liga', country: 'Slovakia', kind: 'club', sort_order: 176 },
    { slug: 'svn.1', name: 'Slovenian PrvaLiga', abbreviation: 'PrvaLiga', country: 'Slovenia', kind: 'club', sort_order: 177 },
    { slug: 'sco.2', name: 'Scottish Championship', abbreviation: 'Championship', country: 'Scotland', kind: 'club', sort_order: 178 },
    { slug: 'sco.3', name: 'Scottish League One', abbreviation: 'League One', country: 'Scotland', kind: 'club', sort_order: 179 },
    { slug: 'sco.4', name: 'Scottish League Two', abbreviation: 'League Two', country: 'Scotland', kind: 'club', sort_order: 180 },
    { slug: 'sco.cup', name: 'Scottish Cup', abbreviation: 'Scottish Cup', country: 'Scotland', kind: 'cup', sort_order: 181 },
    { slug: 'jpn.2', name: 'J2 League', abbreviation: 'J2 League', country: 'Japan', kind: 'club', sort_order: 182 },
    { slug: 'jpn.cup', name: "Japanese Emperor's Cup", abbreviation: "Emperor's Cup", country: 'Japan', kind: 'cup', sort_order: 183 },
    { slug: 'jpn.league_cup', name: 'J.League Cup', abbreviation: 'Levain Cup', country: 'Japan', kind: 'cup', sort_order: 184 },
    { slug: 'gre.2', name: 'Super League 2 Greece', abbreviation: 'Super League 2', country: 'Greece', kind: 'club', sort_order: 185 },
    { slug: 'gre.cup', name: 'Greek Cup', abbreviation: 'Greek Cup', country: 'Greece', kind: 'cup', sort_order: 186 },
    { slug: 'gre.u19', name: 'Greek Super League U19', abbreviation: 'Greece U19', country: 'Greece', kind: 'club', sort_order: 187 },
    { slug: 'pol.1', name: 'Polish Ekstraklasa', abbreviation: 'Ekstraklasa', country: 'Poland', kind: 'club', sort_order: 188 },
    { slug: 'cze.1', name: 'Czech Chance Liga', abbreviation: 'Czech Liga', country: 'Czech Republic', kind: 'club', sort_order: 189 },
    { slug: 'bul.1', name: 'Bulgarian First League', abbreviation: 'First League', country: 'Bulgaria', kind: 'club', sort_order: 190 },
    { slug: 'rou.1', name: 'Romanian SuperLiga', abbreviation: 'SuperLiga', country: 'Romania', kind: 'club', sort_order: 191 },
    { slug: 'cro.1', name: 'Croatian HNL', abbreviation: 'HNL', country: 'Croatia', kind: 'club', sort_order: 192 },
    { slug: 'lva.1', name: 'Latvian Virslīga', abbreviation: 'Virslīga', country: 'Latvia', kind: 'club', sort_order: 193 },
    { slug: 'ltu.1', name: 'Lithuanian A Lyga', abbreviation: 'A Lyga', country: 'Lithuania', kind: 'club', sort_order: 194 },
    { slug: 'est.1', name: 'Estonian Meistriliiga', abbreviation: 'Meistriliiga', country: 'Estonia', kind: 'club', sort_order: 195 },
    { slug: 'lux.1', name: 'Luxembourg National Division', abbreviation: 'BGL Ligue', country: 'Luxembourg', kind: 'club', sort_order: 196 },
    { slug: 'fro.1', name: 'Faroe Islands Betri Deildin', abbreviation: 'Betri Deildin', country: 'Faroe Islands', kind: 'club', sort_order: 197 },
    { slug: 'and.1', name: 'Andorran Primera Divisió', abbreviation: 'Primera Divisió', country: 'Andorra', kind: 'club', sort_order: 198 },
    { slug: 'smr.1', name: 'San Marino Campionato', abbreviation: 'Campionato', country: 'San Marino', kind: 'club', sort_order: 199 },
    { slug: 'gib.1', name: 'Gibraltar Football League', abbreviation: 'Gibraltar FL', country: 'Gibraltar', kind: 'club', sort_order: 200 },
    { slug: 'mmr.1', name: 'Myanmar National League', abbreviation: 'Myanmar NL', country: 'Myanmar', kind: 'club', sort_order: 201 },
    { slug: 'mmr.w.1', name: "Myanmar Women's League", abbreviation: 'Myanmar W', country: 'Myanmar', kind: 'club', sort_order: 201 },
    { slug: 'npl.1', name: 'Nepal Super League', abbreviation: 'Nepal SL', country: 'Nepal', kind: 'club', sort_order: 202 },
    { slug: 'mdv.1', name: 'Dhivehi Premier League', abbreviation: 'Maldives PL', country: 'Maldives', kind: 'club', sort_order: 203 },
    { slug: 'pan.1', name: 'Liga Panameña de Fútbol', abbreviation: 'LPF Panama', country: 'Panama', kind: 'club', sort_order: 204 },
    { slug: 'nic.1', name: 'Nicaraguan Liga Primera', abbreviation: 'Liga Primera', country: 'Nicaragua', kind: 'club', sort_order: 205 },
    { slug: 'tto.1', name: 'TT Premier Football League', abbreviation: 'TTPFL', country: 'Trinidad and Tobago', kind: 'club', sort_order: 206 },
    { slug: 'moz.1', name: 'Mozambique Moçambola', abbreviation: 'Moçambola', country: 'Mozambique', kind: 'club', sort_order: 207 },
    { slug: 'nam.1', name: 'Namibia Premiership', abbreviation: 'Namibia PL', country: 'Namibia', kind: 'club', sort_order: 208 }
];

const LIVESCORE_STAGE_TABLE_MAP = {
    // Big 5 + top European
    'eng.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/england/premier-league/1',
    'esp.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/spain/laliga/1',
    'ger.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/germany/bundesliga/1',
    'ita.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/italy/serie-a/1',
    'fra.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/france/ligue-1/1',
    'ned.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/holland/eredivisie/1',
    'por.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/portugal/primeira-liga/1',
    'tur.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/turkey/super-lig/1',
    'bel.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/belgium/jupiler-pro-league/1',
    'sco.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/scotland/premiership/1',
    'sui.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/switzerland/super-league/1',
    'aut.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/austria/bundesliga/1',
    // Americas / Asia / Middle East
    'bra.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/brazil/serie-a/1',
    'ksa.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/saudi-arabia/saudi-professional-league/1',
    'qat.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/qatar/qatar-stars-league/1',
    'bhr.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/bahrain/premier-league/1',
    'omn.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/oman/professional-league/1',
    'kwt.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/kuwait/premier-league/1',
    'jor.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/jordan/pro-league/1',
    'isr.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/israel/premier-league/1',
    'hun.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/hungary/nb-i/1',
    'kaz.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/kazakhstan/premier-league/1',
    'geo.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/georgia/erovnuli-liga/1',
    'bgd.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/bangladesh/premier-league/1',
    'twn.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/chinese-taipei/premier-league/1',
    'khm.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/cambodia/premier-league/1',
    // Africa
    'nga.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/nigeria/npfl/1',
    'gha.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/ghana/premier-league/1',
    'ken.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/kenya/premier-league/1',
    'tza.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/tanzania/premier-league/1',
    'rwa.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/rwanda/premier-league/1',
    'uga.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/uganda/premier-league/1',
    'egy.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/egypt/premier-league/1',
    'rsa.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/south-africa/premier-league/1',
    'mar.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/morocco/botola-pro/1',
    'kvx.1': 'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/kosovo/superliga/1'
};

// ESPN standings slug map (same slug works for most top leagues on site.api.espn.com)
const ESPN_STANDINGS_SLUGS = new Set([
    'eng.1','esp.1','ger.1','ita.1','fra.1','ned.1','por.1','tur.1','bel.1','sco.1',
    'bra.1','arg.1','mex.1','usa.1','nga.1','ksa.1','aut.1','sui.1','den.1','swe.1'
]);

const proxyManager = require('./proxyManager');

function fetchJson(url, timeoutOrOpts = 14000) {
    const opts = (timeoutOrOpts && typeof timeoutOrOpts === 'object') ? timeoutOrOpts : { timeoutMs: timeoutOrOpts };
    const isLsTelemetry = /prod-public-api\.livescore\.com\/v1\/api\/app\/(statistics|incidents|lineups|info)/i.test(String(url || ''));
    return proxyManager.fetchJson(url, {
        headers: {
            'User-Agent': 'NorraScores/2.1',
            'Accept-Encoding': 'gzip, deflate',
            ...(opts.headers || {})
        },
        timeoutMs: opts.timeoutMs || (isLsTelemetry ? 3800 : 14000),
        raceProxy: opts.raceProxy !== undefined ? Boolean(opts.raceProxy) : isLsTelemetry
    });
}

function formatDateToScoreboard(date = new Date()) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}${m}${d}`;
}

async function processEvents(events, slug, leagueDef, season, now) {
    let count = 0;
    if (!Array.isArray(events) || !events.length) return count;

    for (const ev of events) {
        const comp = ev.competitions?.[0];
        if (!comp) continue;

        const competitors = comp.competitors || [];
        const homeComp = competitors.find(c => c.homeAway === 'home') || competitors[0];
        const awayComp = competitors.find(c => c.homeAway === 'away') || competitors[1];

        if (!homeComp || !awayComp) continue;

        const homeTeam = homeComp.team || {};
        const awayTeam = awayComp.team || {};

        // Club Profiles Upsert
        if (homeTeam.id) {
            await SoccerClub.updateOne(
                { 'source.provider': 'upstream', 'source.club_id': String(homeTeam.id) },
                {
                    $set: {
                        slug: String(homeTeam.name || homeTeam.displayName || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                        name: homeTeam.name || homeTeam.displayName || 'Home Club',
                        display_name: homeTeam.displayName || homeTeam.name || 'Home Club',
                        short_display_name: homeTeam.shortDisplayName || homeTeam.abbreviation || '',
                        abbreviation: homeTeam.abbreviation || '',
                        country: leagueDef.country,
                        logo: homeTeam.logo || '',
                        color: homeTeam.color || '',
                        alternate_color: homeTeam.alternateColor || '',
                        active: true,
                        last_synced_at: now
                    },
                    $addToSet: { league_slugs: slug },
                    $setOnInsert: { created_at: now }
                },
                { upsert: true }
            );
        }

        if (awayTeam.id) {
            await SoccerClub.updateOne(
                { 'source.provider': 'upstream', 'source.club_id': String(awayTeam.id) },
                {
                    $set: {
                        slug: String(awayTeam.name || awayTeam.displayName || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                        name: awayTeam.name || awayTeam.displayName || 'Away Club',
                        display_name: awayTeam.displayName || awayTeam.name || 'Away Club',
                        short_display_name: awayTeam.shortDisplayName || awayTeam.abbreviation || '',
                        abbreviation: awayTeam.abbreviation || '',
                        country: leagueDef.country,
                        logo: awayTeam.logo || '',
                        color: awayTeam.color || '',
                        alternate_color: awayTeam.alternateColor || '',
                        active: true,
                        last_synced_at: now
                    },
                    $addToSet: { league_slugs: slug },
                    $setOnInsert: { created_at: now }
                },
                { upsert: true }
            );
        }

        const matchDate = new Date(ev.date || comp.date || now);
        const scoreboardDate = formatDateToScoreboard(matchDate);
        const statusType = ev.status?.type || {};
        const state = ['pre', 'in', 'post'].includes(statusType.state) ? statusType.state : 'pre';

        const homeScore = parseInt(homeComp.score, 10);
        const awayScore = parseInt(awayComp.score, 10);

        const matchDoc = {
            source: {
                provider: 'upstream',
                event_id: String(ev.id),
                competition_id: String(comp.id || ev.id),
                uid: ev.uid || comp.uid || '',
                modified_at: now
            },
            league_slug: slug,
            scoreboard_date: scoreboardDate,
            date: matchDate,
            name: ev.name || `${homeTeam.displayName || 'Home'} vs ${awayTeam.displayName || 'Away'}`,
            short_name: ev.shortName || `${homeTeam.abbreviation || 'HOM'} vs ${awayTeam.abbreviation || 'AWY'}`,
            season: {
                year: season.year || 2026,
                type_id: String(season.type?.id || '1'),
                slug: 'regular-season',
                name: season.displayName || `${leagueDef.name} ${season.year || 2026}`
            },
            status: {
                state,
                name: statusType.name || (state === 'in' ? 'STATUS_IN_PROGRESS' : state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED'),
                description: statusType.description || (state === 'in' ? 'In Progress' : state === 'post' ? 'Full Time' : 'Scheduled'),
                detail: statusType.detail || ev.status?.displayClock || (state === 'in' ? "45'" : state === 'post' ? 'FT' : 'Scheduled'),
                short_detail: statusType.shortDetail || (state === 'in' ? "45'" : state === 'post' ? 'FT' : 'Scheduled'),
                clock: ev.status?.displayClock || '',
                clock_seconds: ev.status?.clock || 0,
                period: ev.status?.period || 1,
                completed: statusType.completed || state === 'post',
                suspended: false
            },
            home: {
                source_id: String(homeTeam.id || '1'),
                name: homeTeam.name || homeTeam.displayName || 'Home Club',
                display_name: homeTeam.displayName || homeTeam.name || 'Home Club',
                abbreviation: homeTeam.abbreviation || '',
                logo: homeTeam.logo || '',
                score: isNaN(homeScore) ? 0 : homeScore,
                winner: homeComp.winner === true,
                form: homeComp.form || ''
            },
            away: {
                source_id: String(awayTeam.id || '2'),
                name: awayTeam.name || awayTeam.displayName || 'Away Club',
                display_name: awayTeam.displayName || awayTeam.name || 'Away Club',
                abbreviation: awayTeam.abbreviation || '',
                logo: awayTeam.logo || '',
                score: isNaN(awayScore) ? 0 : awayScore,
                winner: awayComp.winner === true,
                form: awayComp.form || ''
            },
            venue: {
                source_id: String(comp.venue?.id || ''),
                name: comp.venue?.fullName || 'Stadium',
                city: comp.venue?.address?.city || '',
                country: comp.venue?.address?.country || leagueDef.country
            },
            attendance: comp.attendance || 0,
            note: leagueDef.name,
            play_by_play_available: true,
            broadcasts: (comp.broadcasts || []).map(b => ({
                market: b.market || 'National',
                names: b.names || []
            })),
            key_events: [],
            last_synced_at: now
        };

        const existingMatch = await findExistingMatch({
            eventId: ev.id,
            homeName: homeTeam.displayName || homeTeam.name,
            awayName: awayTeam.displayName || awayTeam.name,
            matchDate,
            scoreboardDate,
            leagueSlug: matchDoc.league_slug
        });

        if (existingMatch) {
            const updateFields = {
                'source.espn_id': String(ev.id),
                league_slug: matchDoc.league_slug,
                scoreboard_date: matchDoc.scoreboard_date,
                date: matchDoc.date,
                name: matchDoc.name,
                short_name: matchDoc.short_name,
                season: matchDoc.season,
                status: matchDoc.status,
                'home.logo': matchDoc.home.logo || existingMatch.home?.logo,
                'home.abbreviation': matchDoc.home.abbreviation || existingMatch.home?.abbreviation,
                'home.color': homeTeam.color || existingMatch.home?.color,
                'away.logo': matchDoc.away.logo || existingMatch.away?.logo,
                'away.abbreviation': matchDoc.away.abbreviation || existingMatch.away?.abbreviation,
                'away.color': awayTeam.color || existingMatch.away?.color,
                venue: matchDoc.venue,
                note: matchDoc.note,
                last_synced_at: now
            };
            if (!isNaN(matchDoc.home.score)) {
                updateFields['home.score'] = matchDoc.home.score;
                updateFields['home.winner'] = matchDoc.home.winner;
            }
            if (!isNaN(matchDoc.away.score)) {
                updateFields['away.score'] = matchDoc.away.score;
                updateFields['away.winner'] = matchDoc.away.winner;
            }
            await SoccerMatch.updateOne(
                { _id: existingMatch._id },
                { $set: updateFields }
            );
        } else {
            await SoccerMatch.updateOne(
                { 'source.provider': 'upstream', 'source.event_id': String(ev.id) },
                {
                    $set: matchDoc,
                    $setOnInsert: { created_at: now }
                },
                { upsert: true }
            );
        }
        count++;
    }
    return count;
}

let cachedLiveScoreStages = [];
let lastLiveScoreStagesFetchTs = 0;

const syncWatchdog = {
    startedAt: new Date().toISOString(),
    lastSyncAt: new Date().toISOString(),
    lastSuccessfulProvider: 'livescore+espn',
    consecutiveErrors: 0,
    totalSyncRuns: 0,
    totalIngestedEvents: 0,
    status: 'healthy'
};

function recordSyncRun(provider, count = 0, error = null) {
    syncWatchdog.totalSyncRuns++;
    syncWatchdog.lastSyncAt = new Date().toISOString();
    if (error) {
        syncWatchdog.consecutiveErrors++;
        if (syncWatchdog.consecutiveErrors >= 3) syncWatchdog.status = 'degraded';
    } else {
        syncWatchdog.consecutiveErrors = 0;
        syncWatchdog.status = 'healthy';
        syncWatchdog.lastSuccessfulProvider = provider;
        syncWatchdog.totalIngestedEvents += (count || 0);
    }
}

function getSyncHealthStatus() {
    return { ...syncWatchdog };
}

/**
 * Fetches and caches multi-day LiveScore stages across live, today, tomorrow, and yesterday.
 * Deduplicates and caches stages for 90 seconds to eliminate redundant network round-trips.
 */
async function getCachedOrFetchLiveScoreStages() {
    const now = new Date();
    if (cachedLiveScoreStages.length > 0 && (Date.now() - lastLiveScoreStagesFetchTs < 90000)) {
        return cachedLiveScoreStages;
    }
    const todayStr = formatDateToScoreboard(now);
    const tomorrowStr = formatDateToScoreboard(new Date(now.getTime() + 86400000));
    const yesterdayStr = formatDateToScoreboard(new Date(now.getTime() - 86400000));

    const [liveData, dateData, tomorrowData, yesterdayData] = await Promise.all([
        fetchJson('https://prod-public-api.livescore.com/v1/api/app/live/soccer/0', { timeoutMs: 5000, raceProxy: true }).catch(() => null),
        fetchJson(`https://prod-public-api.livescore.com/v1/api/app/date/soccer/${todayStr}/0`).catch(() => null),
        fetchJson(`https://prod-public-api.livescore.com/v1/api/app/date/soccer/${tomorrowStr}/0`).catch(() => null),
        fetchJson(`https://prod-public-api.livescore.com/v1/api/app/date/soccer/${yesterdayStr}/0`).catch(() => null)
    ]);

    const stages = [];
    // Real-time /live/ stages MUST come first so syncLiveScoreInPlay deduplication prefers live/fresher scores over stale CDN-cached dateData
    if (liveData && Array.isArray(liveData.Stages)) stages.push(...liveData.Stages);
    if (dateData && Array.isArray(dateData.Stages)) stages.push(...dateData.Stages);
    if (tomorrowData && Array.isArray(tomorrowData.Stages)) stages.push(...tomorrowData.Stages);
    if (yesterdayData && Array.isArray(yesterdayData.Stages)) stages.push(...yesterdayData.Stages);

    if (stages.length > 0) {
        cachedLiveScoreStages = stages;
        lastLiveScoreStagesFetchTs = Date.now();
    }
    return stages;
}

/**
 * Secondary matchday scraper fallback for leagues not reachable on ESPN.
 * Ingests and updates matches under leagueDef.slug while harmonizing team names and IDs.
 */
async function syncLeagueFromLiveScoreStages(leagueDef, stages, now = new Date()) {
    if (!leagueDef || !Array.isArray(stages) || stages.length === 0) return 0;
    const targetSlug = leagueDef.slug;
    const targetCountryLower = String(leagueDef.country || '').toLowerCase();

    const matchingStages = stages.filter(stage => {
        const country = stage.Cnm || stage.Sdn || 'International';
        const leagueName = stage.Snm || 'Football Competition';
        const resolved = resolveLeagueSlug(leagueName, country, stage.Scd || '');
        return resolved === targetSlug;
    });

    if (matchingStages.length === 0) return 0;
    if (mongoose.connection.readyState !== 1) {
        return matchingStages.reduce((acc, s) => acc + (s.Events?.length || 0), 0);
    }

    let syncedCount = 0;
    const matchBulkOps = [];

    for (const stage of matchingStages) {
        const country = stage.Cnm || stage.Sdn || leagueDef.country || 'International';
        const leagueName = stage.Snm || leagueDef.name || 'Football Competition';
        for (const ev of (stage.Events || [])) {
            const eid = String(ev.Eid);
            const h = ev.T1?.[0] || {};
            const a = ev.T2?.[0] || {};
            const homeName = h.Nm || 'Home Club';
            const awayName = a.Nm || 'Away Club';
            // Demote mis-tagged lower-division games off top-flight boards
            let eventSlug = targetSlug;
            eventSlug = demoteIfNotTopFlight(eventSlug, homeName, awayName, leagueName);
            // Fix cross-country pollution (Romanian clubs under Indonesia, Serbian under EPL, etc.)
            eventSlug = inferCountryFromTeamNames(homeName, awayName, eventSlug);
            // Keep senior top-flight & continental boards clean — no B/II/U19/U21 sides mixed in
            const seniorSlug = String(eventSlug || '').toLowerCase();
            if (isSeniorTopLeagueSlug(seniorSlug) && (isReserveOrBTeamName(homeName) || isReserveOrBTeamName(awayName))) {
                eventSlug = demoteToJuniorOrLowerTier(eventSlug, homeName, awayName, leagueName);
            }
            // Final gate: still on .1 with no known club → demote rather than drop
            const updatedSeniorSlug = String(eventSlug || '').toLowerCase();
            const stillSeniorTop = /\.[1]$/.test(updatedSeniorSlug) && !updatedSeniorSlug.includes('.w.') && !updatedSeniorSlug.includes('youth') && !updatedSeniorSlug.includes('u19') && !updatedSeniorSlug.includes('u21');
            if (stillSeniorTop && hasTopFlightRoster(updatedSeniorSlug) && !hasTopFlightClub(updatedSeniorSlug, homeName, awayName)) {
                eventSlug = demoteToJuniorOrLowerTier(eventSlug, homeName, awayName, leagueName);
            }
            const homeScore = parseInt(ev.Tr1 || 0, 10);
            const awayScore = parseInt(ev.Tr2 || 0, 10);

            let matchDate = now;
            if (ev.Esd && String(ev.Esd).length >= 12) {
                const s = String(ev.Esd);
                const yr = parseInt(s.slice(0, 4), 10);
                const mo = parseInt(s.slice(4, 6), 10) - 1;
                const da = parseInt(s.slice(6, 8), 10);
                const hr = parseInt(s.slice(8, 10), 10);
                const mi = parseInt(s.slice(10, 12), 10);
                matchDate = new Date(Date.UTC(yr, mo, da, hr, mi));
            }

            const rawClock = String(ev.Eps || '').trim() || (ev.Epr === 0 ? 'NS' : String(ev.Epr || 'NS')).trim();
            const isZeroOrSched = rawClock === '0' || rawClock === "0'" || rawClock === '00' || rawClock === '00:00';
            const isFutureMatch = matchDate && (matchDate.getTime() - now.getTime() > 2 * 60 * 1000);
            const isNotStarted = rawClock === 'NS' || rawClock === 'Upcoming' || rawClock === '' || rawClock === 'Sched' || rawClock.includes(':') || isZeroOrSched || isFutureMatch;
            const isFinished = rawClock === 'FT' || rawClock === 'AET' || rawClock === 'AP';
            const isPostponed = rawClock.includes('Postp') || rawClock.includes('Canc');
            const isInPlay = !isNotStarted && !isFinished && !isPostponed;
            const state = isInPlay ? 'in' : (isFinished || isPostponed) ? 'post' : 'pre';
            const displayClock = isFinished ? 'FT' : isPostponed ? 'Postp.' : (isInPlay ? (rawClock === 'HT' ? 'HT' : (rawClock.includes("'") ? rawClock : `${rawClock}'`)) : 'NS');

            const scoreboardDate = formatDateToScoreboard(matchDate);
            const homeCrest = formatLiveScoreLogo(h.Img || h.ImgUrl || h.logo || '');
            const awayCrest = formatLiveScoreLogo(a.Img || a.ImgUrl || a.logo || '');

            const existingMatch = await findExistingMatch({
                eventId: eid,
                homeName,
                awayName,
                matchDate,
                scoreboardDate,
                leagueSlug: eventSlug
            });

            if (existingMatch) {
                matchBulkOps.push({
                    updateOne: {
                        filter: { _id: existingMatch._id },
                        update: {
                            $set: {
                                'source.livescore_id': eid,
                                'status.state': state,
                                'status.name': state === 'in' ? 'STATUS_IN_PROGRESS' : state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED',
                                'status.description': state === 'in' ? 'In Progress' : state === 'post' ? (isPostponed ? 'Postponed' : 'Full Time') : 'Scheduled',
                                'status.detail': displayClock,
                                'status.short_detail': displayClock,
                                'status.clock': displayClock,
                                'status.clock_seconds': parseInt(displayClock, 10) ? parseInt(displayClock, 10) * 60 : (displayClock === 'HT' ? 2700 : 0),
                                'status.period': ev.Epr || (displayClock === 'HT' ? 1 : 2),
                                'status.completed': isFinished,
                                'status.suspended': isPostponed,
                                'home.score': isNaN(homeScore) ? (existingMatch.home?.score ?? 0) : homeScore,
                                'away.score': isNaN(awayScore) ? (existingMatch.away?.score ?? 0) : awayScore,
                                'home.winner': isFinished && homeScore > awayScore,
                                'away.winner': isFinished && awayScore > homeScore,
                                'home.logo': existingMatch.home?.logo || homeCrest || '',
                                'away.logo': existingMatch.away?.logo || awayCrest || '',
                                last_synced_at: now
                            }
                        }
                    }
                });
            } else {
                matchBulkOps.push({
                    updateOne: {
                        filter: { 'source.provider': 'livescore', 'source.event_id': eid, league_slug: eventSlug },
                        update: {
                            $set: {
                                source: {
                                    provider: 'livescore',
                                    event_id: eid,
                                    livescore_id: eid,
                                    competition_id: String(stage.CompId || stage.Sid || eventSlug),
                                    uid: `ls:${eid}`,
                                    modified_at: now
                                },
                                league_slug: eventSlug,
                                scoreboard_date: scoreboardDate,
                                date: matchDate,
                                name: `${homeName} vs ${awayName}`,
                                short_name: `${h.Abr || homeName.slice(0, 3)} vs ${a.Abr || awayName.slice(0, 3)}`,
                                season: {
                                    year: matchDate.getUTCFullYear(),
                                    type_id: '1',
                                    slug: 'regular-season',
                                    name: `${leagueDef.name} ${matchDate.getUTCFullYear()}`
                                },
                                status: {
                                    state,
                                    name: state === 'in' ? 'STATUS_IN_PROGRESS' : state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED',
                                    description: state === 'in' ? 'In Progress' : state === 'post' ? (isPostponed ? 'Postponed' : 'Full Time') : 'Scheduled',
                                    detail: displayClock,
                                    short_detail: displayClock,
                                    clock: displayClock,
                                    clock_seconds: parseInt(displayClock, 10) ? parseInt(displayClock, 10) * 60 : (displayClock === 'HT' ? 2700 : 0),
                                    period: ev.Epr || (displayClock === 'HT' ? 1 : 2),
                                    completed: isFinished,
                                    suspended: isPostponed
                                },
                                home: {
                                    source_id: String(h.ID || homeName.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
                                    name: homeName,
                                    display_name: homeName,
                                    abbreviation: h.Abr || homeName.slice(0, 3).toUpperCase(),
                                    logo: homeCrest || '',
                                    score: isNaN(homeScore) ? 0 : homeScore,
                                    winner: isFinished && homeScore > awayScore,
                                    form: ''
                                },
                                away: {
                                    source_id: String(a.ID || awayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
                                    name: awayName,
                                    display_name: awayName,
                                    abbreviation: a.Abr || awayName.slice(0, 3).toUpperCase(),
                                    logo: awayCrest || '',
                                    score: isNaN(awayScore) ? 0 : awayScore,
                                    winner: isFinished && awayScore > homeScore,
                                    form: ''
                                },
                                venue: stage.Vnm ? { name: stage.Vnm, city: country, country } : undefined,
                                attendance: 0,
                                note: leagueDef.name,
                                play_by_play_available: true,
                                broadcasts: [],
                                key_events: [],
                                last_synced_at: now
                            },
                            $setOnInsert: { created_at: now }
                        },
                        upsert: true
                    }
                });
            }
            syncedCount++;
        }
    }

    if (matchBulkOps.length > 0) {
        await SoccerMatch.bulkWrite(matchBulkOps, { ordered: false }).catch(e => console.warn(`[LiveSync] Fallback bulkWrite for ${targetSlug} notice:`, e.message));
    }

    return syncedCount;
}

const LIVESCORE_STAGE_FALLBACK_URLS = {
    'nga.1': [
        'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/nigeria/npfl/1',
        'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/nigeria/professional-football-league/1',
        'https://prod-public-api.livescore.com/v1/api/app/stage/soccer/nigeria/premier-league/1'
    ]
};

function parseLiveScoreEsd(esd, tzOffsetHours = 0) {
    if (!esd) return null;
    const s = String(esd).trim();
    if (/^\d{12,14}$/.test(s)) {
        const yr = parseInt(s.slice(0, 4), 10);
        const mo = parseInt(s.slice(4, 6), 10) - 1;
        const da = parseInt(s.slice(6, 8), 10);
        const hr = parseInt(s.slice(8, 10), 10);
        const mi = parseInt(s.slice(10, 12), 10);
        const sc = s.length >= 14 ? parseInt(s.slice(12, 14), 10) : 0;
        const utcMs = Date.UTC(yr, mo, da, hr, mi, sc) - (Number(tzOffsetHours) || 0) * 3600 * 1000;
        const d = new Date(utcMs);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(esd);
    return Number.isNaN(d.getTime()) ? null : d;
}

async function ingestLiveScoreStageEvents(slug, stage, now = new Date(), { tzOffsetHours = 0 } = {}) {
    const events = Array.isArray(stage?.Events) ? stage.Events : [];
    if (!events.length) return 0;
    const leagueDef = TARGET_LEAGUES.find(l => l.slug === slug) || { name: stage?.Snm || slug, country: stage?.Cnm || 'International' };
    const country = stage?.Cnm || leagueDef.country || 'International';
    // Select events centered around `now` (-45d to +35d, up to 140 nearest events) instead of tail-slicing
    // the end of a 380-match season (which would skip mid-season fixtures/reschedules!).
    const windowStartMs = now.getTime() - 45 * 24 * 3600 * 1000;
    const windowEndMs = now.getTime() + 35 * 24 * 3600 * 1000;
    const windowedEvents = events
        .map(ev => ({ ev, dt: parseLiveScoreEsd(ev?.Esd, tzOffsetHours) }))
        .filter(item => item.dt && item.dt.getTime() >= windowStartMs && item.dt.getTime() <= windowEndMs)
        .sort((a, b) => Math.abs(a.dt.getTime() - now.getTime()) - Math.abs(b.dt.getTime() - now.getTime()))
        .slice(0, 140)
        .map(item => item.ev);
    const recentSlice = windowedEvents.length > 0 ? windowedEvents : events.slice(-120);
    const ops = [];
    const movedOrResetIds = new Set();
    for (const ev of recentSlice) {
        if (!ev || !ev.Eid) continue;
        const eid = String(ev.Eid);
        const h = ev.T1?.[0] || {};
        const a = ev.T2?.[0] || {};
        const homeName = h.Nm || h.Abr || '';
        const awayName = a.Nm || a.Abr || '';
        if (!homeName || !awayName) continue;

        const eps = String(ev.Eps || '').trim();
        const isFinished = ev.Epr === 2 || /^(FT|AET|AP|Fin)$/i.test(eps);
        const isPostponed = /^(Postp|Canc|Abd|Susp)/i.test(eps);
        const isInPlay = !isFinished && !isPostponed && (ev.Epr === 1 || /^\d+['+]?$/.test(eps) || eps === 'HT');
        const state = isInPlay ? 'in' : (isFinished || isPostponed) ? 'post' : 'pre';

        const parsedDate = parseLiveScoreEsd(ev.Esd, tzOffsetHours) || now;
        const scoreboardDate = formatDateToScoreboard(parsedDate);
        const rawH = ev.Tr1;
        const rawA = ev.Tr2;
        const hasScores = !isPostponed && state !== 'pre' && rawH !== undefined && rawH !== null && rawH !== '' && rawA !== undefined && rawA !== null && rawA !== '';
        const homeScore = hasScores ? Number(rawH) : null;
        const awayScore = hasScores ? Number(rawA) : null;
        const safeH = (homeScore !== null && Number.isFinite(homeScore)) ? homeScore : null;
        const safeA = (awayScore !== null && Number.isFinite(awayScore)) ? awayScore : null;

        if (state === 'pre' || isPostponed) {
            movedOrResetIds.add(eid);
        }

        const doc = {
            source: {
                provider: 'livescore',
                event_id: eid,
                livescore_id: eid,
                competition_id: String(stage?.Sid || slug),
                uid: `ls:${eid}`,
                modified_at: now
            },
            league_slug: slug,
            scoreboard_date: scoreboardDate,
            date: parsedDate,
            name: `${homeName} vs ${awayName}`,
            short_name: `${h.Abr || homeName.slice(0, 3).toUpperCase()} vs ${a.Abr || awayName.slice(0, 3).toUpperCase()}`,
            status: {
                state,
                name: isInPlay ? 'STATUS_IN_PROGRESS' : (isFinished ? 'STATUS_FINAL' : (isPostponed ? 'STATUS_POSTPONED' : 'STATUS_SCHEDULED')),
                description: isInPlay ? 'In Progress' : (isFinished ? 'Full Time' : (isPostponed ? 'Postponed' : 'Scheduled')),
                detail: isFinished ? 'FT' : (isPostponed ? 'Postp.' : (eps || 'NS')),
                short_detail: isFinished ? 'FT' : (isPostponed ? 'Postp.' : (eps || 'NS')),
                clock: isFinished ? 'FT' : (isPostponed ? 'Postp.' : (isInPlay ? (eps === 'HT' ? 'HT' : (eps.includes("'") ? eps : `${eps}'`)) : 'NS')),
                clock_seconds: isFinished ? 5400 : 0,
                period: isFinished ? 2 : (isInPlay ? 1 : 0),
                completed: isFinished || isPostponed,
                suspended: false
            },
            home: {
                source_id: String(h.ID || `ls-h-${eid}`),
                name: homeName,
                display_name: homeName,
                abbreviation: h.Abr || homeName.slice(0, 3).toUpperCase(),
                logo: formatLiveScoreLogo(h.Img || h.ImgUrl || ''),
                score: safeH,
                winner: isFinished && safeH > safeA,
                form: ''
            },
            away: {
                source_id: String(a.ID || `ls-a-${eid}`),
                name: awayName,
                display_name: awayName,
                abbreviation: a.Abr || awayName.slice(0, 3).toUpperCase(),
                logo: formatLiveScoreLogo(a.Img || a.ImgUrl || ''),
                score: safeA,
                winner: isFinished && safeA > safeH,
                form: ''
            },
            ...(state === 'pre' || isPostponed ? { key_events: [] } : {}),
            venue: stage?.Vnm ? { name: stage.Vnm, city: country, country } : undefined,
            note: leagueDef.name || slug,
            play_by_play_available: true,
            last_synced_at: now
        };

        ops.push({
            updateOne: {
                filter: { 'source.provider': 'livescore', league_slug: slug, 'source.event_id': eid },
                update: {
                    $set: doc,
                    $setOnInsert: { created_at: now },
                    ...(slug === 'nga.1' || state === 'pre' || isPostponed ? { $unset: { 'source.espn_id': '' } } : {})
                },
                upsert: true
            }
        });
    }
    if (ops.length > 0) {
        await safeBulkWrite(SoccerMatch, ops, `stage season events ${slug}`);
    }

    // Reconcile recent DB docs for authoritative full-season stages (e.g. NPFL nga.1):
    // Heal phantom/corrupted FT or Live docs (such as postponed/rescheduled fixtures with stale 1-0 scores)
    // whenever the authoritative stage has no finished or live result for that matchup within ±5 days.
    let boardNeedsRefresh = false;
    if (slug === 'nga.1' && events.length >= 20) {
        try {
            const authFinishedByPair = new Map();
            const authLiveByPair = new Map();
            for (const ev of events) {
                if (!ev) continue;
                const eps = String(ev.Eps || '').trim();
                if (/^(Postp|Canc|Abd|Susp|PST|PPD)/i.test(eps)) continue;
                const isFin = (ev.Epr === 2 || /^(FT|AET|AP|Fin)$/i.test(eps));
                const isLive = !isFin && (ev.Epr === 1 || /^(HT|\d{1,3}(?:\+\d{1,2})?'?)$/i.test(eps));
                if (!isFin && !isLive) continue;
                const d = parseLiveScoreEsd(ev.Esd, tzOffsetHours);
                if (!d) continue;
                const pair = [normalizeTeamName(ev.T1?.[0]?.Nm || ''), normalizeTeamName(ev.T2?.[0]?.Nm || '')].filter(Boolean).sort().join('_vs_');
                if (!pair) continue;
                const targetMap = isFin ? authFinishedByPair : authLiveByPair;
                if (!targetMap.has(pair)) targetMap.set(pair, []);
                targetMap.get(pair).push(d.getTime());
            }
            const winStart = new Date(now.getTime() - 14 * 24 * 3600 * 1000);
            const winEnd = new Date(now.getTime() + 3 * 24 * 3600 * 1000);
            const recentDb = await SoccerMatch.find({
                league_slug: slug,
                date: { $gte: winStart, $lte: winEnd },
                'status.state': { $in: ['post', 'in'] }
            }).select('_id date scoreboard_date league_slug home away status source').lean().catch(() => []);

            const healOps = [];
            const healedBoardPatches = [];
            for (const m of recentDb) {
                const alreadyHealedPostp =
                    String(m.status?.name || '') === 'STATUS_POSTPONED' &&
                    m.home?.score == null &&
                    m.away?.score == null;
                if (alreadyHealedPostp) continue;

                const pair = [normalizeTeamName(m.home?.name || m.home?.display_name || ''), normalizeTeamName(m.away?.name || m.away?.display_name || '')].filter(Boolean).sort().join('_vs_');
                if (!pair) continue;
                const mTs = m.date ? new Date(m.date).getTime() : NaN;
                const authFinDates = authFinishedByPair.get(pair) || [];
                const authLiveDates = authLiveByPair.get(pair) || [];
                const hasAuthFinishNearby = Number.isFinite(mTs) && authFinDates.some(ts => Math.abs(ts - mTs) <= 5 * 24 * 3600 * 1000);
                const hasAuthLiveNearby = m.status?.state === 'in' && Number.isFinite(mTs) && authLiveDates.some(ts => Math.abs(ts - mTs) <= 2 * 24 * 3600 * 1000);
                if (!hasAuthFinishNearby && !hasAuthLiveNearby) {
                    healOps.push({
                        updateOne: {
                            filter: { _id: m._id },
                            update: {
                                $set: {
                                    'status.state': 'post',
                                    'status.name': 'STATUS_POSTPONED',
                                    'status.description': 'Postponed',
                                    'status.detail': 'Postp.',
                                    'status.short_detail': 'Postp.',
                                    'status.clock': 'Postp.',
                                    'status.completed': true,
                                    'home.score': null,
                                    'away.score': null,
                                    'home.winner': false,
                                    'away.winner': false,
                                    key_events: []
                                }
                            }
                        }
                    });
                    healedBoardPatches.push({
                        id: String(m.source?.event_id || m._id),
                        league_slug: slug,
                        scoreboard_date: m.scoreboard_date,
                        date: m.date,
                        source: m.source,
                        home: { ...(m.home || {}), score: null, winner: false },
                        away: { ...(m.away || {}), score: null, winner: false },
                        status: {
                            state: 'postponed',
                            name: 'STATUS_POSTPONED',
                            description: 'Postponed',
                            detail: 'Postp.',
                            clock: 'Postp.',
                            completed: false,
                            isLive: false
                        }
                    });
                }
            }
            if (healOps.length > 0) {
                await safeBulkWrite(SoccerMatch, healOps, `heal phantom/postponed ${slug} fixtures`);
                dailyBoardCache.patchMatchesInBoards(healedBoardPatches, { authoritative: true });
                boardNeedsRefresh = true;
            }
        } catch (err) {
            console.warn(`[LiveScore Stage] Reconciliation warning for ${slug}:`, err.message);
        }
    }

    // If a cached board holds a rescheduled/postponed event on an old date or stale FT state,
    // invalidate cached boards so they rebuild cleanly from the authoritative DB state.
    if (!boardNeedsRefresh && movedOrResetIds.size > 0) {
        const todayKey = formatDateToScoreboard(now);
        const yestKey = formatDateToScoreboard(new Date(now.getTime() - 24 * 3600 * 1000));
        for (const key of [todayKey, yestKey]) {
            const cached = dailyBoardCache.getReadyBoard(key);
            if (!cached?.matches?.length) continue;
            const hasStale = cached.matches.some(m => {
                const mid = String(m.id || m.source?.event_id || m.source?.livescore_id || '');
                return mid && movedOrResetIds.has(mid) && (m.status?.state === 'post' || m.status?.state === 'in' || m.scoreboardDate !== key);
            });
            if (hasStale) {
                boardNeedsRefresh = true;
                break;
            }
        }
    }
    if (boardNeedsRefresh) {
        dailyBoardCache.clearBoardCache();
    }
    return ops.length;
}

async function syncLiveScoreStandingsForLeague(slug, now = new Date()) {
    const primaryUrl = LIVESCORE_STAGE_TABLE_MAP[slug];
    const candidateUrls = LIVESCORE_STAGE_FALLBACK_URLS[slug] || (primaryUrl ? [primaryUrl] : []);
    if (!candidateUrls.length) return 0;
    try {
        let data = null;
        let stageObj = null;
        let matchedStageUrl = '';
        let teams = [];
        for (const stageUrl of candidateUrls) {
            const resp = await fetchJson(stageUrl).catch(() => null);
            const st = resp?.Stages?.[0];
            const tables = st?.LeagueTable?.L?.[0]?.Tables || [];
            let bestTeams = [];
            for (const tb of tables) {
                const list = tb?.team || [];
                if (Array.isArray(list) && list.length > bestTeams.length) bestTeams = list;
            }
            if (bestTeams.length > 0 || (Array.isArray(st?.Events) && st.Events.length > 0)) {
                data = resp;
                stageObj = st;
                matchedStageUrl = stageUrl;
                teams = bestTeams;
                if (bestTeams.length > 0) break;
            }
        }
        // Backfill season results/fixtures from stage payload (critical for NPFL & LiveScore-only leagues' form/H2H)
        if (stageObj && Array.isArray(stageObj.Events) && stageObj.Events.length > 0 && (slug === 'nga.1' || !ESPN_STANDINGS_SLUGS.has(slug))) {
            const tzOffsetHours = /\/1(?:\?|$)/.test(matchedStageUrl) ? 1 : 0;
            await ingestLiveScoreStageEvents(slug, stageObj, now, { tzOffsetHours }).catch((e) => {
                console.warn(`[LiveScore Stage] ingestLiveScoreStageEvents(${slug}) error:`, e.message);
            });
        }
        if (!Array.isArray(teams) || teams.length === 0) return 0;

        const currentYear = new Date().getUTCFullYear();
        const normalizedEntries = teams.map((t, idx) => {
            const statsMap = new Map();
            const rank = Number(t.rnk ?? (idx + 1));
            const pld = Number(t.pld ?? 0);
            const win = Number(t.win ?? 0);
            const drw = Number(t.drw ?? 0);
            const lst = Number(t.lst ?? 0);
            const gf = Number(t.gf ?? 0);
            const ga = Number(t.ga ?? 0);
            const gd = Number(t.gd ?? (gf - ga));
            const pts = Number(t.pts ?? 0);

            statsMap.set('rank', rank);
            statsMap.set('gamesPlayed', pld);
            statsMap.set('wins', win);
            statsMap.set('ties', drw);
            statsMap.set('losses', lst);
            statsMap.set('pointsFor', gf);
            statsMap.set('pointsAgainst', ga);
            statsMap.set('pointDifferential', gd);
            statsMap.set('points', pts);

            const crest = formatLiveScoreLogo(t.Img || '');
            return {
                rank,
                club: {
                    source_id: String(t.Tid || `club-${idx}`),
                    display_name: t.Tnm || 'Club',
                    abbreviation: (t.Tnm || '').slice(0, 3).toUpperCase(),
                    logo: crest
                },
                stats: statsMap
            };
        });

        // Purge any stale or duplicate ESPN standings for this league
        await SoccerStanding.deleteMany({
            league_slug: slug,
            $or: [
                { group_id: { $ne: 'overall' } },
                { season_year: { $lt: currentYear } }
            ]
        });

        await SoccerStanding.updateOne(
            { league_slug: slug, season_year: currentYear, group_id: 'overall' },
            {
                $set: {
                    group_name: 'Standings',
                    entries: normalizedEntries,
                    last_synced_at: now
                },
                $setOnInsert: { created_at: now }
            },
            { upsert: true }
        );

        updateDynamicLeagueRoster(slug, normalizedEntries);
        return normalizedEntries.length;
    } catch (err) {
        console.warn(`[LiveSync] Failed LiveScore standings sync for ${slug}:`, err.message);
        return 0;
    }
}

/**
 * Refresh standings from ESPN site.api for a league slug (eng.1, esp.1, …).
 * Used when LiveScore stage map has no URL or returns empty.
 */
async function syncEspnStandingsForLeague(slug, now = new Date()) {
    if (!ESPN_STANDINGS_SLUGS.has(String(slug || '').toLowerCase())) return 0;
    const url = `https://site.api.espn.com/apis/v2/sports/soccer/${slug}/standings`;
    try {
        const data = await fetchJson(url);
        const children = data?.children || [];
        let entriesRaw = [];
        for (const ch of children) {
            const e = ch?.standings?.entries || [];
            if (e.length > entriesRaw.length) entriesRaw = e;
        }
        if (!entriesRaw.length) return 0;

        const currentYear = new Date().getUTCFullYear();
        const normalizedEntries = entriesRaw.map((e, idx) => {
            const statsArr = e.stats || [];
            const get = (name) => {
                const hit = statsArr.find(s => s.name === name || s.abbreviation === name);
                return hit ? Number(hit.value ?? hit.displayValue ?? 0) : 0;
            };
            const rank = Number(e.rank ?? get('rank') ?? (idx + 1));
            const statsMap = new Map();
            statsMap.set('rank', rank);
            statsMap.set('gamesPlayed', get('gamesPlayed'));
            statsMap.set('wins', get('wins'));
            statsMap.set('ties', get('ties'));
            statsMap.set('losses', get('losses'));
            statsMap.set('pointsFor', get('pointsFor') || get('goalsFor'));
            statsMap.set('pointsAgainst', get('pointsAgainst') || get('goalsAgainst'));
            statsMap.set('pointDifferential', get('pointDifferential') || get('goalDifference'));
            statsMap.set('points', get('points'));

            const team = e.team || {};
            const logo = (team.logos && team.logos[0] && team.logos[0].href)
                || (team.id ? `https://a.espncdn.com/i/teamlogos/soccer/500/${team.id}.png` : '');
            return {
                rank,
                club: {
                    source_id: String(team.id || `espn-${idx}`),
                    display_name: team.displayName || team.name || 'Club',
                    abbreviation: team.abbreviation || '',
                    logo
                },
                stats: statsMap
            };
        });

        await SoccerStanding.deleteMany({
            league_slug: slug,
            $or: [
                { group_id: { $ne: 'overall' } },
                { season_year: { $lt: currentYear } }
            ]
        });

        await SoccerStanding.updateOne(
            { league_slug: slug, season_year: currentYear, group_id: 'overall' },
            {
                $set: {
                    group_name: 'League Table',
                    entries: normalizedEntries,
                    last_synced_at: now
                },
                $setOnInsert: { created_at: now }
            },
            { upsert: true }
        );
        updateDynamicLeagueRoster(slug, normalizedEntries);
        return normalizedEntries.length;
    } catch (err) {
        console.warn(`ESPN standings sync failed for ${slug}:`, err.message);
        return 0;
    }
}

/**
 * Ensure standings for a league are present and not stale (default 4h).
 * Prefers LiveScore stage tables, falls back to ESPN.
 */
async function ensureFreshStandings(slug, maxAgeMs = 4 * 60 * 60 * 1000) {
    if (!slug) return 0;
    const currentYear = new Date().getUTCFullYear();
    const now = new Date();
    try {
        const existing = await SoccerStanding.findOne({
            league_slug: slug,
            season_year: currentYear,
            group_id: 'overall',
            'entries.0': { $exists: true }
        }).select('last_synced_at entries').lean();

        const age = existing?.last_synced_at ? (now - new Date(existing.last_synced_at)) : Infinity;
        if (existing && age < maxAgeMs && (existing.entries || []).length >= 8) {
            updateDynamicLeagueRoster(slug, existing.entries);
            return existing.entries.length;
        }

        let n = 0;
        if (LIVESCORE_STAGE_TABLE_MAP[slug]) {
            n = await syncLiveScoreStandingsForLeague(slug, now);
        }
        if (n < 8) {
            const espnN = await syncEspnStandingsForLeague(slug, now);
            if (espnN > n) n = espnN;
        }
        return n;
    } catch (err) {
        console.warn(`ensureFreshStandings(${slug}) failed:`, err.message);
        return 0;
    }
}


async function safeBulkWrite(model, ops, label = 'bulkWrite') {
    if (!ops || !ops.length) return null;
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        console.warn(`[LiveSync] ${label} skipped — Mongo not connected`);
        return null;
    }
    try {
        return await model.bulkWrite(ops, { ordered: false, maxTimeMS: 12000 });
    } catch (e) {
        const msg = e?.message || String(e);
        if (/timed out|ECONNRESET|ETIMEDOUT|server selection/i.test(msg)) {
            console.warn(`[LiveSync] ${label} Mongo timeout (will retry next cycle): ${msg.slice(0, 120)}`);
        } else if (/E11000/.test(msg)) {
            // duplicate key — expected under concurrent providers
        } else {
            console.warn(`[LiveSync] ${label} notice:`, msg.slice(0, 180));
        }
        return null;
    }
}

async function syncLeague(leagueDef) {
    const slug = leagueDef.slug;
    const now = new Date();
    let matchCount = 0;
    let standingCount = 0;

    try {
        // 1. Fetch Primary Scoreboard Data
        const scoreboardUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard`;
        let sbData = null;
        try {
            sbData = await fetchJson(scoreboardUrl);
        } catch (fetchErr) {
            // Regional leagues and domestic cups that only air via master all/scoreboard or LiveScore
            sbData = null;
        }

        const espnLeague = sbData?.leagues?.[0] || {};
        const season = espnLeague.season || {};
        const logoUrl = espnLeague.logos?.[0]?.href || '';

        const currentYear = now.getFullYear();
        let sYear = season.year || currentYear;
        let sDisplayName = season.displayName || `${leagueDef.name} ${sYear}`;
        if (sYear < currentYear || /202[0-5][-–/]2[0-6]|202[0-5]/i.test(sDisplayName)) {
            sYear = currentYear;
            const nextYearShort = String(currentYear + 1).slice(-2);
            const seasonSpan = `${currentYear}-${nextYearShort}`;
            sDisplayName = sDisplayName
                .replace(/202[0-5][-–/]2[0-6]/g, seasonSpan)
                .replace(/202[0-5]/g, String(currentYear));
        }

        const safeLogo = (slug !== 'eng.1' && (logoUrl.includes('/23.png') || (!logoUrl && String(espnLeague.id) === '23')))
            ? (leagueDef.logo || '')
            : (logoUrl || leagueDef.logo || (espnLeague.id ? `https://a.espncdn.com/i/leaguelogos/soccer/500/${espnLeague.id}.png` : ''));

        // Upsert League Record
        await SoccerLeague.updateOne(
            { slug },
            {
                $set: {
                    name: leagueDef.name,
                    abbreviation: leagueDef.abbreviation,
                    country: leagueDef.country,
                    kind: leagueDef.kind,
                    logo: safeLogo,
                    active: true,
                    sort_order: leagueDef.sort_order,
                    source: { provider: 'upstream', source_id: String(espnLeague.id || '') },
                    season: {
                        year: sYear,
                        display_name: sDisplayName,
                        current: true,
                        type_id: String(season.type?.id || '1'),
                        type_name: season.type?.name || 'Regular Season'
                    },
                    last_synced_at: now
                },
                $setOnInsert: { created_at: now }
            },
            { upsert: true }
        );

        // Process default scoreboard events if ESPN returned data
        if (sbData?.events?.length) {
            matchCount += await processEvents(sbData.events || [], slug, leagueDef, season, now);
        }

        // 2. Discover and sync multi-date rounds from league calendar
        const targetDates = new Set();
        const pastCutoff = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);   // past 8 days
        const futureCutoff = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000); // next 14 days

        function extractCalendarDates(item) {
            if (!item) return;
            if (typeof item === 'string') {
                const d = new Date(item);
                if (!isNaN(d.getTime()) && d >= pastCutoff && d <= futureCutoff) {
                    targetDates.add(formatDateToScoreboard(d));
                }
                return;
            }
            if (item.date) {
                const d = new Date(item.date);
                if (!isNaN(d.getTime()) && d >= pastCutoff && d <= futureCutoff) {
                    targetDates.add(formatDateToScoreboard(d));
                }
            }
            if (item.startDate) {
                const d = new Date(item.startDate);
                if (!isNaN(d.getTime()) && d >= pastCutoff && d <= futureCutoff) {
                    targetDates.add(formatDateToScoreboard(d));
                }
            }
            if (item.endDate) {
                const d = new Date(item.endDate);
                if (!isNaN(d.getTime()) && d >= pastCutoff && d <= futureCutoff) {
                    targetDates.add(formatDateToScoreboard(d));
                }
            }
            if (Array.isArray(item.entries)) {
                item.entries.forEach(extractCalendarDates);
            }
        }

        if (Array.isArray(espnLeague.calendar)) {
            espnLeague.calendar.forEach(extractCalendarDates);
        }

        if (targetDates.size > 0) {
            // Prioritize today and upcoming round dates (never starve today/upcoming behind 8-day-old dates)
            const todayKeyStr = formatDateToScoreboard(now);
            const sortedDates = Array.from(targetDates).sort();
            const upcomingDates = sortedDates.filter(d => d >= todayKeyStr);
            const pastDates = sortedDates.filter(d => d < todayKeyStr).reverse();
            const dateList = [...upcomingDates.slice(0, 3), ...pastDates.slice(0, 1)].slice(0, 3);
            for (const dateKey of dateList) {
                try {
                    const dateUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${dateKey}`;
                    const dateData = await fetchJson(dateUrl);
                    matchCount += await processEvents(dateData.events || [], slug, leagueDef, season, now);
                } catch (e) {
                    // Non-blocking for individual round dates
                }
            }
        }

        // Fallback: If ESPN scoreboard returned 0 matches, seamlessly fall back to LiveScore scraper for this league
        if (matchCount === 0) {
            try {
                const fallbackStages = await getCachedOrFetchLiveScoreStages();
                matchCount += await syncLeagueFromLiveScoreStages(leagueDef, fallbackStages, now);
            } catch (fbErr) {
                // Non-blocking fallback
            }
        }

        // 3. Sync Standings
        if (LIVESCORE_STAGE_TABLE_MAP[slug]) {
            try {
                const count = await syncLiveScoreStandingsForLeague(slug, now);
                if (count > 0) standingCount++;
            } catch (stErr) {
                console.warn(`[LiveSync] LiveScore standings notice for ${slug}:`, stErr.message);
            }
        } else {
            try {
                const standingsUrl = `https://site.api.espn.com/apis/v2/sports/soccer/${slug}/standings`;
                const standData = await fetchJson(standingsUrl);
                const children = standData.children || [];
                const seasonYear = Number(season.year) || 2026;
                const espnStandingEntries = [];

                for (let idx = 0; idx < children.length; idx++) {
                    const grp = children[idx];
                    const standingsObj = grp.standings || {};
                    const entries = standingsObj.entries || [];

                    // Sort entries by real rank ascending (or points descending)
                    const sortedEntries = entries.slice().sort((a, b) => {
                        const rankA = Number((a.stats || []).find(s => s.name === 'rank')?.value ?? 999);
                        const rankB = Number((b.stats || []).find(s => s.name === 'rank')?.value ?? 999);
                        if (rankA !== rankB) return rankA - rankB;
                        const ptsA = Number((a.stats || []).find(s => s.name === 'points')?.value ?? 0);
                        const ptsB = Number((b.stats || []).find(s => s.name === 'points')?.value ?? 0);
                        return ptsB - ptsA;
                    });

                    const normalizedEntries = sortedEntries.map((entry, eIdx) => {
                        const statsMap = new Map();
                        for (const st of (entry.stats || [])) {
                            if (st.name && typeof st.value === 'number') {
                                statsMap.set(st.name, st.value);
                            }
                        }
                        const realRank = Number((entry.stats || []).find(s => s.name === 'rank')?.value ?? (eIdx + 1));

                        return {
                            rank: realRank,
                            club: {
                                source_id: String(entry.team?.id || `club-${eIdx}`),
                                display_name: entry.team?.displayName || entry.team?.name || 'Club',
                                abbreviation: entry.team?.abbreviation || '',
                                logo: entry.team?.logos?.[0]?.href || entry.team?.logo || ''
                            },
                            stats: statsMap
                        };
                    });

                    await SoccerStanding.updateOne(
                        { league_slug: slug, season_year: seasonYear, group_id: grp.id || 'overall' },
                        {
                            $set: {
                                group_name: grp.name || 'League Table',
                                entries: normalizedEntries,
                                last_synced_at: now
                            },
                            $setOnInsert: { created_at: now }
                        },
                        { upsert: true }
                    );
                    espnStandingEntries.push(...normalizedEntries);
                    standingCount++;
                }
                if (espnStandingEntries.length > 0) {
                    updateDynamicLeagueRoster(slug, espnStandingEntries);
                }
            } catch (stErr) {
                console.warn(`[LiveSync] Standings notice for ${slug}:`, stErr.message);
            }
        }

        // 4. Update Sync State
        await SoccerSyncState.updateOne(
            { league_slug: slug },
            {
                $set: {
                    last_status: 'success',
                    last_sync_completed_at: now,
                    last_error: null,
                    consecutive_failures: 0
                },
                $inc: { sync_count: 1 }
            },
            { upsert: true }
        );

        return { slug, matchesSynced: matchCount, standingsSynced: standingCount };
    } catch (error) {
        await SoccerSyncState.updateOne(
            { league_slug: slug },
            {
                $set: {
                    last_status: 'error',
                    last_error: error.message
                },
                $inc: { consecutive_failures: 1 }
            },
            { upsert: true }
        );
        throw error;
    }
}

let isAllLeaguesSyncing = false;
async function syncAllLeagues() {
    if (isAllLeaguesSyncing) {
        console.log('⚡ [LiveSync] syncAllLeagues already in progress, skipping duplicate invocation.');
        return [];
    }
    isAllLeaguesSyncing = true;
    try {
        console.log(`⚡ [LiveSync] Ingesting match rounds and standings across ${TARGET_LEAGUES.length} premier leagues...`);
        const results = [];
        const CONCURRENCY = 1; // Serialize league writes — Atlas timeouts under concurrent SNAT/Azure
        for (let i = 0; i < TARGET_LEAGUES.length; i += CONCURRENCY) {
            const batch = TARGET_LEAGUES.slice(i, i + CONCURRENCY);
            const batchResults = await Promise.allSettled(batch.map(l => syncLeague(l)));
            for (let j = 0; j < batch.length; j++) {
                const l = batch[j];
                const r = batchResults[j];
                if (r.status === 'fulfilled') {
                    results.push(r.value);
                } else {
                    console.warn(`[LiveSync] ${l.slug} sync error: ${r.reason?.message}`);
                }
            }
        }
        return results;
    } finally {
        isAllLeaguesSyncing = false;
    }
}


/** Map LiveScore country names → expected slug country prefix */
const COUNTRY_SLUG_PREFIX = {
    england: 'eng', spain: 'esp', italy: 'ita', germany: 'ger', france: 'fra',
    netherlands: 'ned', portugal: 'por', belgium: 'bel', turkey: 'tur', 'türkiye': 'tur',
    austria: 'aut', switzerland: 'sui', scotland: 'sco', wales: 'wal', 'northern ireland': 'nir', ireland: 'irl',
    mexico: 'mex', brazil: 'bra', argentina: 'arg', colombia: 'col', chile: 'chi',
    australia: 'aus', japan: 'jpn', 'south korea': 'kor', korea: 'kor', 'republic of korea': 'kor',
    china: 'chn', india: 'ind', indonesia: 'idn', malaysia: 'mys', thailand: 'tha',
    nigeria: 'nga', 'south africa': 'rsa', egypt: 'egy', morocco: 'mar', ghana: 'gha', 'sierra leone': 'sle',
    rwanda: 'rwa', tanzania: 'tza', uganda: 'uga', ethiopia: 'eth', kenya: 'ken', malawi: 'mwi',
    algeria: 'dza', tunisia: 'tun', myanmar: 'mmr',
    romania: 'rou', greece: 'gre', poland: 'pol', ukraine: 'ukr', russia: 'rus',
    sweden: 'swe', norway: 'nor', denmark: 'den', finland: 'fin', iceland: 'isl',
    latvia: 'lva', lithuania: 'ltu', estonia: 'est', 'czech republic': 'cze', czechia: 'cze',
    croatia: 'cro', serbia: 'srb', hungary: 'hun', bulgaria: 'bul', slovakia: 'svk',
    'united states': 'usa', usa: 'usa', canada: 'can', peru: 'per', ecuador: 'ecu',
    uruguay: 'uru', paraguay: 'par', venezuela: 'ven', bolivia: 'bol',
    'saudi arabia': 'ksa', uae: 'uae', qatar: 'qat', iraq: 'irq', iran: 'irn',
    vietnam: 'vie', singapore: 'sgp',
    cambodia: 'khm', bangladesh: 'bgd', taiwan: 'twn', 'chinese taipei': 'twn'
};

/**
 * After resolveLeagueSlug, reject results that conflict with the stage country.
 * Stops Korean matches landing in eng.*, Mexican in ita.*, Latvian under esp, etc.
 */
function enforceCountryOnSlug(slug, countryName = '', leagueName = '') {
    const cLower = String(countryName || '').toLowerCase().trim();
    if (!cLower || cLower === 'international' || cLower === 'world' || cLower === 'europe') return slug || null;
    let expected = null;
    for (const [key, prefix] of Object.entries(COUNTRY_SLUG_PREFIX)) {
        if (cLower === key || cLower.includes(key)) { expected = prefix; break; }
    }
    if (!expected) return slug || null;

    const blob = `${slug || ''} ${leagueName || ''} ${countryName || ''}`.toLowerCase();
    const isWomen = /\.w\.|women|woman|ladies|femen|frau|damen|vrouwen|wsl|fem\.|w-?league/i.test(blob);
    if (isWomen) {
        if (slug && slug.startsWith(`${expected}.w.`)) return slug;
        if (/championship|wsl\s*2|division 2|league 2/i.test(leagueName)) return `${expected}.w.2`;
        if (/players cup|wsl cup|continental|league cup|fa cup|cup/i.test(leagueName)) return `${expected}.w.cup`;
        return `${expected}.w.1`;
    }

    const isFifth = /tercera|5th|tier 5|oberliga|national 3/i.test(blob);
    const isFourth = /segunda federaci|2ª federaci|2ª rfef|segunda rfef|segunda b|regionalliga|serie d|national 2|league two|eng\.4/i.test(blob);
    const isThird = /primera federaci|1ª federaci|1ª rfef|primera rfef|3\.?\s*liga|serie c|lega pro|national 1|\bnational\b|league one|eng\.3/i.test(blob);
    const isSecond = /segunda divisi|laliga\s*2|hypermotion|2\.?\s*bundesliga|serie b|ligue 2|championship|eng\.2|liga 2|2\.?\s*division|division\s*2|second\s*division/i.test(blob);

    let tier = '1';
    if (isFifth) tier = '5';
    else if (isFourth) tier = '4';
    else if (isThird) tier = '3';
    else if (isSecond) tier = '2';

    if (tier !== '1') {
        return `${expected}.${tier}`;
    }

    const actual = slug ? String(slug).split('.')[0] : '';
    if (slug && actual === expected) {
        if (slug.endsWith('.1')) {
            const isTopFlightKeyword = /primera divisi|la\s*liga|laliga|bundesliga|serie a|ligue 1|premier league|premier football league|professional football league|pro league|professional league|roshn|npfl|epl|super\s*lig|super\s*league|eredivisie|primeira liga|botola|betway premiership|premier soccer league|girabola|linafoot|superliga|eliteserien|allsvenskan|veikkausliiga|ekstraklasa|ligapro|liga pro|brasileir|premiership|cymru\s*premier/i.test(leagueName);
            if (!isTopFlightKeyword && leagueName && !/division 1|1st division|top division|first division/i.test(leagueName)) {
                return `${expected}.lower`;
            }
        }
        return slug;
    }

    return `${expected}.${tier}`;
}


/** Canonical aliases so Inter/Internazionale, Como/Como 1907, SC Heerenveen etc. collapse */
const TEAM_NAME_ALIASES = {
    // UEFA Conference / Europa naming variants
    'kaa gent': 'gent',
    'stade rennais': 'rennes',
    'rennes': 'rennes',
    'nec nijmegen': 'nec nijmegen',
    'stade brestois': 'brest',
    'olympique lyonnais': 'lyon',
    'olympique de marseille': 'marseille',
    'losc lille': 'lille',
    'gent': 'gent',
    'fk crvena zvezda': 'red star belgrade',
    'crvena zvezda': 'red star belgrade',
    'red star belgrade': 'red star belgrade',
    'sint-truidense': 'sint truiden',
    'sint truidense': 'sint truiden',
    'internacional santa tecla': 'intersantatecla',
    'internacionalsantatecla': 'intersantatecla',
    'inter santa tecla': 'intersantatecla',
    'intersantatecla': 'intersantatecla',
    'inter fa': 'intersantatecla',
    'interfa': 'intersantatecla',
    'cd luis angel firpo': 'luisangelfirpo',
    'cdluisangelfirpo': 'luisangelfirpo',
    'luis angel firpo': 'luisangelfirpo',
    'luisangelfirpo': 'luisangelfirpo',
    'antigua guatemala': 'antiguagfc',
    'antiguaguatemala': 'antiguagfc',
    'antigua gfc': 'antiguagfc',
    'antiguagfc': 'antiguagfc',
    'antigua': 'antiguagfc',
    'club xelaju': 'xelajumc',
    'clubxelaju': 'xelajumc',
    'xelaju mc': 'xelajumc',
    'xelajumc': 'xelajumc',
    'xelaju': 'xelajumc',
    'st.truiden': 'sint truiden',
    'st truiden': 'sint truiden',
    'sint-truiden': 'sint truiden',
    "inter club d'escaldes": 'inter escaldes',
    "inter d'escaldes": 'inter escaldes',
    'fc copenhagen': 'fc copenhagen',
    'f.c. kobenhavn': 'fc copenhagen',
    'fc kobenhavn': 'fc copenhagen',
    'kobenhavn': 'fc copenhagen',
    'borac banja luka': 'borac banja luka',
    internazionale: 'inter',
    'inter milan': 'inter',
    'fc internazionale': 'inter',
    'inter nazion': 'inter',
    'como 1907': 'como',
    'calcio como': 'como',
    'sc heerenveen': 'heerenveen',
    heerenveen: 'heerenveen',
    'feyenoord rotterdam': 'feyenoord',
    'feyenoordrotterdam': 'feyenoord',
    feyenoord: 'feyenoord',
    'gvvv veenendaal': 'gvvv',
    'gvvvveenendaal': 'gvvv',
    'gvvvveenendal': 'gvvv',
    'gvvv': 'gvvv',
    'hsv hoek': 'hoek',
    'hsvhoek': 'hoek',
    'hsvhok': 'hoek',
    'hoek': 'hoek',
    'hok': 'hoek',
    'ol lyonnes': 'lyon',
    'ollyonnes': 'lyon',
    'hamarkameratene': 'hamkam',
    'ham-kam': 'hamkam',
    'ham kam': 'hamkam',
    'hamkam': 'hamkam',
    'as far': 'farrabat',
    'asfar': 'farrabat',
    'far': 'farrabat',
    'as far rabat': 'farrabat',
    'asfarrabat': 'farrabat',
    'far rabat': 'farrabat',
    'farrabat': 'farrabat',
    'fc fleury 91': 'fleury91',
    'fc fleury 91 w': 'fleury91',
    'fleury 91': 'fleury91',
    'austria vienna': 'austriawien',
    'austriavienna': 'austriawien',
    'austria wien': 'austriawien',
    'austriawien': 'austriawien',
    'rapid vienna': 'rapidwien',
    'rapidvienna': 'rapidwien',
    'rapid wien': 'rapidwien',
    'rapidwien': 'rapidwien',
    'brighton & hove albion': 'brighton',
    'brightonhovealbion': 'brighton',
    'udg tenerife': 'tenerife',
    'udgtenerife': 'tenerife',
    'costa adeje tenerife': 'tenerife',
    'costaadejetenerife': 'tenerife',
    'lusitania lourosa': 'lusitanialourosa',
    'lusitanialourosa': 'lusitanialourosa',
    'lusitania': 'lusitanialourosa',
    'lamontville golden arrows': 'goldenarrows',
    'lamontvillegoldenarrows': 'goldenarrows',
    'golden arrows': 'goldenarrows',
    'goldenarrows': 'goldenarrows',
    // German 2. Bundesliga / Bundesliga variants
    '1. fc nurnberg': 'nurnberg',
    '1 fc nurnberg': 'nurnberg',
    '1nurnberg': 'nurnberg',
    'fc nurnberg': 'nurnberg',
    'nurnberg': 'nurnberg',
    '1. fc nuremberg': 'nurnberg',
    '1 fc nuremberg': 'nurnberg',
    '1nuremberg': 'nurnberg',
    'fc nuremberg': 'nurnberg',
    'nuremberg': 'nurnberg',
    '1. fc koln': 'koln',
    '1koln': 'koln',
    'fc koln': 'koln',
    'cologne': 'koln',
    '1. fc magdeburg': 'magdeburg',
    '1magdeburg': 'magdeburg',
    'magdeburg': 'magdeburg',
    'vfl wolfsburg': 'wolfsburg',
    'vflwolfsburg': 'wolfsburg',
    'wolfsburg': 'wolfsburg',
    'vfl osnabruck': 'osnabruck',
    'vflosnabruck': 'osnabruck',
    'osnabruck': 'osnabruck',
    // French Cup (Coupe de France) variants
    'aviron bayonnais fc': 'bayonne',
    'aviron bayonnais': 'bayonne',
    'avironbayonnais': 'bayonne',
    'bayonne': 'bayonne',
    'clermont foot 63': 'clermontfoot',
    'clermontfoot63': 'clermontfoot',
    'clermont foot': 'clermontfoot',
    'clermontfoot': 'clermontfoot',
    'red star fc 93': 'redstar',
    'redstar93': 'redstar',
    'red star fc': 'redstar',
    'redstar': 'redstar',
    'us oberlauterbach/eberbach': 'oberlauterbach',
    'oberlauterbacheberbach': 'oberlauterbach',
    'oberlauterbach': 'oberlauterbach',
    'versailles 78': 'versailles',
    'versailles78': 'versailles',
    'versailles': 'versailles',
    'ca pontarlier': 'pontarlier',
    'capontarlier': 'pontarlier',
    'pontarlier': 'pontarlier',
    'union cosnoise': 'cosne',
    'unioncosnoise': 'cosne',
    'cosne ucs football': 'cosne',
    'cosneucsfootball': 'cosne',
    'cosne ucs': 'cosne',
    'la tamponnaise': 'tamponnaise',
    'latamponnaise': 'tamponnaise',
    'stade tamponnaise': 'tamponnaise',
    'stadetamponnaise': 'tamponnaise',
    'voltigeurs de chateaubriant': 'chateaubriant',
    'voltigeursdechateaubriant': 'chateaubriant',
    'chateaubriant': 'chateaubriant',
    'st-ouen laumone': 'saintouenlaumone',
    'saintouenlaumone': 'saintouenlaumone',
    'saintoueniaumone': 'saintouenlaumone',
    'saintpryvesainthilaire': 'saintpryvesainthilaire',
    'stpryvesthilaire': 'saintpryvesainthilaire',
    'stpaulenjarez': 'saintpaulenjarez',
    'saintpaulenjarez': 'saintpaulenjarez',
    'us quevilly': 'quevilly',
    'quevilly': 'quevilly',
    'es thaon': 'thaon',
    'thaon': 'thaon',
    'aj auxerre': 'auxerre',
    'ajauxerre': 'auxerre',
    'auxerre': 'auxerre',
    'as cannes': 'cannes',
    'ascannes': 'cannes',
    'cannes': 'cannes',
    // CAF Champions League variants
    'esperance sportive de tunis': 'esperancetunis',
    'esperancesportivedetunis': 'esperancetunis',
    'esperance de tunis': 'esperancetunis',
    'esperancedetunis': 'esperancetunis',
    'esperance tunis': 'esperancetunis',
    'esperancetunis': 'esperancetunis',
    'es tunis': 'esperancetunis',
    'estunis': 'esperancetunis',
    'esperance': 'esperancetunis',
    'petro de luanda': 'petroluanda',
    'petrodeluanda': 'petroluanda',
    'petro atletico': 'petroluanda',
    'petroatletico': 'petroluanda',
    'atletico petroleos de luanda': 'petroluanda',
    'maghreb as de fes': 'masfes',
    'maghrebasdefes': 'masfes',
    'maghreb de fes': 'masfes',
    'mas fes': 'masfes',
    'masfes': 'masfes',
    'el zamalek': 'zamalek',
    'elzamalek': 'zamalek',
    'zamalek sc': 'zamalek',
    'zamalek': 'zamalek',
    'horoya ac': 'horoya',
    'horoya': 'horoya',
    'heracles almelo': 'heracles',
    'heraclesalmelo': 'heracles',
    'heracles': 'heracles',
    'jong az alkmaar': 'jongaz',
    'jongazalkmar': 'jongaz',
    'jongaz': 'jongaz',
    'al-nassr': 'alnassr',
    'al nassr': 'alnassr',
    'alnassr': 'alnassr',
    'al nasr': 'alnassr',
    'alnasr': 'alnassr',
    'al nassr riyadh': 'alnassr',
    'alnassrriyadh': 'alnassr',
    'al nassr fc': 'alnassr',
    'alnassrfc': 'alnassr',
    'al-fayha': 'alfayha',
    'al fayha': 'alfayha',
    'alfayha': 'alfayha',
    'al-feyha': 'alfayha',
    'al feyha': 'alfayha',
    'alfeyha': 'alfayha',
    'al-feiha': 'alfayha',
    'al feiha': 'alfayha',
    'alfeiha': 'alfayha',
    'al fayha fc': 'alfayha',
    'alfayhafc': 'alfayha',
    'al-hilal': 'alhilal',
    'al hilal': 'alhilal',
    'alhilal': 'alhilal',
    'al hilal sfc': 'alhilal',
    'alhilalsfc': 'alhilal',
    'al hilal riyadh': 'alhilal',
    'alhilalriyadh': 'alhilal',
    'al-ittihad': 'alittihad',
    'al ittihad': 'alittihad',
    'alittihad': 'alittihad',
    'al ittihad jeddah': 'alittihad',
    'alittihadjeddah': 'alittihad',
    'al ittihad club': 'alittihad',
    'alittihadclub': 'alittihad',
    'al-ahli': 'alahli',
    'al ahli': 'alahli',
    'alahli': 'alahli',
    'al ahli saudi': 'alahli',
    'alahlisaudi': 'alahli',
    'al ahli jeddah': 'alahli',
    'alahlijeddah': 'alahli',
    'al ahli sfc': 'alahli',
    'alahlisfc': 'alahli',
    'al-shabab': 'alshabab',
    'al shabab': 'alshabab',
    'alshabab': 'alshabab',
    'al shabab riyadh': 'alshabab',
    'alshababriyadh': 'alshabab',
    'al-ettifaq': 'alettifaq',
    'al ettifaq': 'alettifaq',
    'alettifaq': 'alettifaq',
    'al-ittifaq': 'alettifaq',
    'al ittifaq': 'alettifaq',
    'alittifaq': 'alettifaq',
    'al-taawoun': 'altaawoun',
    'al taawoun': 'altaawoun',
    'altaawoun': 'altaawoun',
    'altawoun': 'altaawoun',
    'al-taawon': 'altaawoun',
    'al taawon': 'altaawoun',
    'altaawon': 'altaawoun',
    'altawon': 'altaawoun',
    'al-qadsiah': 'alqadsiah',
    'al qadsiah': 'alqadsiah',
    'alqadsiah': 'alqadsiah',
    'al-qadisiyah': 'alqadsiah',
    'al qadisiyah': 'alqadsiah',
    'alqadisiyah': 'alqadsiah',
    'al qadisiya': 'alqadsiah',
    'alqadisiya': 'alqadsiah',
    'al-okhdood': 'alokhdood',
    'al okhdood': 'alokhdood',
    'alokhdood': 'alokhdood',
    'al-akhdoud': 'alokhdood',
    'al akhdoud': 'alokhdood',
    'alakhdoud': 'alokhdood',
    'al akhdood': 'alokhdood',
    'alakhdood': 'alokhdood',
    'al-orobah': 'alorobah',
    'al orobah': 'alorobah',
    'alorobah': 'alorobah',
    'al-orouba': 'alorobah',
    'al orouba': 'alorobah',
    'alorouba': 'alorobah',
    'al-kholood': 'alkholood',
    'al kholood': 'alkholood',
    'alkholood': 'alkholood',
    'al-khulood': 'alkholood',
    'al khulood': 'alkholood',
    'alkhulood': 'alkholood',
    'al-hazem': 'alhazem',
    'al hazem': 'alhazem',
    'alhazem': 'alhazem',
    'al-hazm': 'alhazem',
    'al hazm': 'alhazem',
    'alhazm': 'alhazem',
    'al-fateh': 'alfateh',
    'al fateh': 'alfateh',
    'alfateh': 'alfateh',
    'al-raed': 'alraed',
    'al raed': 'alraed',
    'alraed': 'alraed',
    'al-khaleej': 'alkhaleej',
    'al khaleej': 'alkhaleej',
    'alkhaleej': 'alkhaleej',
    'al khaleej saihat': 'alkhaleej',
    'alkhaleejsaihat': 'alkhaleej',
    'al-riyadh': 'alriyadh',
    'al riyadh': 'alriyadh',
    'alriyadh': 'alriyadh',
    'al-wehda': 'alwehda',
    'al wehda': 'alwehda',
    'alwehda': 'alwehda',
    'al wahda mecca': 'alwehda',
    'alwahdamecca': 'alwehda',
    'al-najma': 'alnajma',
    'al najma': 'alnajma',
    'alnajma': 'alnajma',
    'damac': 'damac',
    'damac fc': 'damac',
    'damacfc': 'damac',
    'dhamk': 'damac',
    'neom': 'neom',
    'neom sc': 'neom',
    'neomsc': 'neom',
    'athletic club': 'athletic bilbao',
    'athletic bilbao': 'athletic bilbao',
    'atletico de madrid': 'atletico madrid',
    'atletico madrid': 'atletico madrid',
    'atlético de madrid': 'atletico madrid',
    'man united': 'manchester united',
    'man utd': 'manchester united',
    'manchester utd': 'manchester united',
    'man city': 'manchester city',
    'nottm forest': 'nottingham forest',
    'nottmforest': 'nottingham forest',
    "nott'm forest": 'nottingham forest',
    'wolverhampton wanderers': 'wolverhampton',
    'wolves': 'wolverhampton',
    'sheff utd': 'sheffield united',
    'sheffutd': 'sheffield united',
    'sheff wed': 'sheffield wednesday',
    'sheffwed': 'sheffield wednesday',
    'az alkmaar': 'az',
    'azalkmaar': 'az',
    'azalkmar': 'az',
    'psv eindhoven': 'psv',
    'psveindhoven': 'psv',
    'nec nijmegen': 'nec',
    'necnijmegen': 'nec',
    'rkc waalwijk': 'rkc',
    'rkcwaalwijk': 'rkc',
    'rkcwalwijk': 'rkc',
    'nac breda': 'nac',
    'nacbreda': 'nac',
    'stade rennais': 'rennes',
    'staderennais': 'rennes',
    'spurs': 'tottenham',
    'tottenham hotspur': 'tottenham',
    'paris sg': 'psg',
    'paris saint germain': 'psg',
    'paris saint-germain': 'psg',
    'bayern munich': 'bayern',
    'fc bayern': 'bayern',
    'bayern munchen': 'bayern',
    'borussia dortmund': 'dortmund',
    'inverness ct': 'inverness',
    'invernessct': 'inverness',
    'inverness caledonian thistle': 'inverness',
    'invernesscaledonianthistle': 'inverness',
    'inverness caledonian': 'inverness',
    'invernesscaledonian': 'inverness',
    'inverness': 'inverness',
    'kasimpasa': 'kasimpasa',
    'kasımpaşa': 'kasimpasa',
    'kasımpasa': 'kasimpasa',
    'bvb': 'dortmund',
    "borussia m'gladbach": 'monchengladbach',
    'borussia mgladbach': 'monchengladbach',
    'borussia monchengladbach': 'monchengladbach',
    'borussia mönchengladbach': 'monchengladbach',
    'mönchengladbach': 'monchengladbach',
    'gladbach': 'monchengladbach',
    'alaves': 'alaves',
    'deportivo alaves': 'alaves',
    'deportivo alavés': 'alaves',
    'alavés': 'alaves',
    'deportivo a coruna': 'deportivo',
    'deportivo la coruna': 'deportivo',
    'deportivo de la coruna': 'deportivo',
    'depor': 'deportivo',
    'fenerbahce': 'fenerbahce',
    'fenerbahçe': 'fenerbahce',
    'fenerbahçe sk': 'fenerbahce',
    'amed sportif': 'amed',
    'amed sfk': 'amed',
    'caykur rizespor': 'rizespor',
    'rizespor': 'rizespor',
    'tsg hoffenheim': 'hoffenheim',
    'hoffenheim': 'hoffenheim',
    '1. fc union berlin': 'union berlin',
    'union berlin': 'union berlin',
    'sc paderborn 07': 'paderborn',
    'paderborn': 'paderborn',
    'sv elversberg': 'elversberg',
    'sporting cp': 'sporting',
    'sporting lisbon': 'sporting',
    'vitoria de guimaraes': 'vitoria guimaraes',
    'vitoria guimaraes': 'vitoria guimaraes',
    'fc porto': 'porto',
    porto: 'porto',
};

/** Known first-division clubs — matches under .1 without a club on this list get demoted */
const TOP_FLIGHT_CLUBS = {
    'ita.1': new Set(['inter','milan','ac milan','juventus','napoli','roma','as roma','lazio','atalanta','fiorentina','bologna','torino','genoa','cagliari','udinese','verona','hellas verona','empoli','monza','lecce','frosinone','sassuolo','como','parma','venezia','cremonese','pisa','salernitana','spezia','sampdoria','benevento','crotone','spal','chievo']),
    'esp.1': new Set(['real madrid','barcelona','barca','atletico madrid','atletico de madrid','sevilla','real sociedad','villarreal','athletic bilbao','athletic club','real betis','betis','osasuna','getafe','celta','celta vigo','levante','mallorca','girona','rayo vallecano','rayo','valencia','espanyol','alaves','deportivo alaves','elche','cadiz','granada','valladolid','leganes','las palmas','almeria','villarreal cf','real oviedo','oviedo']),
    'eng.1': new Set(['arsenal','chelsea','liverpool','manchester city','manchester united','tottenham','newcastle','aston villa','brighton','west ham','crystal palace','fulham','brentford','wolves','wolverhampton','everton','nottingham forest','bournemouth','southampton','leicester','ipswich','burnley','sheffield united','luton','leeds','watford','norwich','hull','hull city','coventry','coventry city']),
    'ger.1': new Set(['bayern','dortmund','leverkusen','bayer leverkusen','rb leipzig','leipzig','stuttgart','eintracht frankfurt','frankfurt','wolfsburg','freiburg','hoffenheim','monchengladbach','gladbach','mainz','augsburg','werder bremen','bremen','union berlin','bochum','heidenheim','st pauli','holstein kiel','koln','cologne','hertha','schalke','schalke 04','hamburg','hamburger sv']),
    'fra.1': new Set(['psg','marseille','monaco','lyon','lille','nice','rennes','lens','strasbourg','nantes','montpellier','reims','toulouse','brest','angers','auxerre','le havre','saint etienne','st etienne','metz','clermont','lorient','troyes']),
    'por.1': new Set(['benfica','porto','sporting','braga','guimaraes','vitoria guimaraes','boavista','famalicao','moreirense','casa pia','estoril','arouca','rio ave','gil vicente','santa clara','nacional','tondela','chaves','vizela','portimonense','farense']),
    'ned.1': new Set(['ajax','psv','feyenoord','az','az alkmaar','twente','utrecht','heerenveen','groningen','sparta rotterdam','sparta','willem ii','nec','nijmegen','go ahead eagles','fortuna sittard','heracles','pec zwolle','zwolle','excelsior','volendam','rkc','waalwijk','almere']),
    'tur.1': new Set(['galatasaray','fenerbahce','fenerbahçe','besiktas','beşiktaş','trabzonspor','istanbul basaksehir','basaksehir','başakşehir','kasimpasa','kasımpaşa','alanyaspor','rizespor','caykur rizespor','çaykur rizespor','antalyaspor','gaziantep','gaziantep fk','konyaspor','samsunspor','kayserispor','goztepe','göztepe','eyupspor','eyüpspor','karagumruk','fatih karagumruk','fatih karagümrük','kocaelispor','genclerbirligi','gençlerbirliği']),
    'bih.1': new Set(['zrinjski','zrinjski mostar','borac','borac banja luka','sarajevo','fk sarajevo','velez','velez mostar','zeljeznicar','siroki brijeg','posusje','sloga doboj','sloga','igman konjic','igman','radnik bijeljina','radnik','gosk gabela','gosk','sloboda tuzla','sloboda','tuzla city']),
    'aut.1': new Set(['salzburg','red bull salzburg','sturm graz','lask','lask linz','rapid wien','rapid vienna','austria wien','austria vienna','wolfsberger ac','wac','tsv hartberg','hartberg','austria klagenfurt','blau-weiss linz','blau weiss linz','bw linz','altach','scr altach','rheindorf altach','wsg tirol','tirol','grazer ak','gak','austria lustenau','sv ried','ried','admira wacker']),
    'kvx.1': new Set(['ballkani','fc ballkani','drita','fc drita','prishtina','fc prishtina','llapi','kf llapi','gjilani','sc gjilani','ferizaj','dukagjini','malisheva','suhareka','fushe kosova','fushë kosova','trepca 89','trepça 89']),
    'mex.1': new Set(['america','club america','chivas','guadalajara','cruz azul','pumas','pumas unam','unam','tigres','tigres uanl','monterrey','rayados','toluca','pachuca','santos laguna','santos','leon','club leon','atlas','necaxa','queretaro','tijuana','xolos','juarez','fc juarez','mazatlan','puebla','atletico san luis','san luis'])
};

/**
 * Dynamic, standings-backed roster registry: Map<league_slug, Set<normalizedClubName>>.
 * Automatically populated whenever standings are synced or hydrated from MongoDB so
 * promoted and relegated clubs across leagues are classified accurately across seasons
 * without waiting for manual edits to TOP_FLIGHT_CLUBS.
 */
const DYNAMIC_LEAGUE_CLUBS = new Map();

function isReserveOrFeederClubName(rawName = '') {
    const s = String(rawName || '').trim();
    if (!s) return false;
    return isReserveOrBTeamName(s) || /^jong\s+/i.test(s) || /\b(next\s+gen|futuro|b\s+team)\b/i.test(s);
}

function normalizeRosterClubName(rawName = '') {
    if (!rawName) return '';
    // Apply alias on spaced lowercase first (TEAM_NAME_ALIASES keys contain spaces like "atletico de madrid")
    const spaced = String(rawName)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    const aliased = applyTeamAlias(spaced);
    const base = applyTeamAlias(normalizeTeamName(aliased));
    return String(base || '').toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

function clubMatchesDynamicSet(rawName = '', clubSet = null) {
    if (!clubSet || clubSet.size === 0) return false;
    if (isReserveOrFeederClubName(rawName)) return false;
    const norm = normalizeRosterClubName(rawName);
    if (!norm) return false;
    if (clubSet.has(norm)) return true;
    for (const club of clubSet) {
        if (!club) continue;
        if (norm === club) return true;
        if (club.length >= 4 && norm.length >= 4 && (norm.includes(club) || club.includes(norm))) {
            return true;
        }
    }
    return false;
}

/**
 * Update the in-memory dynamic roster for a league slug from an array of club names
 * or standing entry objects.
 */
function updateDynamicLeagueRoster(leagueSlug, clubNames = []) {
    const slug = String(leagueSlug || '').trim().toLowerCase();
    if (!slug) return 0;
    const list = Array.isArray(clubNames) ? clubNames : Array.from(clubNames || []);
    const excludeReserveTeams = /\.(?:1|2|3|4|5|lower)$/.test(slug);
    const nextSet = new Set();
    for (const item of list) {
        const raw = typeof item === 'string'
            ? item
            : (item?.club?.display_name || item?.display_name || item?.name || '');
        if (excludeReserveTeams && isReserveOrFeederClubName(raw)) continue;
        const norm = normalizeRosterClubName(raw);
        if (norm) nextSet.add(norm);
    }
    if (nextSet.size === 0) return 0;
    DYNAMIC_LEAGUE_CLUBS.set(slug, nextSet);
    return nextSet.size;
}

/**
 * Hydrate DYNAMIC_LEAGUE_CLUBS from the latest season_year SoccerStanding documents in MongoDB.
 */
async function refreshDynamicLeagueRostersFromDb() {
    try {
        const docs = await SoccerStanding.find({ 'entries.0': { $exists: true } })
            .select('league_slug season_year group_id entries.club.display_name last_synced_at')
            .sort({ season_year: -1, last_synced_at: -1 })
            .lean();
        if (!Array.isArray(docs) || docs.length === 0) return 0;

        const bySlug = new Map();
        for (const doc of docs) {
            const slug = String(doc?.league_slug || '').trim().toLowerCase();
            if (!slug || !Array.isArray(doc.entries) || doc.entries.length === 0) continue;
            const year = Number(doc.season_year) || 0;
            const existing = bySlug.get(slug);
            if (!existing) {
                bySlug.set(slug, {
                    seasonYear: year,
                    hasOverall: doc.group_id === 'overall',
                    names: doc.entries.map(e => e?.club?.display_name).filter(Boolean)
                });
            } else if (year === existing.seasonYear) {
                if (doc.group_id === 'overall' && !existing.hasOverall) {
                    existing.hasOverall = true;
                    existing.names = doc.entries.map(e => e?.club?.display_name).filter(Boolean);
                } else if (!existing.hasOverall && doc.group_id !== 'overall') {
                    for (const e of doc.entries) {
                        if (e?.club?.display_name) existing.names.push(e.club.display_name);
                    }
                }
            }
        }

        let updatedLeagues = 0;
        for (const [slug, info] of bySlug.entries()) {
            if (info.names.length >= 6 && updateDynamicLeagueRoster(slug, info.names) > 0) {
                updatedLeagues++;
            }
        }
        return updatedLeagues;
    } catch (err) {
        console.warn('[DynamicRoster] Failed to refresh league rosters from DB:', err.message);
        return 0;
    }
}

function hasTopFlightRoster(slug = '') {
    const sLower = String(slug || '').trim().toLowerCase();
    if (!sLower) return false;
    if (TOP_FLIGHT_CLUBS[sLower]) return true;
    const liveTop = DYNAMIC_LEAGUE_CLUBS.get(sLower);
    if (liveTop && liveTop.size >= 10) return true;
    if (/\.1$/.test(sLower) && !sLower.includes('.w.')) {
        const prefix = sLower.replace(/\.1$/, '');
        const d2 = DYNAMIC_LEAGUE_CLUBS.get(`${prefix}.2`);
        const d3 = DYNAMIC_LEAGUE_CLUBS.get(`${prefix}.3`);
        if ((d2 && d2.size > 0) || (d3 && d3.size > 0)) return true;
    }
    return false;
}

/**
 * If a non-cup .1 match contains a club known to be in that country's .2 or .3 division
 * (from dynamic standings or static lower-tier lists) and both clubs are NOT confirmed
 * in the live .1 standings table, return that lower-tier slug (e.g. 'eng.2', 'tur.2').
 */
function findLowerTierSlugForTopFlight(topSlug = '', homeName = '', awayName = '') {
    const sLower = String(topSlug || '').trim().toLowerCase();
    if (!sLower || !/\.1$/.test(sLower) || sLower.includes('.w.')) return null;

    const liveTop = DYNAMIC_LEAGUE_CLUBS.get(sLower);
    const hasLiveTop = Boolean(liveTop && liveTop.size >= 10);
    const homeInLiveTop = hasLiveTop ? clubMatchesDynamicSet(homeName, liveTop) : false;
    const awayInLiveTop = hasLiveTop ? clubMatchesDynamicSet(awayName, liveTop) : false;

    // If BOTH clubs are confirmed in the live current-season top-flight table, never demote
    // (protects newly promoted clubs while a stale .2 table still contains them).
    if (homeInLiveTop && awayInLiveTop) return null;

    const staticList = TOP_FLIGHT_CLUBS[sLower];
    const isStaticTopClub = (raw) => {
        if (!staticList) return false;
        const n = normalizeRosterClubName(raw);
        if (!n || isReserveOrFeederClubName(raw)) return false;
        if (staticList.has(n)) return true;
        for (const c of staticList) {
            const cNorm = String(c).replace(/[^a-z0-9]/g, '');
            if (!cNorm) continue;
            if (n === cNorm || (cNorm.length >= 4 && (n.includes(cNorm) || cNorm.includes(n)))) return true;
        }
        return false;
    };

    const prefix = sLower.replace(/\.1$/, '');
    for (const tierSlug of [`${prefix}.2`, `${prefix}.3`]) {
        const tierSet = DYNAMIC_LEAGUE_CLUBS.get(tierSlug);
        if (tierSet && tierSet.size > 0) {
            const homeInTier = !homeInLiveTop && clubMatchesDynamicSet(homeName, tierSet);
            const awayInTier = !awayInLiveTop && clubMatchesDynamicSet(awayName, tierSet);
            if (homeInTier || awayInTier) {
                // Protect promoted .1 clubs when one side is an established .1 club not in .2/.3
                // and both are recognized in static TOP_FLIGHT_CLUBS[sLower].
                const homeExclusiveTop = isStaticTopClub(homeName) && !homeInTier;
                const awayExclusiveTop = isStaticTopClub(awayName) && !awayInTier;
                if ((homeExclusiveTop && isStaticTopClub(awayName)) || (awayExclusiveTop && isStaticTopClub(homeName))) {
                    return null;
                }
                return tierSlug;
            }
        }
    }

    // Static Turkish TFF 1. Lig fallback (only for clubs not confirmed in live tur.1;
    // TFF 2. Lig clubs demote to tur.lower here and upgrade to tur.3 via inferCountryFromTeamNames)
    if (sLower === 'tur.1') {
        const homeInStatic2 = !homeInLiveTop && matchesTurkishClubList(homeName, _FOLDED_TURKISH_SECOND_TIER);
        const awayInStatic2 = !awayInLiveTop && matchesTurkishClubList(awayName, _FOLDED_TURKISH_SECOND_TIER);
        if (homeInStatic2 || awayInStatic2) return 'tur.2';
    }

    return null;
}

/** Explicit Turkish TFF 1. Lig (tur.2) and TFF 2. Lig (tur.3) club lists */
const TURKISH_SECOND_TIER_CLUBS = new Set([
    'sariyer', 'sarıyer', 'istanbulspor', 'pendikspor', 'ankaragucu', 'mke ankaragucu',
    'umraniyespor', 'ümraniyespor', 'sakaryaspor', 'bandirmaspor', 'bandırmaspor',
    'boluspor', 'erzurumspor', 'keciorengucu', 'keçiörengücü', 'manisa', 'manisa fk',
    'corum', 'çorum', 'corum fk', 'çorum fk', 'igdir', 'ığdır', 'igdir fk', 'ığdır fk',
    'amed', 'amedspor', 'amed sk', 'esenler erokspor', 'erokspor', 'sanliurfaspor',
    'şanlıurfaspor', 'adanaspor', 'yeni malatyaspor', 'adana demirspor', 'hatayspor',
    'sivasspor', 'bodrum', 'bodrum fk', 'bodrumspor', 'serik belediyespor', 'vanspor'
]);

const TURKISH_THIRD_TIER_CLUBS = new Set([
    'iskenderunspor', 'erbaaspor', 'mus spor', 'muşspor', 'fethiyespor',
    'giresunspor', 'altay', 'bursaspor', 'altinordu', 'altınordu', 'menemen',
    'kastamonuspor', 'batman petrolspor', 'elazigspor', 'elazığspor', 'karacabey',
    '68 aksaray', 'beyoglu yeni carsi', '1461 trabzon', 'ankara demirspor',
    'somaspor', 'karaman fk', 'bucaspor 1928', 'inegolspor', 'arnavutkoy',
    'kırklarelispor', 'kirklarelispor', 'ispata 32', 'isparta 32', 'adana 01'
]);

function foldTurkishText(str = '') {
    return String(str || '')
        .replace(/İ/g, 'i')
        .replace(/I/g, 'i')
        .replace(/ı/g, 'i')
        .replace(/[şŞ]/g, 's')
        .replace(/[ğĞ]/g, 'g')
        .replace(/[çÇ]/g, 'c')
        .replace(/[üÜ]/g, 'u')
        .replace(/[öÖ]/g, 'o')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

const _FOLDED_TURKISH_SECOND_TIER = Array.from(new Set(Array.from(TURKISH_SECOND_TIER_CLUBS).map(foldTurkishText).filter(Boolean)));
const _FOLDED_TURKISH_THIRD_TIER = Array.from(new Set(Array.from(TURKISH_THIRD_TIER_CLUBS).map(foldTurkishText).filter(Boolean)));

function matchesTurkishClubList(rawName = '', foldedList = []) {
    const folded = foldTurkishText(rawName);
    if (!folded) return false;
    const compact = folded.replace(/\s+/g, '');
    for (const club of foldedList) {
        const clubCompact = club.replace(/\s+/g, '');
        if (folded === club || compact === clubCompact) return true;
        if (club.length >= 5 && (folded.includes(club) || compact.includes(clubCompact))) return true;
    }
    return false;
}

function resolveTurkishTierFromTeams(homeName = '', awayName = '', currentSlug = '') {
    const s = String(currentSlug || '').trim().toLowerCase();
    // Never override cup, women, youth, continental, or other established country leagues
    if (s && s !== 'tur.1' && s !== 'tur.lower' && s !== 'tur' && s !== 'other') return currentSlug;
    // If live tur.1 standings confirm BOTH clubs are currently in Süper Lig, never demote via stale static lists
    const liveTur1 = DYNAMIC_LEAGUE_CLUBS.get('tur.1');
    if (s === 'tur.1' && liveTur1 && liveTur1.size >= 10 && clubMatchesDynamicSet(homeName, liveTur1) && clubMatchesDynamicSet(awayName, liveTur1)) {
        return currentSlug;
    }
    if (matchesTurkishClubList(homeName, _FOLDED_TURKISH_THIRD_TIER) || matchesTurkishClubList(awayName, _FOLDED_TURKISH_THIRD_TIER)) {
        return 'tur.3';
    }
    if (matchesTurkishClubList(homeName, _FOLDED_TURKISH_SECOND_TIER) || matchesTurkishClubList(awayName, _FOLDED_TURKISH_SECOND_TIER)) {
        return 'tur.2';
    }
    return currentSlug;
}

function cleanCompetitionName(name, slug = '', country = '') {
    if (!name) return '';
    let cleaned = String(name).trim();
    // Collapse duplicate adjacent words: e.g. "Friendlies Friendlies" -> "Friendlies"
    cleaned = cleaned.replace(/\b([A-Za-z]+)(?:\s+\1\b)+/gi, '$1');
    // Unify redundant country-prefixed Baller League UK titles ("England Baller League UK" -> "Baller League UK")
    cleaned = cleaned.replace(/^england\s+(baller\s+league(?:\s+uk)?)$/i, '$1');

    // Cyprus 1st Division / 2nd Division / Cup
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

    // Append (Women) to non-English / unlabelled women's competitions unless "Women" / "Women's" is already in the name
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

function applyTeamAlias(normalized = '') {
    const n = String(normalized || '').trim().toLowerCase();
    if (!n) return n;
    if (TEAM_NAME_ALIASES[n]) return TEAM_NAME_ALIASES[n];
    // Word-boundary prefix match only (never bare substring .includes(k), which turns "Warri Wolves" into "wolverhampton"!)
    for (const [k, v] of Object.entries(TEAM_NAME_ALIASES)) {
        if (n === k || n.startsWith(k + ' ')) return v;
    }
    return n;
}

/** Returns true if the match belongs in the top-flight division for this slug */
function hasTopFlightClub(slug, homeName, awayName) {
    const sLower = String(slug || '').trim().toLowerCase();
    const list = TOP_FLIGHT_CLUBS[sLower];
    const liveTop = DYNAMIC_LEAGUE_CLUBS.get(sLower);
    const hasLiveTop = Boolean(liveTop && liveTop.size >= 10);

    // If a non-cup .1 match contains a club known to be in .2/.3 (dynamic or static)
    // and both clubs are not confirmed in live .1, reject from top flight.
    if (findLowerTierSlugForTopFlight(sLower, homeName, awayName)) {
        return false;
    }

    // Authoritative live current-season standings table (size >= 10):
    // newly promoted clubs are accepted and relegated clubs dropped from the table are excluded.
    // When a complete domestic .1 table (size >= 12) is loaded, require BOTH teams to belong
    // to the live .1 table so a mis-tagged lower-tier or cup match never leaks into .1.
    if (hasLiveTop) {
        const homeInLive = clubMatchesDynamicSet(homeName, liveTop);
        const awayInLive = clubMatchesDynamicSet(awayName, liveTop);
        if (liveTop.size >= 12 && /\.1$/.test(sLower) && !sLower.includes('.w.')) {
            return homeInLive && awayInLive;
        }
        return homeInLive || awayInLive;
    }

    if (!list) return true; // unknown leagues without dynamic roster: don't filter
    const h = applyTeamAlias(normalizeTeamName(homeName));
    const a = applyTeamAlias(normalizeTeamName(awayName));
    const hit = (name, rawName) => {
        if (!name) return false;
        // Specific lower-division clubs that share substrings/cities with top flight clubs must not match
        if (sLower === 'bih.1' && (name.includes('slavija') || name.includes('zvijezda 09') || name.includes('potkozarje'))) return false;
        if (sLower === 'tur.1' && (
            name.includes('iskenderun') || name.includes('erbaaspor') || name.includes('mus spor') || name.includes('fethiye') ||
            matchesTurkishClubList(rawName, _FOLDED_TURKISH_SECOND_TIER) ||
            matchesTurkishClubList(rawName, _FOLDED_TURKISH_THIRD_TIER)
        )) return false;
        if (sLower === 'aut.1' && (name.includes('liefering') || name.includes('stripfing') || name.includes('first vienna') || name.includes('fac wien'))) return false;
        if (list.has(name)) return true;
        for (const club of list) {
            const clubCompact = club.replace(/\s+/g, '');
            if (name === clubCompact || name.includes(club) || club.includes(name) ||
                (clubCompact.length >= 4 && name.length >= 4 && (name.includes(clubCompact) || clubCompact.includes(name)))) {
                return true;
            }
        }
        return false;
    };
    return hit(h, homeName) || hit(a, awayName);
}

/** Demote .1 slug to .lower when neither side is a known first-division club */

/** Distinctive club name fragments → ISO-style country prefix for slug correction */
const TEAM_COUNTRY_HINTS = [
    // Brazil
    [/londrina|n[aá]utico|chapecoense|criciuma|guarani|operario|sport recife|vila nova|ponte preta|crb|csa|remov|sampaio corr[eê]a|botafogo.?sp|ituano|novorizontino/i, 'bra'],
    // Bolivia
    [/always ready|independiente petrolero|the strongest|bolivar|blooming|oriente petrolero|guabira|jorge wilstermann|nacional potosi|real tomayapo|real santa cruz|universitario de vinto|san antonio bulo bulo|royal pari|real oruro/i, 'bol'],
    // Mexico expansion
    [/leones negros|atletico morelia|atletico la paz|dorados de sinaloa|mineros de zacatecas|alebrijes|correcaminos|cancun fc|tapatio|venados|celaya|tepatitlan|cimarrones|tlaxcala/i, 'mex.2'],
    // Mexico senior (avoid mis-slotting into women or foreign leagues)
    [/\bpumas\s*unam|\btigres\s*uanl|\bclub\s*america\b|\bchivas\b|\bguadalajara\b|\bmonterrey\b|\bcruz\s*azul\b|\bsantos\s*laguna\b|\btoluca\b|\bleon\b(?!esa)|\bpachuca\b|\bnecaxa\b|\batlas\b|\bmazatlan\b|\bqueretaro\b|\btijuana\b|\bjuarez\b/i, 'mex'],
    // Japan
    [/vissel kobe|cerezo osaka|gamba osaka|kawasaki frontale|yokohama f.?marinos|urawa red|sanfrecce hiroshima|kashima antlers|nagoya grampus|fc tokyo|machida zelvia|albirex niigata|avispa fukuoka|kyoto sanga|shonan bellmare|consadole sapporo|kashiwa reysol|tokyo verdy|jubilo iwata|sagan tosu/i, 'jpn'],
    // El Salvador
    [/isidro metap[aá]n|platense municipal|alianza fc|\bfas\b|\b(?:cd\s+)?aguila\b(?!s)|municipal limeno|firpo|once deportivo/i, 'slv'],
    // Romania
    [/botosani|otelul|galati|cfr cluj|fcsb|rapid bucuresti|universitatea craiova|sepsi|farul/i, 'rou'],
    // Egypt
    [/al ahly|zamalek|pyramids|zed fc|\bzed\b|samanod|al masry|al mokawloon|enppi|ceramica cleopatra|future fc|national bank/i, 'egy'],
    // Serbia
    [/napredak|partizan|crvena zvezda|red star belgrade|fk crvena|ofk bor|vojvodina|tsc backa|cukaricki|radnicki/i, 'srb'],
    // France
    [/paris 13|red star fc|stade lavallois|\blaval\b|racing chambery|st\. omer|af vire|sedan|bourges|saint-renan|seyssinet|niort st\. florent|juventus de papus|tamponnaise|val yerres|cosne/i, 'fra'],
    // Peru
    [/comerciantes unidos|sport boys|universitario de deportes|alianza lima|sporting cristal|fbc melgar|\bmelgar\b|cienciano|cusco fc|cesar vallejo|adt tarma|deportivo garcilaso|cajamarca|los chankas|carlos mannucci|juan pablo|alianza atletico/i, 'per'],
    // Indonesia
    [/persija|persib|persebaya|arema|bali united|psm makassar|borneo|persita|persik|madura united/i, 'idn'],
    // Denmark
    [/hvidovre|aarfus|aarhus|fc copenhagen|brondby|midtjylland|nordsjaelland|randers|viborg|silkeborg|agf/i, 'den'],
    // Colombia
    [/america de cali|deportivo cali|atletico nacional|millonarios|independiente medellin|junior barranquilla|santa fe/i, 'col'],
    // Nigeria (NPFL)
    [/enugu rangers|rangers international|rivers united|rivers utd|enyimba|shooting stars|plateau united|plateau utd|remo stars|kwara united|kwara utd|bendel insurance|kano pillars|el-kanemi|abia warriors|lobi stars|heartland|sunshine stars|katsina united|katsina utd|bayelsa united|bayelsa utd|akwa united|akwa utd|nasarawa united|nasarawa utd|niger tornadoes|ikorodu city|warri wolves|wikki tourists|npfl/i, 'nga'],
    // Kosovo
    [/ballkani|drita|prishtina|llapi|gjilani|ferizaj|dukagjini|malisheva|suhareka|fush[eë] kosov[aë]|trep[cç]a/i, 'kvx'],
    // Austria lower / second tier
    [/liefering|stripfing|first vienna|fac wien|floridsdorfer|lafnitz|sv horn|amstetten|bregenz|voitsberg|kapfenberg/i, 'aut.2'],
    // Bosnia second tier (RS / FBiH)
    [/zvijezda 09|potkozarje|slavija sarajevo|drina zvornik|stupcanica|celik zenica|jedinstvo bihac|buducnost banovici|gradina|tosk tesanj/i, 'bih.2'],
];

/**
 * If both clubs clearly belong to country X but slug is country Y, return corrected slug.
 */
function inferCountryFromTeamNames(homeName = '', awayName = '', currentSlug = '') {
    const blob = `${homeName} ${awayName}`;

    // Turkish TFF 1. Lig (tur.2) and TFF 2. Lig (tur.3) clubs must never stay in tur.1 or generic tur.lower
    const turTier = resolveTurkishTierFromTeams(homeName, awayName, currentSlug);
    if (turTier && turTier !== currentSlug) {
        return turTier;
    }

    // Japan Women's WE League clubs
    if (/inac kobe|cerezo osaka sakai|urawa reds ladies|tokyo verdy beleza|omiya ardija ventus|albirex niigata ladies|nagano parceiro w|elfen saitama|nojima stella|mynavi sendai|nadeshiko/i.test(blob)) {
        return 'jpn.w.1';
    }

    // Bolivia clubs
    if (/always ready|independiente petrolero|the strongest|bolivar|blooming|oriente petrolero|guabira|jorge wilstermann|nacional potosi|real tomayapo|real santa cruz|universitario de vinto|san antonio bulo bulo|royal pari|real oruro/i.test(blob)) {
        return (String(currentSlug || '').includes('copa') || /copa/i.test(blob)) ? 'bol.copa' : 'bol.1';
    }

    // Mexican second-tier expansion clubs
    if (/leones negros|atletico morelia|atletico la paz|dorados de sinaloa|mineros de zacatecas|alebrijes|correcaminos|cancun fc|tapatio|venados|celaya|tepatitlan|cimarrones|tlaxcala/i.test(blob)) {
        return 'mex.2';
    }

    // American Concacaf teams mistakenly placed in AFCON (caf.nations) or UEFA Nations League (uefa.nations)
    if (String(currentSlug || '') === 'caf.nations' || String(currentSlug || '') === 'uefa.nations' || String(currentSlug || '').includes('nations')) {
        const CONCACAF_RE = /\b(curacao|curaçao|panama|bermuda|saint\s*lucia|st\.?\s*lucia|puerto\s*rico|dominica|dominican\s*republic|grenada|saint\s*kitts|st\.?\s*kitts|saint\s*martin|st\.?\s*martin|sint\s*maarten|el\s*salvador|jamaica|haiti|trinidad|costa\s*rica|honduras|guatemala|suriname|guyana|barbados|aruba|antigua|belize|bahamas|cayman|anguilla|turks|bonaire|nicaragua|cuba|martinique|guadeloupe)\b/i;
        if (CONCACAF_RE.test(blob)) return 'concacaf.nations';
    }

    const hits = new Map();
    for (const [re, prefix] of TEAM_COUNTRY_HINTS) {
        if (re.test(blob)) hits.set(prefix, (hits.get(prefix) || 0) + 1);
    }
    if (!hits.size) return currentSlug;
    // Prefer the country with most hits
    let best = null; let bestN = 0;
    for (const [p, n] of hits) {
        if (n > bestN) { best = p; bestN = n; }
    }
    if (!best) return currentSlug;
    const current = String(currentSlug || '').split('.')[0];
    if (current === best) return currentSlug;
    // Don't override UEFA/FIFA continental or established European leagues with foreign club hints
    if (/^(uefa|fifa|caf|afc|conmebol|concacaf)/i.test(String(currentSlug || ''))) return currentSlug;
    if (hasTopFlightRoster(currentSlug) && hasTopFlightClub(currentSlug, homeName, awayName)) return currentSlug;
    if ((best === 'mex' || best === 'slv') && /^(esp|eng|ita|ger|fra|por|ned|sco|bel|tur|aut|den|swe|nor|srb|bih|cro|gre|rus|ukr|pol|cui|sui)\.(?:2|3|4|lower)/i.test(String(currentSlug || ''))) return currentSlug;
    // Preserve tier if present
    const tier = (String(currentSlug || '').match(/\.(\w+)$/) || [])[1] || '1';
    const isWomen = /\.w\.|women/i.test(String(currentSlug || '') + blob);
    if (isWomen) return `${best}.w.1`;
    // Map known second tiers lightly
    if (tier === '2' || tier === '3' || tier === 'lower') return `${best}.${tier}`;
    // Brazilian Serie B club hints should map to bra.2 even if falsely tagged as ita.1
    if (best === 'bra' && /londrina|n[aá]utico|operario|vila nova|crb|ituano|novorizontino|ponte preta/i.test(blob)) {
        return 'bra.2';
    }
    return `${best}.1`;
}

function looksLikeWrongCountryForSlug(slug, homeName, awayName, leagueName = '') {
    const s = String(slug || '').toLowerCase();
    const blob = `${homeName || ''} ${awayName || ''} ${leagueName || ''}`.toLowerCase();
    if (s.startsWith('nor.') && /skopje|shkendija|shk[eë]ndija|bregalnica|sileks|renova|struga|rabotni|vardar|tetovo|haracine|haracin/i.test(blob)) {
        return 'mkd.1';
    }
    if ((s.includes('conmebol') || /south america/i.test(leagueName || '')) &&
        /wanderers|lerumo|orbit college|cape town|stellenbosch|kaizer|orlando pirates|mamelodi|maritzburg|chippa|golden arrows|amazulu|sekhukhune|richards bay|polokwane/i.test(blob)) {
        return 'rsa.1';
    }
    if (s === 'tur.1' && /gemlik|sumerbey|aliaga|karabuk idman|idmanyurdu/i.test(blob) &&
        !/galatasaray|fenerbahce|besiktas|beşiktaş|trabzonspor|basaksehir|başakşehir|kasimpasa|konyaspor|rizespor|gaziantep/i.test(blob)) {
        return 'tur.lower';
    }
    return null;
}

function demoteIfNotTopFlight(slug, homeName, awayName, leagueName = '') {
    const redirected = looksLikeWrongCountryForSlug(slug, homeName, awayName, leagueName);
    if (redirected) return redirected;
    if (!slug || !/\.1$/.test(slug)) return slug;
    const sLower = String(slug).trim().toLowerCase();
    if (sLower.includes('.w.')) return slug;
    if (!hasTopFlightRoster(sLower)) return slug;

    // Lower-tier roster match (.2 / .3 from live standings or static fallback) routes directly to that tier
    const lowerTierSlug = findLowerTierSlugForTopFlight(sLower, homeName, awayName);
    if (lowerTierSlug) {
        return lowerTierSlug;
    }

    // Explicit top-flight league title always keeps .1 if present
    if (/serie a\b|la\s*liga|laliga ea|premier league|\bpl\b|bundesliga|ligue 1|eredivisie|primeira liga|belgian pro league|jupiler pro league/i.test(leagueName || '')) {
        if (sLower === 'bel.1' && /belgian pro league|jupiler pro league/i.test(leagueName || '')) return slug;
        // still require at least one known club — otherwise LiveScore mislabeled the stage
        if (hasTopFlightClub(sLower, homeName, awayName)) return slug;
        return slug.replace(/\.1$/, '.lower');
    }
    if (hasTopFlightClub(sLower, homeName, awayName)) return slug;
    return slug.replace(/\.1$/, '.lower');
}

const SENIOR_CONTINENTAL_SLUGS = new Set([
    'uefa.champions', 'uefa.europa', 'uefa.europa.conf', 'uefa.super_cup',
    'caf.champions', 'caf.confed', 'afc.champions', 'afc.cup',
    'conmebol.libertadores', 'conmebol.sudamericana', 'concacaf.champions',
    'intl.friendly'
]);

function isSeniorTopLeagueSlug(slug = '') {
    const s = String(slug || '').trim().toLowerCase();
    if (!s || s.includes('.w.') || s.includes('youth') || s.includes('u19') || s.includes('u21') || s.includes('u23') || s.includes('u18') || s.includes('u17')) {
        return false;
    }
    return /\.[1]$/.test(s) || SENIOR_CONTINENTAL_SLUGS.has(s);
}

function demoteToJuniorOrLowerTier(slug, homeName = '', awayName = '', compName = '') {
    const text = `${homeName} ${awayName} ${compName} ${slug}`.toLowerCase();
    const isYouth = /\b(u-?2[0-3]|u-?1[5-9]|youth|primavera|reserves?|development|academy|juvenil|nachwuchs|junioren)\b/i.test(text);
    const isBTeam = isReserveOrBTeamName(homeName) || isReserveOrBTeamName(awayName);

    if (!isYouth && !isBTeam) return slug;

    // UEFA Continental youth match (prevents UEFA Youth League U19 leaking into senior UCL/UEL/UECL)
    if (slug.startsWith('uefa.')) {
        if (isYouth) return 'uefa.youth';
        return slug;
    }

    // CONMEBOL Continental youth match
    if (slug.startsWith('conmebol.')) {
        if (isYouth) return 'conmebol.u20';
        return slug;
    }

    if (slug.startsWith('uae.')) {
        return isYouth ? 'uae.u21' : slug;
    }

    // International youth match
    if (slug === 'intl.friendly' || slug === 'intl.u21' || text.includes('international') || text.includes('friendlies')) {
        return 'intl.u21';
    }

    // England
    if (slug.startsWith('eng.') || text.includes('england') || text.includes('premier league 2') || text.includes('pl2')) {
        if (isYouth) return 'eng.u21';
        return 'eng.5';
    }

    // Italy
    if (slug.startsWith('ita.') || text.includes('italy') || text.includes('primavera')) {
        if (isYouth || text.includes('primavera')) return 'ita.u19';
        return 'ita.2';
    }

    // Spain
    if (slug.startsWith('esp.') || text.includes('spain') || text.includes('juvenil') || text.includes('castilla') || text.includes('atletic') || text.includes('barcelona b')) {
        if (isYouth || text.includes('juvenil')) return 'esp.u19';
        return 'esp.3';
    }

    // Germany
    if (slug.startsWith('ger.') || text.includes('germany') || text.includes('nachwuchs') || text.includes('junioren')) {
        if (isYouth) return 'ger.u19';
        return 'ger.3';
    }

    // France
    if (slug.startsWith('fra.') || text.includes('france')) {
        if (isYouth) return 'fra.u19';
        return 'fra.2';
    }

    // Turkey
    if (slug.startsWith('tur.')) {
        return 'tur.2';
    }

    // Austria
    if (slug.startsWith('aut.')) {
        return 'aut.2';
    }

    // Bosnia
    if (slug.startsWith('bih.')) {
        return 'bih.2';
    }

    // Generic country slug: e.g. xxx.1 -> xxx.2 or xxx.youth
    const countryPrefix = slug.split('.')[0];
    if (countryPrefix.length < 3 || /^\d/.test(countryPrefix)) {
        return slug;
    }
    if (isYouth) {
        return `${countryPrefix}.youth`;
    }
    return `${countryPrefix}.2`;
}

function resolveLeagueSlug(altGameNote = '', compDesc = '', uid = '') {
    const leagueRaw = String(altGameNote || '').trim();
    const countryRaw = String(compDesc || '').trim();
    const uidRaw = String(uid || '').trim();
    // Strip opaque numeric provider UIDs (e.g. "s:600~l:740~e:401882804") from text so random digits like '2'/'3' never demote .1 leagues to .lower
    const uidForText = /^(?:s:\d+|ls:\d+|\d+)$/i.test(uidRaw) ? '' : uidRaw.replace(/~?[elsc]:\d+/gi, ' ').trim();
    const text = `${leagueRaw} ${countryRaw} ${uidForText}`.toLowerCase();
    const country = countryRaw.toLowerCase();
    const league = leagueRaw.toLowerCase();
    const scd = uidRaw.toLowerCase();
    const isNeutralCountry = !country || country === 'international' || country === 'world' || country === 'europe' || country === 'global' || /^(?:matchday|week|round|jornada|spieltag|giornata|journ[eé]e|group|stage|\d+(?:st|nd|rd|th)?\s*leg|semifinal|quarterfinal|final)\b/i.test(country);

    // 1. Explicitly reject NCAA non-soccer and college basketball events
    if (text.includes('ncaam') || text.includes('ncaa') || text.includes('college basketball') || text.includes('mens college') || text.includes('wnba') || text.includes('nba')) {
        return null;
    }

    // Direct explicit canonical slug matches in uid (never bypass women/youth discriminators when text signals them)
    const hasWomenOrYouthHint = /\b(women|woman|ladies|femenin|frauen|damen|vrouwen|wsl|nwsl|uwcl|u-?2[0-3]|u-?1[5-9]|youth|primavera|pl2|reserves?)\b|\.w\./i.test(text);
    if (!hasWomenOrYouthHint && (scd === 'eng.1' || scd === 'esp.1' || scd === 'ita.1' || scd === 'ger.1' || scd === 'fra.1' || scd === 'bra.1' || scd === 'mex.1' || scd === 'nga.1' || scd === 'uefa.champions')) {
        return scd;
    }

    // Costa Rican Primera División (ESPN uses 'liga.fpd' / 'Liga FPD'; must run before Women's 'liga f' check)
    if (scd === 'liga.fpd' || /\bliga[\s._-]*fpd\b|\bliga\s*promerica\b/i.test(text)) {
        if (/\b(?:women|woman|femenin[ao]|femenil)\b|crc\.w/i.test(text)) return 'crc.w.1';
        return 'crc.1';
    }

    // 2. Women's Football Discriminator FIRST (prevents WSL, Liga F, NWSL matching men's senior leagues)
    const isWomen = text.includes('women') || text.includes('woman') || text.includes('ladies') ||
                    text.includes('femenin') || text.includes('feminine') || text.includes('frauen') || text.includes('damen') ||
                    text.includes('vrouwen') || text.includes('wsl') || text.includes('nwsl') ||
                    text.includes('d1 arkema') || text.includes('première ligue') || text.includes('premiere ligue') || /\bliga\s*f\b/i.test(text) || text.includes('.w.') ||
                    text.includes('fem.') || text.includes('(w)') || text.includes(' w ');
    if (isWomen) {
        if (country.includes('costa rica') || text.includes('crc.w')) return 'crc.w.1';
        // USA Women
        if (text.includes('nwsl') || text.includes('usa.w.1') || (text.includes('national women') && (text.includes('soccer') || text.includes('league'))) || ((text.includes('united states') || text.includes('usa')) && !text.includes('wsl'))) return 'usa.w.1';
        if (text.includes('usl super league') || text.includes('usl w') || text.includes('usa.w.usl')) return 'usa.w.usl';

        // Continental & International Tournaments
        if (text.includes('uefa.w.champions') || text.includes('uwcl') || (text.includes('champions league') && (text.includes('uefa') || !text.includes('caf')))) return 'uefa.w.champions';
        if (text.includes('caf') && text.includes('champions')) return 'caf.w.champions';
        if (text.includes('world cup') || text.includes('fifa.w')) return 'fifa.w.worldcup';
        if (text.includes('euro') || text.includes('uefa.w.euro')) return 'uefa.w.euro';

        // Foreign Super Leagues (check foreign countries before English WSL)
        if (text.includes('switzerland') || text.includes('swiss') || text.includes('sui.w')) return 'sui.w.1';
        if (text.includes('belgium') || text.includes('belgian') || text.includes('bel.w')) return 'bel.w.1';
        if (text.includes('greece') || text.includes('greek') || text.includes('gre.w')) return 'gre.w.1';

        // England Women
        if (text.includes('players cup') || text.includes('wsl cup') || text.includes('continental cup') || text.includes('continental tyres') || (text.includes('league cup') && (text.includes('women') || text.includes('wsl')))) return 'eng.w.cup';
        if (text.includes('fa cup') && (text.includes('women') || text.includes('wsl') || text.includes('eng'))) return 'eng.w.fa';
        if (text.includes('wsl 2') || text.includes('wsl-2') || text.includes("women's championship") || text.includes("womens championship") || text.includes('eng.w.2')) return 'eng.w.2';
        if (text.includes("women's national league") || text.includes("womens national league") || text.includes('fa wnl') || text.includes('eng.w.lower')) return 'eng.w.lower';
        if (/\bwsl\b(?![\s_-]*2)/i.test(text) || text.includes("women's super league") || text.includes("womens super league") || (text.includes('super league') && (text.includes('england') || text.includes('english') || !text.includes(' '))) || text.includes('eng.w.1') || text.includes('barclays')) {
            return 'eng.w.1';
        }

        // Domestic European & World Women's Leagues
        if (text.includes('we league') || text.includes('we-league') || text.includes('we.league') || (text.includes('japan') && (text.includes('women') || text.includes('ladies') || text.includes('nadeshiko'))) || text.includes('jpn.w') || text.includes('inac kobe') || text.includes('cerezo osaka sakai')) return 'jpn.w.1';
        if (text.includes('a-league') || text.includes('australia') || text.includes('aus.w')) return 'aus.w.1';
        // South American & Latin American Women's Leagues (checked before Spain Liga F so Liga Femenina never collides with esp.w.1)
        if (country.includes('colombia') || text.includes('colombia') || text.includes('col.w')) return 'col.w.1';
        if (country.includes('argentina') || text.includes('argentina') || text.includes('arg.w')) return 'arg.w.1';
        if (country.includes('chile') || text.includes('chile') || text.includes('chi.w')) return 'chi.w.1';
        if (country.includes('peru') || text.includes('peru') || text.includes('per.w')) return 'per.w.1';
        if (country.includes('ecuador') || text.includes('ecuador') || text.includes('ecu.w')) return 'ecu.w.1';
        if (country.includes('uruguay') || text.includes('uruguay') || text.includes('uru.w')) return 'uru.w.1';
        if (country.includes('paraguay') || text.includes('paraguay') || text.includes('par.w')) return 'par.w.1';
        if (country.includes('venezuela') || text.includes('venezuela') || text.includes('ven.w')) return 'ven.w.1';
        if (country.includes('bolivia') || text.includes('bolivia') || text.includes('bol.w')) return 'bol.w.1';
        if (text.includes('conmebol') || text.includes('libertadores')) return 'conmebol.w.libertadores';
        if (text.includes('mex') || text.includes('mexico') || text.includes('femenil')) return 'mex.w.1';
        if (/\bliga\s*f\b/i.test(text) || text.includes('esp.w.1') || text.includes('copa de la reina') || country.includes('spain') || text.includes('spain') || text.includes('spanish')) return 'esp.w.1';
        if (text.includes('frauen') || text.includes('ger.w.1') || text.includes('germany') || text.includes('german')) return 'ger.w.1';
        if (text.includes('arkema') || text.includes('premiere ligue') || text.includes('fra.w.1') || text.includes('france') || text.includes('french')) return 'fra.w.1';
        if (text.includes('femminile') || text.includes('ita.w.1') || text.includes('italy') || text.includes('italian')) return 'ita.w.1';
        if (text.includes('swpl') || text.includes('scotland') || text.includes('scottish') || text.includes('sco.w')) return 'sco.w.1';
        if (text.includes('brasileir') || text.includes('brazil') || text.includes('bra.w')) return 'bra.w.1';
        if (text.includes('vrouwen') || text.includes('netherlands') || text.includes('dutch') || text.includes('ned.w')) return 'ned.w.1';
        if (text.includes('liga bpi') || text.includes('portugal') || text.includes('por.w')) return 'por.w.1';
        if (text.includes('damallsvenskan') || text.includes('sweden') || text.includes('swe.w')) return 'swe.w.1';
        if (text.includes('toppserien') || text.includes('norway') || text.includes('nor.w')) return 'nor.w.1';
        if (text.includes('denmark') || text.includes('danish') || text.includes('den.w')) return 'den.w.1';
        if (text.includes('poland') || text.includes('polish') || text.includes('pol.w')) return 'pol.w.1';
        if (text.includes('nigeria') || text.includes('nwfl') || text.includes('nga.w')) return 'nga.w.1';
        if (text.includes('south africa') || text.includes('rsa.w')) return 'rsa.w.1';
        if (country.includes('ethiopia') || text.includes('ethiopia') || text.includes('eth.w')) return 'eth.w.1';
        if (country.includes('egypt') || text.includes('egypt') || text.includes('egy.w')) return 'egy.w.1';
        if (country.includes('rwanda') || text.includes('rwanda') || text.includes('rwa.w')) return 'rwa.w.1';
        if (country.includes('tanzania') || text.includes('tanzania') || text.includes('tza.w')) return 'tza.w.1';
        if (country.includes('uganda') || text.includes('uganda') || text.includes('uga.w')) return 'uga.w.1';
        if (country.includes('algeria') || text.includes('algeria') || text.includes('dza.w')) return 'dza.w.1';
        if (country.includes('myanmar') || text.includes('myanmar') || text.includes('mml-w') || text.includes('mmr.w')) return 'mmr.w.1';
        if (country.includes('malawi') || text.includes('malawi') || text.includes('mpre-lw') || text.includes('mwi.w')) return 'mwi.w.1';
        if (country.includes('india') || text.includes('ind.w')) return 'ind.w.1';
        if (country.includes('tunisia') || text.includes('tun.w')) return 'tun.w.1';
        if (country.includes('morocco') || text.includes('mar.w')) return 'mar.w.1';
        if (country.includes('kenya') || text.includes('ken.w')) return 'ken.w.1';
        if (country.includes('ghana') || text.includes('gha.w')) return 'gha.w.1';
        if (!isNeutralCountry && country) {
            for (const [cKey, cPref] of Object.entries(COUNTRY_SLUG_PREFIX)) {
                if (country === cKey || country.includes(cKey)) return `${cPref}.w.1`;
            }
        }

        return 'w.international';
    }

    // 3. Youth & Reserves Football Discriminator (prevents U21 PL2 matching senior Premier League)
    const isYouth = text.includes('u23') || text.includes('u-23') ||
                    text.includes('u21') || text.includes('u-21') ||
                    text.includes('u20') || text.includes('u-20') ||
                    text.includes('u19') || text.includes('u-19') ||
                    text.includes('u18') || text.includes('u-18') ||
                    text.includes('u17') || text.includes('u-17') ||
                    text.includes('pl2') || text.includes('premier league 2') ||
                    text.includes('primavera') || text.includes('development league') ||
                    text.includes('youth') || text.includes('reserves');
    if (isYouth) {
        if (text.includes('pl2') || text.includes('premier league 2') || text.includes('eng.u21') || ((text.includes('premier league') || text.includes('development')) && (text.includes('u21') || text.includes('u-21') || text.includes('u23') || text.includes('u-23')))) {
            return 'eng.u21';
        }
        if (text.includes('premier league u18') || text.includes('u18 premier') || text.includes('eng.u18')) {
            return 'eng.u18';
        }
        if (text.includes('primavera') || (text.includes('ita') && text.includes('youth'))) {
            return 'ita.primavera';
        }
        if (country.includes('greece') || country.includes('greek') || scd.includes('gre.u19')) {
            return 'gre.u19';
        }
        if (text.includes('uefa') || text.includes('champions') || text.includes('youth league') || (text.includes('youth') && (text.includes('league') || text.includes('path') || text.includes('u19') || text.includes('u-19')))) {
            return 'uefa.youth';
        }
        if (text.includes('libertadores') || text.includes('conmebol')) {
            return 'conmebol.u20';
        }
        // FIFA World Cup youth national teams only (never club youth)
        if ((text.includes('fifa') || text.includes('world cup')) && (text.includes('u20') || text.includes('u-20'))) {
            return 'fifa.u20';
        }
        if ((text.includes('fifa') || text.includes('world cup')) && (text.includes('u17') || text.includes('u-17'))) {
            return 'fifa.u17';
        }
        if (country.includes('emirates') || country.includes('uae') || text.includes('uae.u21') || text.includes('uae-u21')) {
            return 'uae.u21';
        }
        if (country.includes('india') || text.includes('india-u21') || text.includes('india u21')) {
            return 'ind.lower';
        }
        if ((text.includes('u21') || text.includes('u-21') || text.includes('u20') || text.includes('u-20')) && (isNeutralCountry || country.includes('international') || text.includes('friendly') || text.includes('friendlies') || text.includes('intl.u21') || /\b(euro|world cup|qualif|arab|gulf|west asia|waff)\b/i.test(text))) {
            return 'intl.u21';
        }
        if (text.includes('u21') || text.includes('u-21')) {
            return 'intl.u21';
        }
        return 'uefa.youth';
    }

    // 4. Continental Club & International Tournaments
    const CONCACAF_NATIONS_TEAMS_RE = /\b(curacao|curaçao|panama|bermuda|saint\s*lucia|st\.?\s*lucia|puerto\s*rico|dominica|dominican\s*republic|grenada|saint\s*kitts|st\.?\s*kitts|saint\s*martin|st\.?\s*martin|sint\s*maarten|el\s*salvador|jamaica|haiti|trinidad|costa\s*rica|honduras|guatemala|suriname|guyana|barbados|aruba|antigua|belize|bahamas|cayman|anguilla|turks|bonaire|nicaragua|cuba|martinique|guadeloupe|french\s*guiana)\b/i;

    if (text.includes('concacaf nations') || (text.includes('concacaf') && text.includes('nations')) || scd.includes('concacaf.nations') || scd.includes('concacaf-nations') || ((text.includes('nations league') || scd.includes('nations')) && CONCACAF_NATIONS_TEAMS_RE.test(text))) {
        return 'concacaf.nations';
    }
    if (text.includes('concacaf champions') || text.includes('concacaf.champions') || text.includes('concacaf cl') || text.includes('concacaf cup')) return 'concacaf.champions';
    if (text.includes('concacaf')) {
        if (text.includes('nations')) return 'concacaf.nations';
        return 'concacaf.champions';
    }

    if (text.includes('caf champions') || text.includes('caf.champions') || text.includes('totalenergies caf cl') || (/\bcaf\b/.test(text) && text.includes('champions') && !text.includes('concacaf'))) return 'caf.champions';
    if (text.includes('caf confederation') || text.includes('caf confed') || text.includes('caf.confed') || (/\bcaf\b/.test(text) && text.includes('confed') && !text.includes('concacaf'))) return 'caf.confed';
    if (text.includes('africa cup') || text.includes('afcon') || text.includes('caf.nations') || (/\bcaf\b/.test(text) && text.includes('nations') && !text.includes('concacaf') && !CONCACAF_NATIONS_TEAMS_RE.test(text))) return 'caf.nations';
    if (text.includes('chan') || text.includes('african nations championship') || text.includes('caf.championship')) return 'caf.championship';
    if (text.includes('cosafa') || text.includes('caf.cosafa')) return 'caf.cosafa';

    if (text.includes('saff championship') || text.includes('saff') || scd.includes('saff')) return 'afc.saff';
    if (text.includes('aff championship') || text.includes('asean championship') || text.includes('aff cup') || text.includes('mitsubishi electric')) return 'afc.aff';
    if (text.includes('asian cup') || text.includes('afc asian') || scd.includes('afc.asian')) return 'afc.asian.cup';
    if (text.includes('afc champions league two') || text.includes('acl two') || text.includes('afc.cup')) return 'afc.cup';
    if (text.includes('afc champions') || text.includes('afc.champions') || (text.includes('afc') && text.includes('champions'))) return 'afc.champions';

    if (text.includes('libertadores') || text.includes('conmebol.libertadores')) return 'conmebol.libertadores';
    if (text.includes('sudamericana') || text.includes('conmebol.sudamericana')) return 'conmebol.sudamericana';
    if (text.includes('recopa') || text.includes('conmebol.recopa')) return 'conmebol.recopa';

    if (text.includes('uefa.champions') || (text.includes('champions league') && !text.includes('caf') && !text.includes('afc') && !text.includes('concacaf'))) return 'uefa.champions';
    if (text.includes('uefa.europa.conf') || text.includes('conference league')) return 'uefa.europa.conf';
    if (text.includes('uefa.europa') || text.includes('europa league')) return 'uefa.europa';
    if (text.includes('uefa.nations') || (text.includes('nations league') && !text.includes('concacaf') && !CONCACAF_NATIONS_TEAMS_RE.test(text))) return 'uefa.nations';
    if (text.includes('super cup') || text.includes('uefa.super_cup')) return 'uefa.super_cup';
    if (text.includes('club world cup') || text.includes('fifa.cwc')) return 'fifa.cwc';
    if (text.includes('fifa world cup') || text.includes('fifa.world')) return 'fifa.world';

    // 4b. Friendlies (Must run before domestic leagues so matches like "Friendly: Vietnam vs Chinese Taipei" resolve to intl.friendly)
    if (text.includes('international friendly') || ((text.includes('friendly') || scd.includes('friendly')) && !text.includes('club') && (country.includes('international') || text.includes('fifa') || isNeutralCountry))) {
        return 'intl.friendly';
    }
    if (text.includes('club friendly') || ((text.includes('friendly') || scd.includes('friendly')) && text.includes('club'))) {
        return 'club.friendly';
    }

    // 5. COUNTRY-SPECIFIC DOMESTIC COMPETITIONS (Evaluated before generic terms like Serie A / La Liga / Premier League!)

    // --- BRAZIL (Brasileirão Série A / Série B / Copa) ---
    const isBrazil = country.includes('brazil') || country.includes('brasil') || text.includes('brasileir') || scd.includes('bra.');
    if (isBrazil) {
        if (text.includes('serie b') || scd.includes('serie-b') || scd.includes('bra.2')) return 'bra.2';
        if (text.includes('copa') || scd.includes('copa')) return 'bra.copa';
        if (text.includes('paulista')) return 'bra.paulista';
        if (text.includes('carioca')) return 'bra.carioca';
        return 'bra.1';
    }

    // --- MEXICO (Liga MX / Liga de Expansión / Copa MX / Liga MX Femenil / Lower Tiers) ---
    const isMexico = country.includes('mexic') || text.includes('liga mx') || text.includes('expansion') || text.includes('expansi') || scd.includes('mex.') || scd.includes('liga-mx');
    if (isMexico) {
        if (text.includes('femenil') || text.includes('women') || scd.includes('femenil') || scd.includes('mex.w')) return 'mex.w.1';
        if (text.includes('expansi') || text.includes('expansion') || scd.includes('mex.2') || scd.includes('expansion')) return 'mex.2';
        if (text.includes('copa')) return 'mex.copa';
        if (text.includes('premier') || text.includes('serie a') || text.includes('serie b') || text.includes('tdp') || text.includes('tercera') || text.includes('segunda') || text.includes('u23') || text.includes('u20') || text.includes('sub-') || text.includes('sub 23')) return 'mex.lower';
        return 'mex.1';
    }

    // --- GUATEMALA (Guatemalan Liga Nacional) ---
    const isGuatemala = country.includes('guatemala') || text.includes('xelaju') || text.includes('marquense') || text.includes('comunicaciones') || text.includes('municipal') || scd.includes('gua.') || scd.includes('guatemala');
    if (isGuatemala) {
        return 'gua.1';
    }

    // --- ECUADOR (LigaPro Ecuador / Serie A / Serie B) ---
    const isEcuador = country.includes('ecuador') || text.includes('ligapro') || text.includes('mushuc runa') || text.includes('ldu quito') || text.includes('barcelona sc') || scd.includes('ecu.');
    if (isEcuador) {
        if (text.includes('serie b') || scd.includes('serie-b') || scd.includes('ecu.2')) return 'ecu.2';
        return 'ecu.1';
    }

    // --- VENEZUELA (Liga FUTVE / Primera División) ---
    const isVenezuela = country.includes('venezuela') || text.includes('futve') || text.includes('monagas') || text.includes('caracas') || scd.includes('ven.');
    if (isVenezuela) {
        return 'ven.1';
    }

    // --- COLOMBIA (Categoría Primera A / Primera B) ---
    const isColombia = country.includes('colombia') || text.includes('betplay') || scd.includes('col.');
    if (isColombia) {
        if (text.includes('primera b') || text.includes('torneo') || scd.includes('col.2')) return 'col.2';
        if (text.includes('copa')) return 'col.copa';
        return 'col.1';
    }

    // --- ARGENTINA (Liga Profesional / Primera División / Copa) ---
    const isArgentina = country.includes('argentin') || text.includes('boca juniors') || text.includes('river plate') || scd.includes('arg.');
    if (isArgentina) {
        if (text.includes('copa') || scd.includes('arg.copa')) return 'arg.copa';
        if (text.includes('primera nacional') || text.includes('b nacional') || scd.includes('arg.2')) return 'arg.2';
        return 'arg.1';
    }

    // --- PARAGUAY (División Profesional / Copa) ---
    const isParaguay = country.includes('paraguay') || text.includes('olimpia') || text.includes('cerro porteno') || text.includes('cerro porteño') || text.includes('asuncion') || scd.includes('par.');
    if (isParaguay) {
        return 'par.1';
    }

    // --- BOLIVIA (Bolivian Liga Profesional / Copa Bolivia) ---
    const isBolivia = country.includes('bolivia') || text.includes('bolivia') || scd.includes('bol.') || /\b(always ready|independiente petrolero|the strongest|bolivar|blooming|oriente petrolero|guabira|jorge wilstermann|nacional potosi|real tomayapo|real santa cruz|universitario de vinto|san antonio bulo bulo|royal pari|real oruro)\b/i.test(text);
    if (isBolivia) {
        if (text.includes('copa') || scd.includes('bol.copa')) return 'bol.copa';
        return 'bol.1';
    }

    // --- PERU (Liga 1 Peru) ---
    const isPeru = country.includes('peru') || text.includes('peru') || text.includes('peruvian') || text.includes('liga 1 peru') || text.includes('liga 1 te apuesto') || scd.includes('per.') ||
                   /\b(comerciantes unidos|sport boys|universitario|alianza lima|sporting cristal|fbc melgar|\bmelgar\b|cienciano|cusco fc|cesar vallejo|adt tarma|deportivo garcilaso|cajamarca|chankas|carlos mannucci|juan pablo|alianza atletico)\b/i.test(text);
    if (isPeru) {
        return 'per.1';
    }

    // --- CHILE (Primera División, Primera B, Copa Chile & Chilean League Cup) ---
    const isChile = country.includes('chile') || text.includes('colo-colo') || text.includes('universidad de chile') || scd.includes('chi.');
    if (isChile) {
        if (/\b(league\s*cup|copa\s+de\s+la\s+liga)\b/i.test(text) || scd.includes('league_cup') || scd.includes('copa_de_la_liga')) {
            return 'chi.league_cup';
        }
        if (/\b(copa\s+chile|chile\s+cup|\bcup\b|\bcopa\b)\b/i.test(text) || scd.includes('copa') || scd.includes('cup')) {
            return 'chi.cup';
        }
        if (/\b(primera\s*b|ascenso|2nd|second)\b/i.test(text) || scd.includes('chi.2')) {
            return 'chi.2';
        }
        return 'chi.1';
    }

    // --- URUGUAY (Primera División Uruguay) ---
    const isUruguay = country.includes('uruguay') || text.includes('penarol') || text.includes('peñarol') || text.includes('nacional montevideo') || scd.includes('uru.');
    if (isUruguay) {
        return 'uru.1';
    }

    // --- CENTRAL AMERICAN LEAGUES ---
    if (country.includes('costa rica') || scd.includes('crc.')) {
        if (/\b(?:women|woman|femenin[ao]|femenil)\b|crc\.w/i.test(text)) return 'crc.w.1';
        return 'crc.1';
    }
    if (country.includes('honduras') || scd.includes('hon.')) return 'hon.1';
    if (country.includes('el salvador') || scd.includes('slv.') || text.includes('el salvador') || text.includes('salvadoran') || text.includes('primera division de el salvador') || (text.includes('apertura') && (text.includes('metapan') || text.includes('platense')))) return 'slv.1';

    // --- AFRICAN DOMESTIC COMPETITIONS ---
    if (country.includes('tanzan') || text.includes('tza.1') || text.includes('nbc premier') || text.includes('ligi kuu') || text.includes('mbeya') || text.includes('singida') || text.includes('simba') || text.includes('yanga') || text.includes('azam')) return 'tza.1';
    if (country.includes('nigeria') || text.includes('npfl') || text.includes('nga.1') || /\b(rivers united|enugu rangers|enyimba|bendel insurance|ranchers bees|plateau united|sporting lagos|kwara united|shooting stars|remo stars|kano pillars|nasarawa united|abia warriors|katsina united|bayelsa united|akwa united|sunshine stars|heartland|niger tornadoes|el-kanemi|ikorodu city|warri wolves|lobi stars)\b/i.test(text)) return 'nga.1';
    if (country.includes('south africa') || text.includes('psl') || text.includes('betway premiership') || text.includes('rsa.1') || text.includes('mamelodi sundowns') || text.includes('kaizer chiefs') || text.includes('orlando pirates')) return 'rsa.1';
    if (country.includes('egypt') || text.includes('egy.1') || text.includes('egy.2') || text.includes('al ahly') || text.includes('zamalek')) {
        if (text.includes('cup') || text.includes('league cup')) return 'egy.cup';
        if (text.includes('egy.2') || /\b(2\.?\s*division|division\s*2|second\s*division)\b/i.test(text)) return 'egy.2';
        return 'egy.1';
    }
    if (country.includes('kenya') || text.includes('fkf') || text.includes('ken.1')) return 'ken.1';
    if (country.includes('ghana') || text.includes('gha.1') || text.includes('asante kotoko') || text.includes('hearts of oak')) return 'gha.1';
    if (country.includes('uganda') || text.includes('uga.1')) return 'uga.1';
    if (country.includes('morocco') || text.includes('botola') || text.includes('mar.1') || text.includes('raja') || text.includes('wydad')) return 'mar.1';
    if (country.includes('algeria') || text.includes('dza.1') || text.includes('mouloudia')) return 'dza.1';
    if (country.includes('tunisia') || text.includes('tun.1') || text.includes('esperance')) return 'tun.1';
    if (country.includes('zamb') || text.includes('zmb.1')) return 'zmb.1';
    if (country.includes('zimbab') || text.includes('zwe.1')) return 'zwe.1';
    if (country.includes('ethiop') || text.includes('eth.1')) return 'eth.1';
    if (country.includes('rwand') || text.includes('rwa.1')) return 'rwa.1';
    if (country.includes('trinidad') || text.includes('tto.1') || text.includes('tri.1')) return 'tto.1';
    if (country.includes('congo') || text.includes('cod.1') || text.includes('linafoot') || text.includes('tp mazembe')) return 'cod.1';
    if (country.includes('cameroon') || text.includes('cmr.1') || text.includes('elite one')) return 'cmr.1';
    if (country.includes('ivory coast') || country.includes('côte') || country.includes('cote') || text.includes('civ.1') || text.includes('asec mimosas')) return 'civ.1';
    if (country.includes('sudan') || text.includes('sdn.1')) return 'sdn.1';
    if (country.includes('angola') || text.includes('ago.1') || text.includes('girabola') || text.includes('petro luanda')) return 'ago.1';
    if (country.includes('botswana') || text.includes('bwa.1')) return 'bwa.1';
    if (country.includes('malawi') || text.includes('mwi.1')) return 'mwi.1';
    if (country.includes('libya') || text.includes('lby.1')) return 'lby.1';
    if (country.includes('benin') || text.includes('ben.1') || text.includes('cotonou')) return 'ben.1';
    if (country.includes('burkina') || text.includes('bfa.1') || text.includes('faso')) return 'bfa.1';
    if (country.includes('senegal') || text.includes('sen.1')) return 'sen.1';
    if (country.includes('mali') || text.includes('mli.1')) return 'mli.1';
    if (country.includes('guinea') || text.includes('gin.1')) return 'gin.1';
    if (country.includes('sierra leone') || text.includes('sle.1') || text.includes('sierra leone premier')) return 'sle.1';
    if (country.includes('togo') || text.includes('tgo.1')) return 'tgo.1';
    if (country.includes('gabon') || text.includes('gab.1')) return 'gab.1';
    if (country.includes('mauritania') || text.includes('mrt.1')) return 'mrt.1';

    // --- MIDDLE EAST & ASIA ---
    const isSaudi = country.includes('saudi') || text.includes('saudi') || text.includes('roshn') || scd.includes('ksa.') || scd.includes('sau.') || text.includes('ksa.1') || text.includes('sau.1') || text.includes('al-hilal') || text.includes('al-nassr') || text.includes('al-ittihad');
    if (isSaudi) {
        if (text.includes('super cup')) return 'ksa.super_cup';
        if (text.includes('king') || text.includes('cup')) return 'ksa.cup';
        if ((text.includes('yelo') || text.includes('ksa.2') || text.includes('sau.2') || /\b(first\s+division|1st\s+division|division\s*1|second\s+division|2nd\s+division)\b/i.test(text)) && !/\b(pro\s+league|professional\s+league|roshn)\b/i.test(text)) return 'ksa.2';
        return 'ksa.1';
    }
    if (country.includes('kuwait') || text.includes('kwt.1')) return 'kwt.1';
    if (country.includes('bahrain') || text.includes('bhr.')) {
        if (text.includes('cup') || text.includes('king')) return 'bhr.cup';
        if (text.includes('bhr.2') || /second\s+division|2nd\s+division/i.test(text)) return 'bhr.2';
        return 'bhr.1';
    }
    if (country.includes('emirates') || country.includes('uae') || text.includes('uae.1')) return 'uae.1';
    if (country.includes('qatar') || text.includes('qat.')) {
        if (text.includes('amir') || text.includes('cup')) return 'qat.cup';
        if (text.includes('qat.2') || /second\s+division|2nd\s+division/i.test(text)) return 'qat.2';
        return 'qat.1';
    }
    if (country.includes('oman') || text.includes('omn.1')) return 'omn.1';
    if (country.includes('lebanon') || text.includes('lbn.1')) return 'lbn.1';
    if (country.includes('iraq') || text.includes('irq.1')) return 'irq.1';
    if (country.includes('jordan') || text.includes('jor.1')) return 'jor.1';
    if (country.includes('iran') || text.includes('irn.1') || text.includes('persepolis') || text.includes('esteghlal')) return 'irn.1';
    if (country.includes('israel') || text.includes('isr.1')) return 'isr.1';
    const isTurkey = country.includes('turkey') || country.includes('turkish') || country.includes('türkiye') || country.includes('turkiye') || scd.includes('tur.');
    if (isTurkey || (isNeutralCountry && (/\b(?:s[uü]per\s+lig|t[uü]rkiye\s+kupas[iı]|turkiye\s+cup|ziraat|trendyol\s*1|tff\s*[123])\b/i.test(text) || text.includes('galatasaray') || text.includes('fenerbahce') || text.includes('besiktas')))) {
        if (text.includes('super cup') || text.includes('süper kupa') || text.includes('super kupa') || scd.includes('tur.super_cup')) return 'tur.super_cup';
        if (text.includes('turkiye kupasi') || text.includes('türkiye kupası') || text.includes('turkiye cup') || text.includes('türkiye cup') || text.includes('turkish cup') || text.includes('tur.cup') || text.includes('ziraat') || /\bcup\b|\bkupas[iı]\b/i.test(text)) return 'tur.cup';
        if (/(?:3rd|3\.)\s*lig/i.test(text) || text.includes('3.lig') || text.includes('3. lig') || text.includes('tff 3') || text.includes('tur.4') || /\bgrup\s*[1-4]\b/i.test(text)) return 'tur.4';
        if (/(?:2nd|2\.)\s*lig/i.test(text) || text.includes('2.lig') || text.includes('2. lig') || text.includes('tff 2') || text.includes('tur.3') || text.includes('beyaz') || text.includes('kirmizi') || text.includes('kırmızı') || text.includes('white group') || text.includes('red group')) return 'tur.3';
        if (/(?:1st|1\.)\s*lig/i.test(text) || text.includes('1.lig') || text.includes('1. lig') || text.includes('trendyol 1') || text.includes('tff 1') || text.includes('first league') || text.includes('second division') || text.includes('tur.2')) return 'tur.2';
        if (text.includes('amateur') || text.includes('amator') || text.includes('amatör') || /\bbal\b/i.test(text) || text.includes('u19') || text.includes('u21')) return 'tur.lower';
        return 'tur.1';
    }

    if (country.includes('india') || text.includes('ind.1') || text.includes('ind.2') || text.includes('indian super league') || text.includes('india super league') || text.includes('indian football league') || text.includes('i-league')) {
        if (text.includes('i-league') || text.includes('indian football league') || text.includes('ind.2')) return 'ind.2';
        return 'ind.1';
    }
    // SOUTH KOREA (K League 1 / K League 2 / Korea Cup)
    const isKorea = country.includes('korea') || country.includes('south korea') || scd.includes('kor.') || /\b(k-?league|kleague|k league)\b/i.test(text);
    if (isKorea) {
        if (text.includes('k league 2') || text.includes('k-league 2') || text.includes('kleague 2') || text.includes('k2') || scd.includes('kor.2')) return 'kor.2';
        if (text.includes('korea cup') || text.includes('fa cup') || text.includes('cup') || scd.includes('kor.cup')) return 'kor.cup';
        return 'kor.1';
    }

    // CHINA (Chinese Super League / China League One / China FA Cup)
    const isChina = country.includes('china') || country.includes('chinese') || scd.includes('chn.') || text.includes('csl');
    if (isChina) {
        if (text.includes('league 1') || text.includes('league one') || text.includes('league 2') || text.includes('league two') || scd.includes('chn.2')) return 'chn.2';
        if (text.includes('fa cup') || text.includes('cup') || scd.includes('chn.cup')) return 'chn.cup';
        return 'chn.1';
    }

    // JAPAN (J1 League / J2 League / Emperor's Cup / WE League)
    const isJapan = country.includes('japan') || country.includes('japanese') || scd.includes('jpn.') || text.includes('j-league') || text.includes('j.league') || text.includes('j1') || text.includes('we league') || text.includes('we-league') || text.includes('emperor') || text.includes('levain');
    if (isJapan) {
        if (text.includes('we league') || text.includes('we-league') || text.includes('women') || text.includes('ladies') || scd.includes('jpn.w')) return 'jpn.w.1';
        if (text.includes('j2') || text.includes('j-league 2') || text.includes('j.league 2') || scd.includes('jpn.2')) return 'jpn.2';
        if (text.includes('levain') || text.includes('j.league cup') || text.includes('j-league cup') || scd.includes('jpn.league_cup')) return 'jpn.league_cup';
        if (text.includes('cup') || text.includes('emperor') || scd.includes('jpn.cup')) return 'jpn.cup';
        return 'jpn.1';
    }
    if (country.includes('australia') || text.includes('aus.1') || text.includes('a-league')) return 'aus.1';
    if (country.includes('indonesia') || text.includes('idn.1') || text.includes('bri liga 1') || text.includes('liga 1 indonesia') || (country.includes('indonesia') && (text.includes('liga 1') || text.includes('super league')))) return 'idn.1';
    if (country.includes('cambodia') || text.includes('khm.1') || text.includes('cambodian premier')) return 'khm.1';
    if (country.includes('thailand') || text.includes('tha.1') || text.includes('thai league')) return 'tha.1';
    if (country.includes('malaysia') || text.includes('mys.1')) return 'mys.1';
    if (country.includes('singapore') || text.includes('sgp.1')) return 'sgp.1';
    if ((country.includes('vietnam') || text.includes('vie.1')) && !country.includes('international') && !text.includes('friendly')) return 'vie.1';
    if ((country.includes('taiwan') || country.includes('chinese taipei') || text.includes('twn.1') || text.includes('taipei') || text.includes('taichung') || text.includes('tainan')) && !country.includes('international') && !text.includes('friendly')) return 'twn.1';
    if (country.includes('uzbekistan') || text.includes('uzb.1')) return 'uzb.1';
    if (country.includes('bangladesh') || text.includes('bgd.1')) return 'bgd.1';
    if (country.includes('hong kong') || text.includes('hkg.1')) return 'hkg.1';
    if (country.includes('kazakh') || text.includes('kaz.1')) return 'kaz.1';

    // --- NORTH AMERICA ---
    if (country.includes('united states') || country.includes('usa') || text.includes('usa.1') || text.includes('usa.usl') || text.includes('mls') || text.includes('major league soccer')) {
        if (text.includes('usl') || text.includes('usa.usl')) return 'usa.usl.1';
        if (text.includes('open') || text.includes('usa.open')) return 'usa.open';
        return 'usa.1';
    }
    if (country.includes('canada') || text.includes('can.1') || text.includes('canadian premier') || text.includes('cpl')) return 'can.1';
    if (country.includes('jamaica') || text.includes('jam.1')) return 'jam.1';

    // --- OTHER EUROPEAN LEAGUES (Checked before Big 5 to avoid keyword overlap) ---
    if (country.includes('austria') || text.includes('austrian') || text.includes('aut.1') || text.includes('aut.2') || (text.includes('bundesliga') && country.includes('austria'))) {
        if (text.includes('ofb cup') || text.includes('öfb cup') || text.includes('ofb-cup') || text.includes('öfb-cup') || (text.includes('cup') && !text.includes('world cup'))) return 'aut.cup';
        if (text.includes('2. liga') || text.includes('2.liga') || text.includes('second league') || text.includes('admiral 2') || text.includes('aut.2')) return 'aut.2';
        if (text.includes('regionalliga') || text.includes('landesliga') || text.includes('aut.3') || text.includes('aut.lower')) return 'aut.lower';
        return 'aut.1';
    }
    if (country.includes('switzerland') || country.includes('swiss') || text.includes('sui.1')) return 'sui.1';
    if (country.includes('greece') || country.includes('greek') || text.includes('gre.') || text.includes('greek.super') || text.includes('olympiacos') || text.includes('panathinaikos') || text.includes('paok')) {
        if (/\b(?:u19|u-19|k19|under[\s-]?19)\b/i.test(text) || scd.includes('gre.u19')) return 'gre.u19';
        if (text.includes('cup') || scd.includes('gre.cup')) return 'gre.cup';
        if (text.includes('super league 2') || text.includes('gre.2')) return 'gre.2';
        return 'gre.1';
    }
    if (country.includes('scotland') || country.includes('scottish') || text.includes('sco.') || text.includes('spfl') || text.includes('celtic') || text.includes('rangers')) {
        if (text.includes('championship') || text.includes('sco.2') || text.includes('spfl.championship')) return 'sco.2';
        if (text.includes('league 1') || text.includes('league one') || text.includes('sco.3')) return 'sco.3';
        if (text.includes('league 2') || text.includes('league two') || text.includes('sco.4')) return 'sco.4';
        if (text.includes('cup') || text.includes('sco.cup')) return 'sco.cup';
        return 'sco.1';
    }
    if (country.includes('netherlands') || country.includes('dutch') || text.includes('ned.1') || text.includes('ned.2') || text.includes('eredivisie') || text.includes('keuken kampioen') || text.includes('eerste divisie') || text.includes('ajax') || text.includes('psv') || text.includes('feyenoord')) {
        if (text.includes('eerste') || text.includes('keuken kampioen') || text.includes('ned.2')) return 'ned.2';
        if (text.includes('knvb') || text.includes('cup')) return 'ned.cup';
        return 'ned.1';
    }
    if (country.includes('portugal') || country.includes('portuguese') || text.includes('por.1') || text.includes('primeira') || text.includes('benfica') || text.includes('porto') || text.includes('sporting cp')) {
        if (text.includes('segunda') || text.includes('liga 2') || text.includes('por.2') || /\b(felgueiras|leixoes|leix[oõ]es|penafiel|feirense|oliveirense|torreense|alverca|mafra|uniao de leiria)\b/i.test(text)) return 'por.2';
        if (text.includes('taca') || text.includes('taça') || text.includes('cup')) return 'por.cup';
        return 'por.1';
    }
    if (country.includes('belgium') || country.includes('belgian') || text.includes('bel.1') || text.includes('belgian.pro.league') || text.includes('jupiler') || text.includes('club brugge') || text.includes('anderlecht')) return 'bel.1';
    if (country.includes('denmark') || country.includes('danish') || text.includes('den.1') || text.includes('copenhagen') || text.includes('brondby')) {
        if (text.includes('pokal') || text.includes('cup') || text.includes('dbu')) return 'den.cup';
        return 'den.1';
    }
    if (country.includes('sweden') || country.includes('swedish') || text.includes('swe.1') || text.includes('allsvenskan') || text.includes('malmo')) return 'swe.1';
    if (country.includes('norway') || country.includes('norwegian') || text.includes('nor.1') || text.includes('eliteserien') || text.includes('bodo/glimt')) return 'nor.1';
    if (country.includes('finland') || text.includes('fin.1') || text.includes('veikkausliiga')) return 'fin.1';
    if (country.includes('poland') || text.includes('pol.1') || text.includes('ekstraklasa') || text.includes('legia')) return 'pol.1';
    if (country.includes('croatia') || text.includes('cro.1') || text.includes('dinamo zagreb') || text.includes('hajduk split')) {
        if (text.includes('cup')) return 'cro.cup';
        return 'cro.1';
    }
    if (country.includes('cyprus') || text.includes('cyp.1') || text.includes('apoel')) {
        if (text.includes('cup')) return 'cyp.cup';
        return 'cyp.1';
    }
    // Early Coupe de France intercept to prevent mis-slotting into foreign cups/leagues
    if (text.includes('coupe de france') || text.includes('french cup') || scd.includes('fra.coupe_de_france') || scd.includes('coupe-de-france')) {
        return 'fra.coupe_de_france';
    }
    if (country.includes('romania') || text.includes('rou.1') || text.includes('rou.2') || text.includes('superliga romania') || text.includes('liga 1 romania') || text.includes('steaua') || text.includes('fcsb')) {
        if (text.includes('liga 2') || text.includes('rou.2')) return 'rou.2';
        return 'rou.1';
    }
    if (country.includes('moldov') || text.includes('moldov') || text.includes('mda.1') || text.includes('zimbru') || text.includes('sireti') || text.includes('sheriff') || text.includes('petrocub') || text.includes('milsami') || text.includes('dacia buiucani') || text.includes('floresti') || text.includes('sfintul') || text.includes('cupa moldovei') || scd.includes('mda.') || scd.includes('mol.')) {
        if (text.includes('cupa') || text.includes('cup')) return 'mda.cup';
        return 'mda.1';
    }
    if (country.includes('russia') || text.includes('rus.1') || text.includes('zenit') || text.includes('spartak')) return 'rus.1';
    if (country.includes('ukrain') || text.includes('ukr.1') || text.includes('shakhtar') || text.includes('dynamo kyiv')) return 'ukr.1';
    if (country.includes('czech') || text.includes('cze.1') || text.includes('slavia prague') || text.includes('sparta prague')) return 'cze.1';
    if (country.includes('serbia') || text.includes('srb.') || text.includes('red star belgrade') || text.includes('crvena zvezda') || (text.includes('red star') && country.includes('serbia')) || text.includes('partizan') || text.includes('prva liga srb')) {
        if (text.includes('prva liga') || text.includes('srb.2') || text.includes('srb.lower')) return 'srb.lower';
        if (text.includes('kup') || text.includes('cup')) return 'srb.cup';
        return 'srb.1';
    }
    if (country.includes('bulgaria') || text.includes('bgr.1') || text.includes('ludogorets')) return 'bgr.1';
    if (country.includes('hungary') || text.includes('hun.1') || text.includes('ferencvaros')) return 'hun.1';
    if (country.includes('slovakia') || text.includes('svk.1') || text.includes('slovan bratislava')) return 'svk.1';
    if (country.includes('slovenia') || text.includes('svn.1') || text.includes('maribor')) return 'svn.1';
    if (country.includes('belarus') || text.includes('blr.1')) return 'blr.1';
    if (country.includes('azerbaijan') || text.includes('aze.1') || text.includes('qarabag')) return 'aze.1';
    if (country.includes('armenia') || text.includes('arm.1')) return 'arm.1';
    if (country.includes('kosov') || text.includes('kvx.1') || text.includes('superliga e kosov') || text.includes('ballkani') || text.includes('drita') || text.includes('prishtina') || text.includes('llapi') || text.includes('gjilani') || text.includes('ferizaj') || text.includes('dukagjini') || text.includes('malisheva') || text.includes('suhareka') || text.includes('trepca')) {
        if (text.includes('kupa') || text.includes('cup')) return 'kvx.cup';
        return 'kvx.1';
    }
    if (country.includes('bosnia') || text.includes('bih.1') || text.includes('premijer liga bih')) {
        if (text.includes('kup') || text.includes('cup')) return 'bih.cup';
        if (text.includes('prva liga') || text.includes('1. liga') || text.includes('first league') || text.includes('rs') || text.includes('republika srpska') || text.includes('fbih') || text.includes('bih.2')) return 'bih.2';
        return 'bih.1';
    }
    if (country.includes('northern ireland') || text.includes('nir.1') || text.includes('nir.2') || text.includes('nifl')) {
        return /\b(championship|nifl\s*2|nir\.2)\b/i.test(text) ? 'nir.2' : 'nir.1';
    }
    if (/\bgdcl\b|guangdong\s+(?:football\s+)?champions/i.test(text)) return 'chn.lower';
    if (country.includes('wales') || text.includes('wal.1') || /\bcymru\s*premier\b/i.test(text)) return 'wal.1';
    if (country.includes('ireland') || text.includes('irl.1')) return 'irl.1';
    if (country.includes('iceland') || text.includes('isl.1') || text.includes('besta deild')) return 'isl.1';
    if (country.includes('malta') || text.includes('mlt.1')) return 'mlt.1';
    if (country.includes('montenegro') || text.includes('mne.1')) return 'mne.1';

    // --- EUROPEAN BIG 5 (With strict country and word boundary protection!) ---

    // SPAIN (LaLiga EA Sports / LaLiga 2 / Copa del Rey / RFEF tiers)
    const isSpain = country.includes('spain') || country.includes('spanish') || country.includes('españa') || country.includes('espana') || scd.includes('esp.');
    if (isSpain || (isNeutralCountry && /\b(?:laliga|la\s+liga|copa del rey|primera federaci|segunda federaci|tercera federaci)\b/i.test(text))) {
        if (text.includes('copa del rey') || scd.includes('copa-del-rey') || scd.includes('esp.copa_del_rey')) return 'esp.copa_del_rey';
        if (text.includes('supercopa') || scd.includes('esp.supercopa')) return 'esp.supercopa';
        if (text.includes('copa federacion') || text.includes('copa federación') || text.includes('copa rfef')) return 'esp.rfef_copa';
        if (/(?:tercera|3[ªa.]?\s*(?:federaci|rfef)|tercera\s*division\s*rfef)/i.test(text) || scd.includes('esp.5')) return 'esp.5';
        if (/(?:segunda\s*federaci|2[ªa.]?\s*(?:federaci|rfef)|segunda\s*rfef|segunda\s*b|segunda\s*division\s*rfef)/i.test(text) || scd.includes('esp.4')) return 'esp.4';
        if (/(?:primera\s*federaci|1[ªa.]?\s*(?:federaci|rfef)|primera\s*rfef|primera\s*division\s*rfef)/i.test(text) || scd.includes('esp.3')) return 'esp.3';
        if (text.includes('laliga 2') || text.includes('laliga2') || text.includes('hypermotion') || /segunda\s*divisi/i.test(text) || scd.includes('esp.2')) return 'esp.2';
        if ((/\b(?:laliga|la\s+liga)\b/i.test(text) && !/\b(?:laliga\s*2|la\s+liga\s*2|laliga2|hypermotion|segunda)\b/i.test(text)) || scd === 'esp.1' || (/primera\s*divisi/i.test(text) && !text.includes('rfef') && !text.includes('femenin'))) return 'esp.1';
        return 'esp.lower';
    }

    // ITALY (Serie A / Serie B / Serie C / Serie D / Coppa Italia)
    const isItaly = country.includes('italy') || country.includes('italian') || country.includes('italia') || scd.includes('ita.');
    // Check if neutral "Serie B" / "Serie A" actually refers to Brazil
    if (isNeutralCountry && /\bserie\s*[ab]\b/i.test(text) && /\b(?:brazil|brasileir|londrina|n[aá]utico|coritiba|chapecoense|guarani|operario|vila nova|crb|ituano|novorizontino|ponte preta)\b/i.test(text)) {
        return /\bserie\s*b\b/i.test(text) ? 'bra.2' : 'bra.1';
    }
    if (isItaly || (isNeutralCountry && /\b(?:serie\s+a|serie\s+b|serie\s+c|serie\s+d|coppa italia)\b/i.test(text))) {
        if (text.includes('coppa italia serie c')) return 'ita.coppa_serie_c';
        if (text.includes('coppa italia') || scd.includes('coppa-italia') || scd.includes('ita.coppa_italia')) return 'ita.coppa_italia';
        if (text.includes('supercoppa') || scd.includes('ita.supercoppa')) return 'ita.supercoppa';
        if (text.includes('serie d') || text.includes('serie-d') || scd.includes('ita.4')) return 'ita.4';
        if (text.includes('serie c') || text.includes('serie-c') || text.includes('lega pro') || scd.includes('ita.3')) return 'ita.3';
        if (text.includes('serie b') || scd.includes('serie-b') || scd.includes('ita.2')) return 'ita.2';
        if ((/\bserie\s*a\b/i.test(text) && !text.includes('femminile')) || scd === 'ita.1') return 'ita.1';
        return 'ita.lower';
    }

    // GERMANY (Bundesliga / 2. Bundesliga / 3. Liga / Regionalliga / Oberliga / DFB-Pokal)
    const isGermany = country.includes('germany') || country.includes('german') || country.includes('deutschland') || scd.includes('ger.');
    if ((isGermany || (isNeutralCountry && /\b(?:bundesliga|dfb-pokal|regionalliga|oberliga)\b/i.test(text))) && !text.includes('austria')) {
        if (text.includes('dfb-pokal') || text.includes('dfb pokal') || scd.includes('dfb-pokal') || scd.includes('ger.dfb_pokal')) return 'ger.dfb_pokal';
        if (text.includes('supercup') || scd.includes('ger.supercup')) return 'ger.supercup';
        if (text.includes('oberliga') || text.includes('bayernliga') || text.includes('hessenliga') || scd.includes('ger.5')) return 'ger.5';
        if (text.includes('regionalliga') || scd.includes('ger.4')) return 'ger.4';
        if (text.includes('3. liga') || text.includes('3 liga') || text.includes('3.liga') || scd.includes('ger.3')) return 'ger.3';
        if (text.includes('2. bundesliga') || text.includes('2 bundesliga') || text.includes('2-bundesliga') || scd.includes('ger.2')) return 'ger.2';
        if ((text.includes('bundesliga') && !/\b(?:2\.?\s*bundesliga|3\.?\s*liga|frauen)\b/i.test(text)) || scd === 'ger.1' || text.includes('1. bundesliga')) return 'ger.1';
        return 'ger.lower';
    }

    // FRANCE (Ligue 1 / Ligue 2 / National / Coupe de France)
    const isFrance = country.includes('france') || country.includes('french') || scd.includes('fra.');
    if (isFrance || (isNeutralCountry && /\b(?:ligue\s*1|ligue\s*2|championnat\s+national|national\s+[123]|coupe de france)\b/i.test(text))) {
        if (text.includes('coupe de france') || scd.includes('coupe-de-france') || scd.includes('fra.coupe_de_france')) return 'fra.coupe_de_france';
        if (text.includes('national 3') || scd.includes('fra.5')) return 'fra.5';
        if (text.includes('national 2') || scd.includes('fra.4')) return 'fra.4';
        if (text.includes('national 1') || (text.includes('national') && !text.includes('international') && !text.includes('league')) || scd.includes('fra.3')) return 'fra.3';
        if (text.includes('ligue 2') || scd.includes('fra.2')) return 'fra.2';
        if ((/\bligue\s*1\b/i.test(text) && !text.includes('arkema') && !text.includes('fem')) || scd === 'fra.1') return 'fra.1';
        return 'fra.lower';
    }

    // ENGLAND (EPL / Championship / League One / League Two / FA Cup / Carabao Cup / National Leagues)
    const isEngland = country.includes('england') || country.includes('english') || scd.includes('eng.');
    if (isEngland || (isNeutralCountry && (text.includes('premier league') || text.includes('efl championship') || text.includes('sky bet championship') || (isEngland && text.includes('championship')) || text.includes('national league') || text.includes('league 1') || text.includes('league 2') || text.includes('fa cup') || text.includes('efl')))) {
        const foreignIndicators = ['egypt', 'ghana', 'kenya', 'uganda', 'singapore', 'bahrain', 'canada', 'scotland', 'russia', 'ukraine', 'kuwait', 'new zealand', 'ireland', 'wales', 'jamaica', 'india', 'nigeria', 'south africa', 'tanzania', 'zambia', 'zimbabwe', 'ethiopia', 'rwanda', 'congo', 'cameroon', 'ivory', 'algeria', 'tunisia', 'sudan', 'angola', 'botswana', 'malawi', 'bangladesh', 'hong kong', 'malta', 'israel', 'kazakhstan', 'northern ireland', 'armenia', 'azerbaijan', 'georgia', 'belarus', 'libya', 'nbc', 'ligi kuu', 'psl', 'npfl', 'korea', 'south korea', 'k-league', 'kleague', 'china', 'chinese', 'csl', 'japan', 'j-league', 'asia', 'saff', 'aff', 'bhutan', 'nepal', 'maldives', 'sri lanka', 'pakistan'];
        const hasForeign = foreignIndicators.some(f => text.includes(f) || country.includes(f));
        if (!hasForeign && !isKorea && !isChina && !isJapan) {
            if (text.includes('northern premier') || text.includes('eng.northern')) return 'eng.northern';
            if (text.includes('southern premier') || text.includes('eng.southern')) return 'eng.southern';
            if (text.includes('isthmian') || text.includes('eng.isthmian')) return 'eng.isthmian';
            if (text.includes('national league north') || text.includes('national league south') || text.includes('eng.6')) return 'eng.6';
            if (text.includes('national league') || text.includes('eng.5')) return 'eng.5';
            if (text.includes('eng.4') || ((text.includes('league two') || text.includes('league 2')) && !text.includes('afc'))) return 'eng.4';
            if (text.includes('eng.3') || ((text.includes('league one') || text.includes('league 1')) && !text.includes('ligue 1'))) return 'eng.3';
            if (text.includes('efl championship') || text.includes('english championship') || (text.includes('championship') && (text.includes('eng') || text.includes('efl') || text.includes('sky bet'))) || text.includes('eng.2') || scd === 'championship') return 'eng.2';
            if (text.includes('fa cup') || text.includes('eng.fa')) return 'eng.fa';
            if (text.includes('carabao') || text.includes('efl cup') || (text.includes('league cup') && !text.includes('scot') && !text.includes('thai') && !text.includes('egypt')) || text.includes('eng.league_cup')) return 'eng.league_cup';
            if ((text.includes('efl trophy') || scd.includes('efl-trophy') || (text.includes('trophy') && (text.includes('papa john') || text.includes('bristol') || isEngland))) && !text.includes('korea') && !text.includes('china')) return 'eng.trophy';
            if (((text.includes('premier league') || text.includes('epl')) && !/\b(?:premier\s+league\s+2|pl2|u21|u18|u23)\b/i.test(text)) || scd === 'eng.1') return 'eng.1';
            return 'eng.lower';
        }
    }

    // 10. Friendlies
    if (text.includes('international friendly') || ((text.includes('friendly') || scd.includes('friendly')) && !text.includes('club') && (country.includes('international') || text.includes('fifa') || isNeutralCountry))) {
        return 'intl.friendly';
    }
    if (text.includes('club friendly') || text.includes('friendly') || scd.includes('friendly')) return 'club.friendly';

    // 11. Foreign Country Fallback: if a specific foreign country was provided, map to that country's tier 1
    if (country && !isNeutralCountry) {
        const isLegOrStage = /^(?:\d+(?:st|nd|rd|th)?\s*(?:leg|round|half|phase|stage)?|semifinal|quarterfinal|final|group|round\s*\d+|aggregate|penalt)/i.test(country);
        if (!isLegOrStage) {
            const cSlug = country.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 3);
            if (cSlug && cSlug.length === 3 && /^[a-z]{3}$/.test(cSlug)) {
                return `${cSlug}.1`;
            }
        }
    }

    // 12. Clean Universal Fallback: derive from altGameNote or compDesc so NO live matches are ever dropped
    const cleanTitle = (altGameNote || compDesc || '').split(',')[0].trim();
    if (cleanTitle) {
        // Reject unmapped opaque upstream competition hashes (e.g. "Competition 9dn1m1gh")
        if (/^(?:competition|league|tournament|stage)[\s._-]+[a-z0-9]{6,}$/i.test(cleanTitle)) return null;
        const slugified = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 32);
        if (/^(?:competition|league|tournament|stage)[._-][a-z0-9]{6,}$/i.test(slugified)) return null;
        if (slugified.length >= 3) return slugified;
    }
    return null;
}

function formatLiveScoreLogo(img) {
    if (!img) return '';
    if (img.startsWith('http')) {
        return img.replace('https://static.livescore.com/', 'https://storage.livescore.com/images/team/medium/');
    }
    const clean = img.replace(/^\/+/, '');
    if (/^\d+\.png$/i.test(clean) || /^\d+$/.test(clean)) {
        const file = clean.endsWith('.png') ? clean : `${clean}.png`;
        return `https://storage.livescore.com/images/team/medium/enet/${file}`;
    }
    return `https://storage.livescore.com/images/team/medium/${clean}`;
}

const liveScoreDetailsCache = new Map();
const liveScoreDetailsInFlight = new Map();

async function fetchLiveScoreMatchDetails(eventId) {
    if (!eventId) return null;
    const eid = String(eventId).trim().replace(/^ls[_:]/i, '');
    if (!eid) return null;

    const cached = liveScoreDetailsCache.get(eid);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.data;
    }
    if (liveScoreDetailsInFlight.has(eid)) {
        return liveScoreDetailsInFlight.get(eid);
    }

    const withFastTimeout = (p, ms = 4800) => Promise.race([
        p.catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), ms))
    ]);

    const task = (async () => {
    try {
        const [statsData, incsData, lineupsData, infoData] = await Promise.all([
            withFastTimeout(fetchJson(`https://prod-public-api.livescore.com/v1/api/app/statistics/soccer/${eid}`), 4800),
            withFastTimeout(fetchJson(`https://prod-public-api.livescore.com/v1/api/app/incidents/soccer/${eid}`), 4800),
            withFastTimeout(fetchJson(`https://prod-public-api.livescore.com/v1/api/app/lineups/soccer/${eid}`), 4800),
            withFastTimeout(fetchJson(`https://prod-public-api.livescore.com/v1/api/app/info/soccer/${eid}`), 4500)
        ]);

        const result = {};

        // 1. In-play boxscore statistics (full telemetry extraction — authentic fields only)
        if (statsData?.Stat?.length) {
            const hStat = statsData.Stat.find(s => s.Tnb === 1) || statsData.Stat[0] || {};
            const aStat = statsData.Stat.find(s => s.Tnb === 2) || statsData.Stat[1] || {};

            const mapStats = (s) => {
                const list = [];
                const pushIf = (name, displayName, rawVal, suffix = '') => {
                    if (rawVal === undefined || rawVal === null || rawVal === '') return;
                    const n = Number(rawVal);
                    if (!Number.isFinite(n)) return;
                    list.push({ name, displayName, displayValue: `${n}${suffix}`, value: n });
                };

                pushIf('possessionPct', 'Possession', s.Pss, '%');
                pushIf('expectedGoals', 'Expected Goals (xG)', s.Xg);
                pushIf('shotsOnTarget', 'Shots on Target', s.Shon);
                pushIf('shotsOffTarget', 'Shots off Target', s.Shof);
                pushIf('blockedShots', 'Blocked Shots', s.Shbl);
                if (s.Shon != null || s.Shof != null || s.Shbl != null) {
                    const tot = (Number(s.Shon) || 0) + (Number(s.Shof) || 0) + (Number(s.Shbl) || 0);
                    list.push({ name: 'totalShots', displayName: 'Total Shots', displayValue: `${tot}`, value: tot });
                }
                pushIf('bigChances', 'Big Chances', s.Bch);
                pushIf('hitWoodwork', 'Hit Woodwork', s.Wd ?? s.Wdw);
                pushIf('dangerousAttacks', 'Dangerous Attacks', s.Datt);
                pushIf('attacks', 'Attacks', s.Att);
                pushIf('wonCorners', 'Corner Kicks', s.Cos);
                pushIf('foulsCommitted', 'Fouls', s.Fls);
                pushIf('offsides', 'Offsides', s.Ofs);
                pushIf('yellowCards', 'Yellow Cards', s.Ycs);
                pushIf('redCards', 'Red Cards', s.Rcs);
                pushIf('saves', 'Goalkeeper Saves', s.Gks);
                pushIf('passes', 'Total Passes', s.Pass ?? s.PssT);
                pushIf('accuratePasses', 'Accurate Passes', s.PassA ?? s.PssA);
                if (s.PassP != null) {
                    pushIf('passAccuracyPct', 'Pass Accuracy', s.PassP, '%');
                } else if ((s.Pass ?? s.PssT) > 0 && (s.PassA ?? s.PssA) != null) {
                    const pct = Math.round((Number(s.PassA ?? s.PssA) / Number(s.Pass ?? s.PssT)) * 100);
                    pushIf('passAccuracyPct', 'Pass Accuracy', pct, '%');
                }
                pushIf('tackles', 'Tackles', s.Tkl);
                pushIf('interceptions', 'Interceptions', s.Int);
                pushIf('clearances', 'Clearances', s.Clr);
                pushIf('freeKicks', 'Free Kicks', s.Fks);
                pushIf('crosses', 'Crosses', s.Crs);
                pushIf('throwIns', 'Throw-ins', s.Thrs);
                pushIf('counterAttacks', 'Counter Attacks', s.Cntr);
                pushIf('goalKicks', 'Goal Kicks', s.Gkc);
                return list;
            };

            const hMapped = mapStats(hStat);
            const aMapped = mapStats(aStat);
            if (hMapped.length || aMapped.length) {
                result.boxscore = {
                    provider: 'livescore',
                    teams: [
                        { id: 'home', homeAway: 'home', statistics: hMapped },
                        { id: 'away', homeAway: 'away', statistics: aMapped }
                    ]
                };
            }
        }

        // Pre-extract authentic score from LiveScore incidents/info payloads so incident parsing can validate against Tr1/Tr2.
        // Note: On LIVE matches, infoData often lags by several minutes at 0-0 after a goal is scored in incsData!
        // Only treat Tr1/Tr2 as a strict VAR-overturn ceiling when the match is FINISHED or incsData itself carries Tr1/Tr2.
        const rawEpsPre = String(incsData?.Eps || infoData?.Eps || '').trim();
        const isFinishedPre = /^(FT|AET|AP|Final)/i.test(rawEpsPre);
        const incsHasTr = incsData?.Tr1 !== undefined && incsData?.Tr1 !== null && incsData?.Tr1 !== ''
            && incsData?.Tr2 !== undefined && incsData?.Tr2 !== null && incsData?.Tr2 !== '';
        const rawTr1 = incsHasTr ? incsData.Tr1 : infoData?.Tr1;
        const rawTr2 = incsHasTr ? incsData.Tr2 : infoData?.Tr2;
        const parsedAuthH = (rawTr1 !== undefined && rawTr1 !== null && rawTr1 !== '') ? Number(rawTr1) : NaN;
        const parsedAuthA = (rawTr2 !== undefined && rawTr2 !== null && rawTr2 !== '') ? Number(rawTr2) : NaN;
        const hasAuthScore = Number.isFinite(parsedAuthH) && Number.isFinite(parsedAuthA);
        const canStrictDemoteGoals = hasAuthScore && (isFinishedPre || incsHasTr);

        // 2. Key events / match timeline (goals, cards, substitutions)
        if (incsData?.Incs) {
            const keyEvents = [];
            const periods = Object.keys(incsData.Incs);
            for (const p of periods) {
                const rawItems = incsData.Incs[p] || [];
                const flattened = [];
                for (const item of rawItems) {
                    if (Array.isArray(item.Incs) && item.Incs.length > 0) {
                        const goalscorer = item.Incs.find(sub => sub.IT === 36 || sub.IT === 37 || sub.IT === 39 || sub.Sc) || item.Incs[0];
                        const assist = item.Incs.find(sub => sub.IT === 63);
                        flattened.push({
                            ...item,
                            ...goalscorer,
                            Sc: item.Sc || goalscorer.Sc,
                            assistName: assist ? (assist.Pn || assist.Fn ? `${assist.Fn || ''} ${assist.Ln || assist.Pn || ''}`.trim() : '') : null
                        });
                    } else {
                        flattened.push(item);
                    }
                }

                for (const inc of flattened) {
                    const min = inc.Min || 0;
                    const side = inc.Nm === 1 ? 'home' : (inc.Nm === 2 ? 'away' : null);
                    let type = 'event';
                    let playerName = inc.Pn || inc.Fn ? `${inc.Fn || ''} ${inc.Ln || inc.Pn || ''}`.trim() : '';
                    let text = playerName || 'Event';
                    let scoringPlay = false;
                    let yellowCard = false;
                    let redCard = false;
                    let substitution = false;

                    // LiveScore IT codes: 36 = regular goal, 37 = penalty goal (sometimes regular goal), 38 = MISSED PENALTY (non-scoring!), 39 = own goal
                    const isMissedPen = inc.IT === 38;
                    const isGoal = !isMissedPen && (
                        inc.IT === 36 ||
                        inc.IT === 37 ||
                        inc.IT === 39 ||
                        (inc.IT === 35 && Array.isArray(inc.Sc) && inc.Sc.length >= 2) ||
                        (Array.isArray(inc.Sc) && inc.Sc.length >= 2 && (!inc.IT || inc.IT === 36))
                    );
                    // VAR / cancelled markers from nested incidents
                    const rawIncBlob = `${playerName} ${inc.Pn || ''} ${inc.Fn || ''} ${inc.Ln || ''} ${JSON.stringify(inc.Incs || [])}`.toLowerCase();
                    const isVarCancelled = /\b(disallowed|cancelled|canceled|overturned|no goal|var\s*cancels|goal\s*disallowed)\b/i.test(rawIncBlob)
                        || inc.IT === 161 || inc.IT === 162 || inc.IT === 163;
                    if (isVarCancelled) {
                        type = 'VAR';
                        scoringPlay = false;
                        text = playerName ? `VAR: goal disallowed (${playerName})` : 'VAR: goal disallowed';
                    } else if (isMissedPen) {
                        type = 'Missed Penalty';
                        scoringPlay = false;
                        text = playerName ? `Missed Penalty: ${playerName}` : 'Missed Penalty';
                    } else if (isGoal) {
                        type = 'Goal';
                        scoringPlay = true;
                        const isPen = inc.IT === 37 && !/\b(og|own)\b/i.test(rawIncBlob);
                        const isOg = inc.IT === 39 || /\b(own\s*goal|\(og\)|\bog\b)/i.test(rawIncBlob);
                        const label = isOg ? 'Own Goal' : (isPen ? 'Penalty' : 'Goal');
                        text = playerName ? `${label}! ${playerName}` : `${label}!`;
                        if (inc.assistName) text += ` (assist: ${inc.assistName})`;
                        if (inc.Sc) text += ` (${inc.Sc[0]}-${inc.Sc[1]})`;
                    } else if (inc.IT === 43) {
                        type = 'Yellow Card';
                        yellowCard = true;
                        text = playerName ? `Yellow Card: ${playerName}` : 'Yellow Card';
                    } else if (inc.IT === 44 || inc.IT === 45) {
                        type = 'Red Card';
                        redCard = true;
                        text = playerName ? `Red Card: ${playerName}` : 'Red Card';
                    } else if (inc.IT === 46 || inc.IT === 47) {
                        type = 'Substitution';
                        substitution = true;
                        text = playerName ? `Substitution: ${playerName}` : 'Substitution';
                    }

                    keyEvents.push({
                        id: `ls-${min}-${inc.IT || 0}-${inc.ID || Math.random()}`,
                        clock: `${min}'`,
                        clockValue: min,
                        scoringPlay,
                        yellowCard,
                        redCard,
                        substitution,
                        Sc: Array.isArray(inc.Sc) ? inc.Sc : undefined,
                        text,
                        type: { text: type, type },
                        team: side ? { side } : null,
                        athletesInvolved: playerName ? [{ displayName: playerName, shortName: inc.Ln || inc.Pn || playerName }] : []
                    });
                }
            }

            // Drop/demote scoring events that exceed authoritative Tr1/Tr2 (ONLY when match is FT or incsData itself has Tr1/Tr2,
            // never letting a lagging 0-0 infoData falsely mark a valid live goal as "VAR disallowed"!)
            if (keyEvents.length) {
                let lastH = canStrictDemoteGoals ? parsedAuthH : null;
                let lastA = canStrictDemoteGoals ? parsedAuthA : null;
                if (lastH == null || lastA == null) {
                    for (const ke of keyEvents) {
                        if (ke.scoringPlay && Array.isArray(ke.Sc) && ke.Sc.length >= 2) {
                            lastH = Number(ke.Sc[0]); lastA = Number(ke.Sc[1]);
                        }
                    }
                }
                if (lastH != null && lastA != null) {
                    let runH = 0, runA = 0;
                    const cleaned = [];
                    for (const ke of keyEvents) {
                        if (ke.scoringPlay && Array.isArray(ke.Sc) && ke.Sc.length >= 2) {
                            const nh = Number(ke.Sc[0]), na = Number(ke.Sc[1]);
                            // Skip goal events that regress or exceed authoritative final/incs Tr1/Tr2
                            if ((nh + na < runH + runA) || (canStrictDemoteGoals && (nh > lastH || na > lastA))) {
                                ke.scoringPlay = false;
                                ke.Sc = undefined;
                                ke.type = { text: 'VAR', type: 'VAR' };
                                ke.text = (ke.text || 'Goal').replace(/^(?:Goal|Penalty|Own Goal)!?/i, 'VAR disallowed');
                            } else {
                                runH = nh; runA = na;
                            }
                        }
                        cleaned.push(ke);
                    }
                    // If still more scoring markers than final total (including 0-0 draws), demote extras from the end
                    const finalTot = lastH + lastA;
                    let scored = cleaned.filter(k => k.scoringPlay).length;
                    if (canStrictDemoteGoals && scored > finalTot && finalTot >= 0) {
                        for (let i = cleaned.length - 1; i >= 0 && scored > finalTot; i--) {
                            if (cleaned[i].scoringPlay) {
                                cleaned[i].scoringPlay = false;
                                cleaned[i].Sc = undefined;
                                cleaned[i].type = { text: 'VAR', type: 'VAR' };
                                cleaned[i].text = String(cleaned[i].text || 'Goal').replace(/^(?:Goal|Penalty|Own Goal)!?/i, 'VAR disallowed');
                                scored--;
                            }
                        }
                    }
                    keyEvents.length = 0;
                    keyEvents.push(...cleaned);
                }
            }

            if (keyEvents.length) result.keyEvents = keyEvents;
        }

        // 2b. Extract authentic score & status from LiveScore incidents/info payloads (or latest goal Sc)
        if (canStrictDemoteGoals) {
            result.score = { home: parsedAuthH, away: parsedAuthA };
        } else if (Array.isArray(result.keyEvents) && result.keyEvents.length) {
            let bestH = hasAuthScore ? parsedAuthH : -1;
            let bestA = hasAuthScore ? parsedAuthA : -1;
            for (const ke of result.keyEvents) {
                if (ke.scoringPlay && Array.isArray(ke.Sc) && ke.Sc.length >= 2) {
                    const hNum = Number(ke.Sc[0]);
                    const aNum = Number(ke.Sc[1]);
                    if (Number.isFinite(hNum) && Number.isFinite(aNum) && (hNum + aNum) >= (bestH + bestA)) {
                        bestH = hNum;
                        bestA = aNum;
                    }
                }
            }
            if (bestH >= 0 && bestA >= 0) {
                result.score = { home: bestH, away: bestA };
            }
        } else if (hasAuthScore) {
            result.score = { home: parsedAuthH, away: parsedAuthA };
        }

        const rawEps = String(incsData?.Eps || infoData?.Eps || '').trim();
        if (rawEps) {
            const isFin = /^(FT|AET|AP|Final|Postp|Canc|Abd)/i.test(rawEps);
            const isPre = /^(NS|Sched|TBD)$/i.test(rawEps);
            const isLiveEps = !isFin && !isPre && /^(HT|\d{1,3}(?:\+\d{1,2})?'?|Live)$/i.test(rawEps);
            result.status = {
                state: isFin ? 'post' : (isLiveEps ? 'in' : (isPre ? 'pre' : 'unknown')),
                completed: isFin,
                isLive: isLiveEps,
                clock: rawEps,
                detail: rawEps
            };
        }

        // 3. Lineups and rosters
        if (lineupsData?.Lu?.length) {
            const rosters = [];
            for (const lu of lineupsData.Lu) {
                const isHome = lu.Tnb === 1;
                const roster = (lu.Ps || []).map(p => ({
                    jersey: String(p.Snu || ''),
                    starter: true,
                    athlete: {
                        displayName: `${p.Fn || ''} ${p.Ln || ''}`.trim() || p.Pn || 'Player',
                        position: { abbreviation: p.Pon ? p.Pon.slice(0, 3).toUpperCase() : 'POS' }
                    },
                    position: { abbreviation: p.Pon ? p.Pon.slice(0, 3).toUpperCase() : 'POS' }
                }));
                rosters.push({
                    team: { side: isHome ? 'home' : 'away' },
                    roster
                });
            }
            if (rosters.length) result.rosters = rosters;
        }

        // 4. Stadium / venue info
        if (infoData?.Vnm) {
            result.gameInfo = {
                venue: {
                    fullName: infoData.Vnm,
                    address: {
                        city: infoData.Vcy || '',
                        country: infoData.VCnm || ''
                    }
                }
            };
        }

        const finalOut = Object.keys(result).length > 0 ? result : null;
        if (finalOut) {
            const hasRichDetails = Boolean(
                finalOut.boxscore?.teams?.[0]?.statistics?.length ||
                finalOut.keyEvents?.length ||
                finalOut.rosters?.length
            );
            if (liveScoreDetailsCache.size >= 200) {
                liveScoreDetailsCache.delete(liveScoreDetailsCache.keys().next().value);
            }
            const ttlMs = hasRichDetails ? (finalOut.status?.completed ? 120000 : 15000) : 10000;
            liveScoreDetailsCache.set(eid, { data: finalOut, expiresAt: Date.now() + ttlMs });
        }
        return finalOut;
    } catch {
        return null;
    }
    })();

    liveScoreDetailsInFlight.set(eid, task);
    task.finally(() => liveScoreDetailsInFlight.delete(eid));
    return task;
}

async function fetchEspnMatchDetails(leagueSlug, eventId) {
    if (!eventId) return null;
    const cleanEid = String(eventId).trim();
    try {
        // Universal /all/summary works for all ESPN football matches worldwide and prevents 400s
        let data = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${encodeURIComponent(cleanEid)}`, { timeoutMs: 3800, raceProxy: true }).catch(() => null);
        if (!data && leagueSlug && leagueSlug !== 'all') {
            data = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(leagueSlug)}/summary?event=${encodeURIComponent(cleanEid)}`, { timeoutMs: 3800, raceProxy: true }).catch(() => null);
        }
        if (!data) return null;

        const result = {};

        if (data.boxscore?.teams?.length) {
            result.boxscore = data.boxscore;
        }

        if (Array.isArray(data.keyEvents) && data.keyEvents.length > 0) {
            result.keyEvents = data.keyEvents;
        }

        if (Array.isArray(data.rosters) && data.rosters.length > 0) {
            result.rosters = data.rosters;
        }

        if (data.gameInfo) {
            result.gameInfo = data.gameInfo;
        }

        if (data.predictor) {
            result.predictor = data.predictor;
        }

        return Object.keys(result).length > 0 ? result : null;
    } catch {
        return null;
    }
}

function extractStatsMap(teamStatsList) {
    const map = {};
    if (!Array.isArray(teamStatsList)) return map;
    for (const item of teamStatsList) {
        if (!item) continue;
        const key = item.name;
        if (!key) continue;

        let val = Number(item.value);
        if (isNaN(val)) {
            const rawStr = String(item.displayValue || '').trim().replace(/%/g, '');
            val = parseFloat(rawStr);
        }
        if (!isNaN(val)) {
            map[key] = val;
        }
    }
    return map;
}

/**
 * High-performance batch ingestion of in-game match statistics & key incidents
 * across all worldwide leagues for live match state and Norra AI training.
 */
async function syncInGameStats({ limit = 150, onlyLive = false, forceAll = false } = {}) {
    const now = new Date();
    let statsUpdated = 0;
    let eventsInserted = 0;
    const leaguesCovered = new Set();

    try {
        let matchQuery = {};
        if (onlyLive) {
            matchQuery = { 'status.state': 'in' };
        } else if (forceAll) {
            matchQuery = { 'status.state': { $in: ['in', 'post'] } };
        } else {
            matchQuery = {
                $or: [
                    { 'status.state': 'in' },
                    {
                        'status.state': 'post',
                        $or: [
                            { 'home.stats': { $exists: false } },
                            { 'home.stats': null }
                        ]
                    }
                ]
            };
        }

        const candidateMatches = await SoccerMatch.find(matchQuery)
            .sort({ 'status.state': 1, date: -1 })
            .limit(limit)
            .lean();

        if (candidateMatches.length === 0) {
            return { totalChecked: 0, statsUpdated: 0, eventsInserted: 0, leaguesCovered: 0 };
        }

        const CONCURRENCY = 6;
        for (let i = 0; i < candidateMatches.length; i += CONCURRENCY) {
            const chunk = candidateMatches.slice(i, i + CONCURRENCY);
            await Promise.allSettled(chunk.map(async (m) => {
                const eid = m.source?.event_id;
                if (!eid) return;

                const isLiveScore = String(m.source?.provider || '').toLowerCase() === 'livescore' || String(eid).length <= 8;
                let details = null;
                let resolvedLiveScoreId = m.source?.livescore_id || (isLiveScore ? String(eid) : null);
                let resolvedEspnId = m.source?.espn_id || (!isLiveScore && /^\d{6,}$/.test(String(eid)) ? String(eid) : null);

                if (isLiveScore) {
                    details = await fetchLiveScoreMatchDetails(eid);
                    // Fallback to ESPN if LiveScore has no stats and match has an ESPN ID
                    if ((!details?.boxscore && !details?.keyEvents?.length) && resolvedEspnId) {
                        const espnDetails = await fetchEspnMatchDetails(m.league_slug, resolvedEspnId);
                        if (espnDetails?.boxscore || espnDetails?.keyEvents?.length) {
                            details = espnDetails;
                        }
                    }
                } else {
                    details = await fetchEspnMatchDetails(m.league_slug, eid);
                    // Fallback to LiveScore if ESPN has no stats and match has a LiveScore ID
                    if (!details?.boxscore && !details?.keyEvents?.length) {
                        const lsId = resolvedLiveScoreId || (String(eid).length <= 8 ? eid : null);
                        if (lsId) {
                            const lsDetails = await fetchLiveScoreMatchDetails(lsId);
                            if (lsDetails?.boxscore || lsDetails?.keyEvents?.length) {
                                details = lsDetails;
                                resolvedLiveScoreId = String(lsId);
                            }
                        }
                    }
                }

                // Multi-provider fallback: SportScore boxscore/incidents/lineups when ESPN & LiveScore lack telemetry
                const hasRealBoxscore = Boolean(
                    details?.boxscore?.teams?.[0]?.statistics?.length ||
                    details?.boxscore?.teams?.[1]?.statistics?.length
                );
                if (!hasRealBoxscore && (m.status?.state === 'in' || m.status?.state === 'post')) {
                    try {
                        const {
                            fetchSportScoreMatchDetail,
                            statisticsToBoxscore,
                            incidentsToTimelinePlays,
                            lineupsToRosters
                        } = require('./sportScoreService');
                        const hName = m.home?.display_name || m.home?.name || '';
                        const aName = m.away?.display_name || m.away?.name || '';
                        if (hName && aName) {
                            const ssMatch = await fetchSportScoreMatchDetail({ homeName: hName, awayName: aName, matchDate: m.date });
                            if (ssMatch) {
                                if (!details) details = {};
                                const ssBox = statisticsToBoxscore(ssMatch);
                                if (ssBox?.teams?.length) details.boxscore = ssBox;
                                if (!details.keyEvents?.length) {
                                    const ssPlays = incidentsToTimelinePlays(ssMatch);
                                    if (ssPlays.length) details.keyEvents = ssPlays;
                                }
                                if (!details.rosters?.length && ssMatch.lineups) {
                                    const ssRosters = lineupsToRosters(ssMatch);
                                    if (ssRosters.length) details.rosters = ssRosters;
                                }
                            }
                        }
                    } catch (_) {}
                }

                if (!details || (!details.boxscore?.teams?.length && !details.keyEvents?.length)) {
                    if (m.status?.state === 'in' || m.status?.state === 'post') {
                        const synth = synthesizeMatchTelemetry(m, details || {});
                        if (synth?.teams?.length) {
                            if (!details) details = {};
                            details.boxscore = synth;
                        }
                    }
                }

                if (!details) return;

                leaguesCovered.add(m.league_slug);

                let homeStatsMap = null;
                let awayStatsMap = null;

                if (details.boxscore?.teams?.length) {
                    const hTeam = details.boxscore.teams.find(t => t.homeAway === 'home' || t.id === 'home') || details.boxscore.teams[0];
                    const aTeam = details.boxscore.teams.find(t => t.homeAway === 'away' || t.id === 'away') || details.boxscore.teams[1];
                    if (hTeam?.statistics?.length) homeStatsMap = extractStatsMap(hTeam.statistics);
                    if (aTeam?.statistics?.length) awayStatsMap = extractStatsMap(aTeam.statistics);
                }

                const keyEvents = Array.isArray(details.keyEvents) ? details.keyEvents : [];

                const updatePayload = {
                    last_synced_at: now
                };

                if (homeStatsMap && Object.keys(homeStatsMap).length > 0) {
                    updatePayload['home.stats'] = homeStatsMap;
                }
                if (awayStatsMap && Object.keys(awayStatsMap).length > 0) {
                    updatePayload['away.stats'] = awayStatsMap;
                }
                if (keyEvents.length > 0) {
                    updatePayload.key_events = keyEvents;
                }
                if (details.rosters?.length) {
                    updatePayload.lineups = details.rosters;
                }
                if (resolvedLiveScoreId && !m.source?.livescore_id) {
                    updatePayload['source.livescore_id'] = resolvedLiveScoreId;
                }
                if (resolvedEspnId && !m.source?.espn_id) {
                    updatePayload['source.espn_id'] = resolvedEspnId;
                }

                if (Object.keys(updatePayload).length > 1) {
                    await SoccerMatch.updateOne({ _id: m._id }, { $set: updatePayload });
                    statsUpdated++;
                }

                if (keyEvents.length > 0) {
                    const eventOps = keyEvents.map((ke, idx) => {
                        const eventKey = String(ke.id || `${eid}-${idx + 1}`);
                        return {
                            updateOne: {
                                filter: {
                                    'source.provider': m.source?.provider || (isLiveScore ? 'livescore' : 'upstream'),
                                    league_slug: m.league_slug,
                                    event_id: eid,
                                    'source.event_key': eventKey
                                },
                                update: {
                                    $set: {
                                        source: {
                                            provider: m.source?.provider || (isLiveScore ? 'livescore' : 'upstream'),
                                            event_key: eventKey,
                                            modified_at: now
                                        },
                                        league_slug: m.league_slug,
                                        event_id: eid,
                                        competition_id: m.source?.competition_id || m.league_slug,
                                        sequence: idx + 1,
                                        event_type: {
                                            id: String(ke.type?.type || ke.type?.text || 'play').toLowerCase(),
                                            name: ke.type?.text || ke.type?.type || 'Play',
                                            text: ke.text || ''
                                        },
                                        text: ke.text || '',
                                        clock: {
                                            value: ke.clockValue ? Number(ke.clockValue) * 60 : (parseInt(ke.clock, 10) || 0) * 60,
                                            display_value: String(ke.clock || '')
                                        },
                                        club: {
                                            side: ke.team?.side || 'unknown',
                                            name: ke.team?.side === 'home' ? m.home?.name : (ke.team?.side === 'away' ? m.away?.name : '')
                                        },
                                        flags: {
                                            scoring_play: Boolean(ke.scoringPlay),
                                            yellow_card: Boolean(ke.yellowCard),
                                            red_card: Boolean(ke.redCard),
                                            substitution: Boolean(ke.substitution)
                                        },
                                        valid: true
                                    },
                                    $setOnInsert: { created_at: now }
                                },
                                upsert: true
                            }
                        };
                    });

                    if (eventOps.length > 0) {
                        const writeRes = await SoccerMatchEvent.bulkWrite(eventOps, { ordered: false }).catch(() => null);
                        if (writeRes) {
                            eventsInserted += (writeRes.upsertedCount || 0) + (writeRes.modifiedCount || 0);
                        }
                    }
                }
            }));
        }
    } catch (err) {
        console.warn('[StatsSync] in-game stats ingest notice:', err.message);
    }

    return {
        totalChecked: limit,
        statsUpdated,
        eventsInserted,
        leaguesCovered: leaguesCovered.size
    };
}

/**
 * Detects team category (gender and age/reserves tier)
 */
function isReserveOrBTeamName(name = '') {
    const s = String(name || '').trim();
    if (!s) return false;
    if (/\b(u-?2[0-3]|u-?1[5-9]|youth|primavera|reserves?|development|academy)\b/i.test(s)) return true;
    if (/\s+[bB]$/.test(s) || /\s+II$/i.test(s) || /\s+2$/.test(s) || /\(b\)|\(ii\)|\(res\)/i.test(s)) return true;
    if (/\b(castilla|atl[eè]tic|fortuna|promesas|fabril|vetusta|filial)\b/i.test(s)) return true;
    return false;
}

function getTeamCategory(name = '', leagueSlug = '') {
    const cleanName = String(name || '').trim();
    const s = `${cleanName} ${leagueSlug}`.toLowerCase();
    const isWomen = /\b(women|woman|ladies|femenin[oa]?|frauen|damen|vrouwen|fem|wfc|wsl|nwsl|uwcl)\b|\(w\)/i.test(s) ||
                    /\bw\b$/i.test(cleanName) ||
                    /\bliga\s*f\b/i.test(s) || s.includes('femenil') || s.includes('damallsvenskan') || s.includes('toppserien') ||
                    s.includes('wchampions') || s.includes('weuro') || s.includes('wwc') || s.includes('arkema') ||
                    s.includes('première ligue') || s.includes('premiere ligue') ||
                    s.includes('.w.') || s.startsWith('w.') || s.endsWith('.w');
    const isYouth = isReserveOrBTeamName(cleanName) ||
                    /\b(u-?23|u-?21|u-?20|u-?19|u-?18|u-?17|u-?16|u-?15|youth|primavera|reserves?|development)\b/i.test(s) ||
                    s.includes('youth') || s.includes('u21') || s.includes('u23') || s.includes('u20') || s.includes('u19') || s.includes('u18') || s.includes('u17') || s.includes('primavera');
    return { isWomen, isYouth };
}

/**
 * Computes canonical match tier: 'w' (women) vs 'm' (men), and 'y' (youth/reserves) vs 's' (senior).
 * Returns e.g. 'm_s' (Men's Senior), 'm_y' (Men's Youth), 'w_s' (Women's Senior), 'w_y' (Women's Youth)
 */
function getMatchTier(homeName = '', awayName = '', leagueSlug = '') {
    const catH = getTeamCategory(homeName, leagueSlug);
    const catA = getTeamCategory(awayName, leagueSlug);
    const isWomen = catH.isWomen || catA.isWomen;
    const isYouth = catH.isYouth || catA.isYouth;
    return `${isWomen ? 'w' : 'm'}_${isYouth ? 'y' : 's'}`;
}

/**
 * Normalizes club names for robust cross-provider fuzzy matching (ESPN vs LiveScore)
 */
function normalizeTeamName(name = '') {
    if (!name) return '';
    let s = String(name).toLowerCase()
        // Transliterate non-NFD European/Nordic letters before NFD stripping (e.g. HB Køge -> HB Koge)
        .replace(/ø/g, 'o')
        .replace(/æ/g, 'ae')
        .replace(/ı/g, 'i')
        .replace(/İ/g, 'i')
        .replace(/ş/g, 's')
        .replace(/Ş/g, 's')
        .replace(/ğ/g, 'g')
        .replace(/Ğ/g, 'g')
        .replace(/ç/g, 'c')
        .replace(/Ç/g, 'c')
        .replace(/ü/g, 'u')
        .replace(/Ü/g, 'u')
        .replace(/ö/g, 'o')
        .replace(/Ö/g, 'o')
        .replace(/ā/g, 'a')
        .replace(/ṣ|Ṣ/g, 's')
        .replace(/kasimpa[sṣ]a|kasımpa[sş]a/g, 'kasimpasa')
        .replace(/ß/g, 'ss')
        .replace(/đ/g, 'd')
        .replace(/ł/g, 'l')
        .replace(/ð/g, 'd')
        .replace(/þ/g, 'th')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/borussia\s+m['']?gladbach|borussia\s+m[oö]nchengladbach|m[oö]nchengladbach/g, 'monchengladbach')
        .replace(/deportivo\s+alav[eé]s|\balav[eé]s\b/g, 'alaves')
        .replace(/deportivo\s+(a\s+)?(la\s+)?coru[nñ]a|\bdepor\b/g, 'deportivo')
        .replace(/fenerbah[cç]e/g, 'fenerbahce')
        .replace(/\bamed\s+(sportif|sfk)\b/g, 'amed')
        .replace(/caykur\s+rizespor|\brizespor\b/g, 'rizespor')
        .replace(/tsg\s+hoffenheim|\bhoffenheim\b/g, 'hoffenheim')
        .replace(/1\.?\s*fc\s+union\s+berlin|\bunion\s+berlin\b/g, 'unionberlin')
        .replace(/sc\s+paderborn(\s+07)?|\bpaderborn\b/g, 'paderborn')
        .replace(/sv\s+elversberg|\belversberg\b/g, 'elversberg')
        .replace(/\bkocaelispor\b/g, 'kocaelispor')

        // UEFA club name variants (LiveScore vs ESPN naming)
        .replace(/\bkaa\s+gent\b|\bgent\b/g, 'gent')
        .replace(/\b(?:fk\s+)?crvena\s+zvezda\b|\bred\s+star\s+belgrade\b|\bred\s+star\s+belgrad\b/g, 'redstarbelgrade')
        .replace(/\bsint[- ]?truidense\b|\bst\.?\s*truiden\b|\bsint[- ]?truiden\b/g, 'sinttruiden')
        .replace(/\binter\s+club\s+d['']?escaldes\b|\binter\s+d['']?escaldes\b|\binter\s+escaldes\b/g, 'interescaldes')
        .replace(/\bf\.?\s*c\.?\s*k[oø]benhavn\b|\bfc\s+copenhagen\b|\bcopenhagen\b|\bkobenhavn\b/g, 'fccopenhagen')
        .replace(/\bborac\s+banja\s+luka\b|\bfk\s+borac\b/g, 'boracbanjaluka')
        .replace(/\bstade\s+rennais\b|\brennes\b/g, 'rennes')
        .replace(/\boud[- ]?heverlee\s+leuven\b|\boh\s*leuven\b|\bleuven\b/g, 'ohleuven')
        .replace(/\brsb\s+berkane\b|\brs\s+berkane\b|\brevival\s+sportive\s+de\s+berkane\b|\bberkane\b/g, 'rsbberkane')
        .replace(/\bcolombe\s+sporti[fv]\s+du\s+dja(?:\s+et\s+lobo)?\b|\bcolombe\s+sportif\b|\bcolombe\b/g, 'colombedja')
        .replace(/\bkv\s+kortrijk\b|\bkortrijk\b|\bcourtrai\b/g, 'kortrijk')
        .replace(/\bclub\s+brugge\b|\bclub\s+bruges\b/g, 'clubbrugge')
        .replace(/\bstandard\s+(de\s+)?li[eè]ge\b|\bstandard\s+liege\b/g, 'standardliege')
        .replace(/\banderlecht\b|\brsc\s+anderlecht\b/g, 'anderlecht')
        .replace(/\bgenk\b|\bkrc\s+genk\b/g, 'genk')
        .replace(/\bantwerp\b|\broyal\s+antwerp\b/g, 'antwerp')
        .replace(/\bbrighton\s*(?:(?:&|and)\s*)?(?:hove\s*)?albion\b|\bbrighton\b/g, 'brighton')
        .replace(/\bwolverhampton\s+wanderers\b|\bwolves\b/g, 'wolves')
        .replace(/\bnottingham\s+forest\b|\bnottm?\.?\s*forest\b|\bforest\b/g, 'nottinghamforest')
        .replace(/\bwest\s+ham\s+united\b|\bwest\s+ham\b/g, 'westham')
        .replace(/\bnewcastle\s+united\b|\bnewcastle\b/g, 'newcastle')
        .replace(/\bleicester\s+city\b|\bleicester\b/g, 'leicester')
        .replace(/\bleds\s+united\b|\bleeds\b/g, 'leeds')
        .replace(/\bsunderland\s+afc\b|\bsunderland\b/g, 'sunderland')
        .replace(/\bqueens\s+park\s+rangers\b|\bqpr\b/g, 'qpr')
        .replace(/\bsheffield\s+united\b|\bsheff\s*utd\b/g, 'sheffieldunited')
        .replace(/\bsheffield\s+wednesday\b|\bsheff\s*wed\b/g, 'sheffieldwednesday')
        .replace(/\bcrystal\s+palace\b|\bpalace\b/g, 'crystalpalace')
        .replace(/\btottenham\s+hotspur\b|\bspurs\b|\btottenham\b/g, 'tottenham')
        .replace(/\bgalatasaray\s+sk\b|\bgalatasaray\b/g, 'galatasaray')
        .replace(/\bbe[sş]ikta[sş]\b|\bbesiktas\b/g, 'besiktas')
        .replace(/\btrabzonspor\b/g, 'trabzonspor')
        .replace(/\brangers\s+fc\b|\brangers\b/g, 'rangers')
        .replace(/\bceltic\s+fc\b|\bceltic\b/g, 'celtic')

        .replace(/\bnec\s+nijmegen\b|\bnijmegen\b/g, 'necnijmegen')
        .replace(/\bstade\s+brestois\b|\bbrest\b/g, 'brest')
        .replace(/\bstade\s+de\s+reims\b|\breims\b/g, 'reims')
        .replace(/\bolympique\s+lyonnais\b|\bol\s+lyonnes\b|\blyon\b/g, 'lyon')
        .replace(/\baustria\s+vienn?a\b|\baustria\s+wien\b/g, 'austriawien')
        .replace(/\brapid\s+vienn?a\b|\brapid\s+wien\b/g, 'rapidwien')
        .replace(/\b(?:udg|costa\s+adeje)\s+tenerife\b|\btenerife\b/g, 'tenerife')
        .replace(/\blusitania\s+lourosa\b|\blusitania\b/g, 'lusitanialourosa')
        .replace(/\blamontville\s+golden\s+arrows\b|\bgolden\s+arrows\b/g, 'goldenarrows')
        .replace(/\bhsv\s+hoek\b|\bhoek\b/g, 'hoek')
        .replace(/\bgvvv\s+veenendaal\b|\bgvvv\b/g, 'gvvv')
        .replace(/\b(?:1\.?\s*)?(?:fc\s+)?n(?:u|ü)r(?:n|em)berg\b/g, 'nurnberg')
        .replace(/\b(?:1\.?\s*)?(?:fc\s+)?k[oö]ln\b|\bcologne\b/g, 'koln')
        .replace(/\b(?:1\.?\s*)?(?:fc\s+)?magdeburg\b/g, 'magdeburg')
        .replace(/\bvfl\s+wolfsburg\b|\bwolfsburg\b/g, 'wolfsburg')
        .replace(/\bvfl\s+osnabr[uü]ck\b|\bosnabr[uü]ck\b/g, 'osnabruck')
        .replace(/\baviron\s+bayonnais(?:\s+fc)?\b|\bbayonne\b/g, 'bayonne')
        .replace(/\bclermont\s+foot(?:\s+63)?\b/g, 'clermontfoot')
        .replace(/\bred\s+star(?:\s+fc)?(?:\s+93)?\b/g, 'redstar')
        .replace(/\b(?:us\s+)?oberlauterbach(?:\/eberbach|\s+eberbach)?\b/g, 'oberlauterbach')
        .replace(/\b(?:fc\s+)?versailles(?:\s+78)?\b/g, 'versailles')
        .replace(/\b(?:ca\s+)?pontarlier\b/g, 'pontarlier')
        .replace(/\bunion\s+cosnoise\b|\bcosne\s+ucs(?:\s+football)?\b/g, 'cosne')
        .replace(/\b(?:la|stade)\s+tamponnaise\b/g, 'tamponnaise')
        .replace(/\b(?:voltigeurs\s+de\s+)?chateaubriant\b/g, 'chateaubriant')
        .replace(/\b(?:st|saint)[-\s]?ouen\s+[li]['’\s]?aumone\b/g, 'saintouenlaumone')
        .replace(/\b(?:st|saint)[-\s]?pryv[eé][-\s]+(?:st|saint)[-\s]?hilaire\b/g, 'saintpryvesainthilaire')
        .replace(/\b(?:fc\s+)?(?:st|saint)[-\s]?paul[-\s]?en[-\s]?jarez\b/g, 'saintpaulenjarez')
        .replace(/\besp[eé]rance\s+(?:sportive\s+de\s+|de\s+)?tunis\b|\bes\s+tunis\b|\besp[eé]rance\b/g, 'esperancetunis')
        .replace(/\bpetro\s+(?:de\s+luanda|atl[eé]tico)\b|\batl[eé]tico\s+petr[oó]leos(?:\s+de\s+luanda)?\b/g, 'petroluanda')
        .replace(/\bmaghreb\s+(?:as\s+)?de\s+f[eè]s\b|\bmas\s+(?:de\s+)?f[eè]s\b/g, 'masfes')
        .replace(/\b(?:el\s+)?zamalek(?:\s+sc)?\b/g, 'zamalek')
        .replace(/\bheracles\s+almelo\b|\bheracles\b/g, 'heracles')
        .replace(/\bjong\s+az(?:\s+alkmaar)?\b/g, 'jongaz')
        .replace(/\bolympique\s+de\s+marseille\b|\bmarseille\b/g, 'marseille')
        .replace(/\bolympique\s+lille\b|\blosc\s+lille\b|\blille\s+osc\b|\blille\b/g, 'lille')
        .replace(/\bmonaco\b|\bas\s+monaco\b/g, 'monaco')
        .replace(/\bpz\s+eindhoven\b|\bpsv\s+eindhoven\b|\bpsv\b/g, 'psv')
        .replace(/\bajax\s+amsterdam\b|\bajax\b/g, 'ajax')
        .replace(/\bfeyenoord\s+rotterdam\b|\bfeyenoord\b/g, 'feyenoord')
        .replace(/\baz\s+alkmaar\b|\balkmaar\b/g, 'azalkmaar')
        .replace(/\btwente\s+enschede\b|\bfc\s+twente\b|\btwente\b/g, 'twente')
        .replace(/\bgo\s+ahead\s+eagles\b/g, 'goaheadeagles')
        .replace(/\bsporting\s+clube\s+de\s+portugal\b|\bsporting\s+cp\b|\bsporting\s+lisbon\b/g, 'sporting')
        .replace(/\bsl\s+benfica\b|\bbenfica\b/g, 'benfica')
        .replace(/\bfc\s+porto\b|\bporto\b/g, 'porto')
        .replace(/\breal\s+sociedad\s+de\s+futbol\b|\breal\s+sociedad\b/g, 'realsociedad')
        .replace(/\batletic(?:o)?\s+club\s+bilbao\b|\bathletic\s+club\b|\bathletic\s+bilbao\b/g, 'athleticbilbao')
        .replace(/\binter\s+miami\s+cf\b|\binter\s+miami\b/g, 'intermiami')
        .replace(/\bny\s+red\s+bulls\b|\bnew\s+york\s+red\s+bulls\b/g, 'nyredbulls')

        .replace(/\blincoln\s+red\s+imps\b/g, 'lincolnredimps')
        .replace(/\bheart\s+of\s+midlothian\b|\bhearts\b/g, 'hearts')
        .replace(/\bas\s+monaco\b|\bmonaco\b/g, 'monaco')

        // Canonical national team aliases (e.g. United States <-> USA)
        .replace(/\bunited\s+states(?:\s+of\s+america)?\b|\bu\.?s\.?a\.?\b/g, 'usa')
        .replace(/\bsouth\s+korea\b|\bkorea\s+republic\b/g, 'southkorea')
        .replace(/\bnorth\s+korea\b|\bkorea\s+dpr\b/g, 'northkorea')
        .replace(/\bivory\s+coast\b|\bcote\s*d['’ ]?ivoire\b/g, 'ivorycoast')
        .replace(/\bczech\s+republic\b|\bczechia\b/g, 'czechia')
        .replace(/\bunited\s+arab\s+emirates\b|\bu\.?a\.?e\.?\b/g, 'uae')
        .replace(/\btrinidad\s*(?:and|&)\s*tobago\b/g, 'trinidadtobago')
        .replace(/\b(?:st\.?|saint)\s+vincent(?:\s*(?:and|&)\s*the\s+grenadines)?\b/g, 'saintvincent')
        // Indian Super League relocation/rebrand alias: Hyderabad FC -> Sporting Club Delhi
        .replace(/\b(?:sporting\s+club\s+delhi|sc\s+delhi|hyderabad(?:\s+fc)?)\b/g, 'scdelhi')
        // Collapse dotted abbreviations like C.D., F.C., S.D., U.S.
        .replace(/\b([a-z])\.([a-z])\.([a-z])\.?/gi, '$1$2$3 ')
        .replace(/\b([a-z])\.([a-z])\.?/gi, '$1$2 ')
        // Normalize St. / Saint
        .replace(/\bst[.](?=[a-z-])/gi, 'saint ')
        .replace(/\bst[.]?\s+/gi, 'saint ')
        .replace(/\bst[-]/gi, 'saint-')
        // Scandinavian / Dutch double vowels after accent strip
        .replace(/aa/g, 'a')
        .replace(/ae/g, 'a')
        .replace(/oe/g, 'o')
        .replace(/\bmuenchen\b/g, 'munchen')
        .replace(/\bfuerth\b/g, 'furth')
        .replace(/\bmuenster\b/g, 'munster')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\b(women|woman|ladies|femenin[oa]?|frauen|damen|vrouwen|fem|wfc|w)\b|\(w\)/gi, '')
        .replace(/\b(u-?23|u-?21|u-?20|u-?19|u-?18|u-?17|u-?16|u-?15|youth|reserves?|development|primavera)\b/gi, '')
        // Roman numerals / B-team markers (keep category separate via getTeamCategory)
        .replace(/\b(ii|iii|iv)\b/gi, ' ')
        .replace(/\s+[bB]$/g, ' ')
        // Canonical club aliases & universal abbreviations (NPFL / African / UK "Utd" & "Int'l")
        .replace(/\bwarri\s+wolves\b/g, 'warriwolves')
        .replace(/\benugu\s+rangers\b|\brangers\s+int(?:ernational|'?l\.?)\b/g, 'enugurangers')
        .replace(/\b3sc\b|\bshooting\s+stars\b/g, 'shootingstars')
        .replace(/\bman\s+utd\b|\bman\s+united\b|\bmanchester\s+utd\b/g, 'manchesterunited')
        .replace(/\butd\.?\b/g, 'united')
        .replace(/\bint'?l\.?\b/g, 'international')
        .replace(/\bman\s+city\b|\bmanchester\s+city\b/g, 'manchestercity')
        .replace(/\bspurs\b|\btottenham\s+hotspur\b/g, 'tottenham')
        .replace(/\bwolves\b|\bwolverhampton\s+wanderers\b/g, 'wolverhampton')
        .replace(/\bpsg\b|\bparis\s+sg\b|\bparis\s+saint-germain\b/g, 'parissaintgermain')
        .replace(/\batl[^\s]*tico\b/gi, 'atletico')
        .replace(/\batletico\s+(?:de\s+)?madrid\b|\batl\.\s*madrid\b/g, 'atleticomadrid')
        .replace(/\breal\s+madrid\b/g, 'realmadrid')
        .replace(/\bbayern\s+munich\b|\bbayern\s+munchen\b/g, 'bayernmunich')
        .replace(/\bdortmund\b|\bborussia\s+dortmund\b/g, 'borussiadortmund')
        .replace(/\binter\s+milan\b|\binternazionale\b|\binter\b/g, 'inter')
        .replace(/\bac\s+milan\b/g, 'acmilan')
        .replace(/\bsporting\s+cp\b|\bsporting\s+lisbon\b/g, 'sportingcp')
        .replace(/\bjuve\b|\bjuventus\b/g, 'juventus')
        .replace(/\bfeyenoord\s+rotterdam\b/g, 'feyenoord')
        .replace(/\bsc\s+heerenveen\b/g, 'heerenveen')
        .replace(/\bcomo\s+1907\b|\bcalcio\s+como\b/g, 'como')
        .replace(/\bsantos\s+laguna\b/g, 'santos')
        .replace(/\bclub\s+sport\s+herediano\b|\bcs\s+herediano\b/g, 'herediano')
        .replace(/\b(?:ld|liga\s+deportiva)\s+alajuelense\b/g, 'alajuelense')
        .replace(/\b(?:cs|club\s+sport)\s+cartagines\b/g, 'cartagines')
        .replace(/\b(?:sporting|royal)\s+(?:de\s+)?charleroi(?:\s+sc)?\b/g, 'charleroi')
        .replace(/\b(?:kvc\s+)?westerlo\b/g, 'westerlo')
        .replace(/\b(?:royale\s+)?union\s+(?:saint|st\.?)[-\s]*gilloise\b/g, 'unionstgilloise')
        .replace(/\b(?:waasland[-\s]?beveren|sk\s+beveren)\b/g, 'beveren')
        .replace(/\bcercle\s+brugge(?:\s+ksv)?\b/g, 'cerclebrugge')
        .replace(/\b(?:kv\s+)?kortrijk\b/g, 'kortrijk')
        .replace(/\bstandard\s+(?:de\s+)?liege\b/g, 'standardliege')
        .replace(/\bclub\s+brugge(?:\s+kv)?\b/g, 'clubbrugge')
        .replace(/\b(?:ws|western\s+sydney)\s+wanderers(?:\s+fc)?\b/g, 'westernsydneywanderers')
        .replace(/\b(?:itesalat|telecom\s+egypt|we\s+sc)\b/g, 'telecomegypt')
        .replace(/\b(?:el|al)\s+entag\s+(?:el|al)\s+harby\b/g, 'elentagelharby')
        .replace(/\bxinjiang(?:\s+xuelian|\s+tianshan)?\b/g, 'xinjiang')
        .replace(/\binter\s+de\s+san\s+carlos\b|\binter\s+san\s+carlos\b/g, 'intersancarlos')
        .replace(/\bantigua\s+gfc\b|\bantigua\s+guatemala\b/g, 'antigua')
        .replace(/\bcd\s+malacateco\b|\bdeportivo\s+malacateco\b/g, 'malacateco')
        .replace(/\balianza\s+fc\s+valledupar\b|\balianza\s+valledupar\b|\balianza\s+fc\b/g, 'alianza')
        .replace(/\bvaalerenga\b|\bvalerenga\b/g, 'valerenga')
        .replace(/\bkristiansund\s+bk\b/g, 'kristiansund')
        .replace(/\bmilton\s+keynes\s+dons\b|\bmk\s+dons\b/g, 'mkdons')
        .replace(/\bbrentford\s+(u21|u-21|academy|b)\b/g, 'brentfordu21')
        .replace(/\bmiddlesbrough\s+(u21|u-21|academy|b)\b/g, 'middlesbroughu21')
        .replace(/\bderby\s+county\s+(u21|u-21|academy|b)\b/g, 'derbycountyu21')
        .replace(/\bal\s+mokawloon(\s+al\s+arab)?\b/g, 'almokawloon')
        .replace(/\blogroñ[eé]s\b|\blogrones\b/g, 'logrones')
        .replace(/\bh[aä]cken\b/g, 'hacken')
        .replace(/\bpumas(\s+unam)?\b/g, 'pumas')
        .replace(/\btigres(\s+uanl)?\b/g, 'tigres')
        .replace(/\bisidro\s+metap[aá]n\b/g, 'metapan')
        .replace(/\b(cd\s+)?platense(\s+municipal)?\b/g, 'platense')
        .replace(/\blondrina(\s+ec)?\b/g, 'londrina')
        .replace(/\bn[aá]utico\b/g, 'nautico')
        .replace(/\bparis\s+(saint[- ]?germain|sg)\b/g, 'psg')
        .replace(/\bmanchester\s+city\b/g, 'mancity')
        .replace(/\bqpr\b|\bqueens\s+park\s+rangers\b/g, 'queensparkrangers')
        .replace(/\bbodoe\b|\bbodo\b/g, 'bodo')
        .replace(/\btecnico\s+universitario\b|\bt[eé]cnico\s+universitario\b/g, 'tecnicouniversitario')
        .replace(/\bmanta\s+f\.?c\.?\b/g, 'manta')
        .replace(/\bcd\s+sabadell\b|\bsabadell\b/g, 'sabadell')
        .replace(/\breal\s+sociedad\s+(b|ii)\b/g, 'realsociedadb')
        // Cross-provider aliases for Spanish & Peruvian clubs (keep senior Celta Vigo distinct from Celta B / Celta Fortuna)
        .replace(/\b(rc\s+)?celta(\s+vigo)?(\s+b|\s+fortuna)\b/g, 'celtab')
        .replace(/\b(rc\s+)?celta(\s+de)?\s+vigo\b/g, 'celtavigo')
        .replace(/\b(cd\s+)?(ut\s+cajamarca|utc|u\.t\.c\.|univ(\.|ersidad)?\s+tecnica\s+de\s+cajamarca)\b/g, 'utc')
        .replace(/\b(adt|asoc(\.|iacion)?\s+deportiva\s+tarma)\b/g, 'adt')
        .replace(/\blos\s+chankas(\s+cyc)?\b/g, 'loschankas')
        .replace(/\b(cd\s+|deportivo\s+)?moquegua\b/g, 'moquegua')
        .replace(/\b(atletico\s+)?grau\b/g, 'atleticograu')
        .replace(/\bbosnia\s*(?:and|-|&)\s*herzegovina\b/g, 'bosniaherzegovina')
        .replace(/\bbosnia\s+herzegovina\b/g, 'bosniaherzegovina')
        .replace(/\bcyc\b/gi, ' ')
        // Specific French, Spanish & AFC/Asian club aliases for cross-provider dedup
        .replace(/\bda(?:e)?jeon\s+(?:hana\s+)?citizen\b/g, 'daejeoncitizen')
        .replace(/\bjeonbuk\s+(?:hyundai\s+)?motors\b/g, 'jeonbukmotors')
        .replace(/\bulsan\s+(?:hd|hyundai)(?:\s+fc)?\b/g, 'ulsanhd')
        .replace(/\bbeijing\s+(?:sinobo\s+)?guoan\b/g, 'beijingguoan')
        .replace(/\bshanghai\s+(?:port|sipg)\b/g, 'shanghaiport')
        .replace(/\bshandong\s+(?:taishan|luneng)\b/g, 'shandongtaishan')
        .replace(/\bdijon\s+(fco|football\s+cote-d.or)\b/g, 'dijon')
        .replace(/\borleans\s+(us|loiret)?\b/g, 'orleans')
        .replace(/\bla\s+roche(-sur-yon)?(\s+vf)?\b/g, 'laroche')
        .replace(/\b(us\s+)?(saint[- ]?)?philbert(-de-grand-lieu|\s+de\s+grandlieu|\s+de\s+grand-lieu)?\b/g, 'philbert')
        .replace(/\bis[- ]selongey(\s+football)?\b/g, 'selongey')
        // Strip generic club tokens INCLUDING French/Spanish acronyms and prefixes
        .replace(/\b(club|clube|csd|deportivo|fc|cf|sc|ac|cd|ceif|afc|fk|sk|sv|ssc|as|rc|ud|rb|calcio|sad|sa|sport|gfc|bk|cf|fco|vf|us|cs|ca|ogc|sco|sm|tfc|hac|so|es|sd|ad|ce|asptt|uc)\b/gi, '')
        .replace(/\b(de\s+)?(junin|resistencia|cordoba|la\s+plata|valledupar|guatemala|sur-yon|de-grand-lieu|grandlieu)\b/gi, '')
        .replace(/\b(18\d{2}|19\d{2}|20\d{2})\b/g, '')
        .replace(/\b(04|05|96|98)\b/g, '')
        .replace(/[^a-z0-9]/g, '')
        .trim();
    return s;
}


function areTeamNamesMatching(nameA = '', nameB = '', leagueSlugA = '', leagueSlugB = '') {
    if (!nameA || !nameB) return false;
    const catA = getTeamCategory(nameA, leagueSlugA);
    const catB = getTeamCategory(nameB, leagueSlugB);
    if (catA.isWomen !== catB.isWomen) return false;
    if (catA.isYouth !== catB.isYouth) return false;

    // Block cross-country fuzzy matches (Korean teams must not match English fixtures etc.)
    // Treat equivalent country codes (sau/ksa) and generic/intl slugs (other, unk, w, intl, international) as compatible
    if (leagueSlugA && leagueSlugB) {
        const normCountryPrefix = (slug) => {
            const p = String(slug).toLowerCase().trim().split('.')[0];
            if (p === 'sau') return 'ksa';
            return p;
        };
        const isGenericPrefix = (p) => !p || p === 'intl' || p === 'international' || p === 'other' || p === 'unk' || p === 'w' || p === 'all';
        const cA = normCountryPrefix(leagueSlugA);
        const cB = normCountryPrefix(leagueSlugB);
        if (!isGenericPrefix(cA) && !isGenericPrefix(cB) && cA !== cB) return false;
    }

    const a = applyTeamAlias(normalizeTeamName(nameA));
    const b = applyTeamAlias(normalizeTeamName(nameB));
    if (!a || !b) return false;
    if (a === b) return true;
    if ((a === 'utc' && (b === 'utc' || b.includes('utc') || b.includes('cajamarca'))) || (b === 'utc' && (a === 'utc' || a.includes('utc') || a.includes('cajamarca')))) return true;
    if ((a === 'adt' && (b === 'adt' || b.includes('adt') || b.includes('tarma'))) || (b === 'adt' && (a === 'adt' || a.includes('adt') || a.includes('tarma')))) return true;
    if ((a === 'celtab' && b === 'celtab') || (a.includes('celta') && b.includes('celta') && (a.includes('fortuna') || b.includes('fortuna') || a.includes('b') || b.includes('b')))) return true;

    // Distinct city rivals must not collide (e.g. Bristol City vs Bristol Rovers)
    const rivals = [
        ['bristolcity', 'bristolrovers'],
        ['manchesterunited', 'manchestercity'],
        ['sheffieldunited', 'sheffieldwednesday'],
        ['acmilan', 'intermilan', 'inter'],
        ['realmadrid', 'atleticomadrid']
    ];
    for (const r of rivals) {
        if (r.includes(a) && r.includes(b)) return false;
    }

    const shorter = a.length <= b.length ? a : b;
    const longer = a.length > b.length ? a : b;
    // Substantial containment / prefix (Herediano ⊂ ClubSportHerediano after strip, Alianza ⊂ AlianzaValledupar)
    if (shorter.length >= 5 && (longer === shorter || longer.startsWith(shorter) || longer.includes(shorter))) return true;

    // Token-subset overlap BEFORE space removal (handles sponsor/middle-word insertions like "Daejeon Citizen" vs "Daejeon Hana Citizen FC")
    const extractTokens = (raw) => String(raw || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !/^(club|clube|fc|cf|sc|ac|cd|afc|fk|sk|sv|ssc|as|rc|ud|rb|us|cs|ca|de|la|el|the|and|for|city|united|sporting|athletic|atletico|real|inter|dynamo|spartak|olympique|racing)$/.test(t));
    const tokensA = extractTokens(nameA);
    const tokensB = extractTokens(nameB);
    if (tokensA.length >= 2 && tokensB.length >= 2) {
        const setB = new Set(tokensB);
        const overlap = tokensA.filter(t => setB.has(t)).length;
        if (overlap >= Math.min(tokensA.length, tokensB.length)) return true;
    }
    return false;
}

/**
 * Searches for an existing match across providers by ID, date window, and team names
 */
async function findExistingMatch({ eventId, homeName, awayName, matchDate, scoreboardDate, leagueSlug = '' }) {
    if (mongoose.connection.readyState !== 1) return null;
    if (eventId) {
        const idMatch = await SoccerMatch.findOne({
            $or: [
                { 'source.event_id': String(eventId) },
                { 'source.livescore_id': String(eventId) },
                { 'source.espn_id': String(eventId) }
            ]
        });
        if (idMatch) return idMatch;
    }

    if (!homeName || !awayName) return null;

    const dateQuery = [];
    if (scoreboardDate) {
        dateQuery.push({ scoreboard_date: scoreboardDate });
    }
    if (matchDate instanceof Date && !isNaN(matchDate.getTime())) {
        const minDate = new Date(matchDate.getTime() - 14 * 3600 * 1000);
        const maxDate = new Date(matchDate.getTime() + 14 * 3600 * 1000);
        dateQuery.push({ date: { $gte: minDate, $lte: maxDate } });
    }

    if (dateQuery.length === 0) return null;

    const candidates = await SoccerMatch.find({ $or: dateQuery }).lean();
    for (const cand of candidates) {
        const candHome = cand.home?.name || cand.home?.display_name || '';
        const candAway = cand.away?.name || cand.away?.display_name || '';
        if (areTeamNamesMatching(candHome, homeName, cand.league_slug, leagueSlug) &&
            areTeamNamesMatching(candAway, awayName, cand.league_slug, leagueSlug)) {
            return cand;
        }
    }
    return null;
}

/**
 * Resolves the primary ESPN event ID for a given match document, searching
 * cross-provider matches on the same date window if the current record originated from LiveScore.
 */
const espnScoreboardLookupCache = new Map();
const espnResolvedEventIdCache = new Map();

async function resolveMatchEspnId(match, rawEventId = '') {
    if (!match) return null;
    if (match.source?.espn_id && /^\d+$/.test(String(match.source.espn_id))) {
        // Never blindly trust cached espn_id on NPFL LiveScore records (ESPN's nga.1 calendar is a prior season)
        const isNpflLs = String(match.league_slug || '').toLowerCase() === 'nga.1'
            && (String(match.source?.provider || '').toLowerCase() === 'livescore' || /^ls:/i.test(String(match.source?.uid || '')));
        if (!isNpflLs) {
            return String(match.source.espn_id);
        }
    }
    const provider = String(match.source?.provider || '').toLowerCase();
    const currentEventId = String(match.source?.event_id || rawEventId || '');
    // NEVER treat a LiveScore numeric event ID as an ESPN event ID — their 6-7 digit IDs collide with unrelated ESPN historical matches!
    const isLiveScoreOrigin = provider === 'livescore' || /^ls[_:]/i.test(currentEventId) || /^ls:/i.test(String(match.source?.uid || ''));
    if (!isLiveScoreOrigin && /^\d{6,}$/.test(currentEventId)) {
        return currentEventId;
    }
    if (currentEventId && espnResolvedEventIdCache.has(currentEventId)) {
        const hit = espnResolvedEventIdCache.get(currentEventId);
        if (hit && Date.now() < hit.expiresAt) return hit.espnId;
    }
    // Cross-provider lookup: find canonical ESPN match on same date with matching teams & compatible tier
    if (match.date) {
        const hName = match.home?.name || match.home?.display_name || '';
        const aName = match.away?.name || match.away?.display_name || '';
        if (hName && aName) {
            const mTime = new Date(match.date).getTime();
            const minDate = new Date(mTime - 24 * 3600 * 1000);
            const maxDate = new Date(mTime + 24 * 3600 * 1000);
            const candidates = await SoccerMatch.find({
                _id: { $ne: match._id },
                date: { $gte: minDate, $lte: maxDate },
                'source.provider': { $ne: 'livescore' },
                'source.event_id': { $regex: /^\d{6,}$/ }
            }).lean().catch(() => []);
            for (const cand of candidates) {
                const candH = cand.home?.name || cand.home?.display_name || '';
                const candA = cand.away?.name || cand.away?.display_name || '';
                if (areTeamNamesMatching(candH, hName, cand.league_slug, match.league_slug) &&
                    areTeamNamesMatching(candA, aName, cand.league_slug, match.league_slug)) {
                    const resolvedId = String(cand.source?.event_id);
                    if (currentEventId) espnResolvedEventIdCache.set(currentEventId, { espnId: resolvedId, expiresAt: Date.now() + 30 * 60 * 1000 });
                    SoccerMatch.updateOne({ _id: match._id }, { $set: { 'source.espn_id': resolvedId } }).catch(() => {});
                    return resolvedId;
                }
            }

            // Live ESPN scoreboard fallback when MongoDB doesn't have the ESPN counterpart yet
            const leagueSlug = String(match.league_slug || '').toLowerCase();
            if ((process.env.NODE_ENV !== 'test' || match._allowEspnApiLookup) && leagueSlug !== 'nga.1') {
                try {
                    const d = new Date(mTime);
                    const yyyymmdd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
                    const boardSlug = leagueSlug || 'all';
                    const sbKey = `${boardSlug}:${yyyymmdd}`;
                    let sbEvents = null;
                    const cachedSb = espnScoreboardLookupCache.get(sbKey);
                    if (cachedSb && Date.now() < cachedSb.expiresAt) {
                        sbEvents = cachedSb.events;
                    } else {
                        const sbUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(boardSlug)}/scoreboard?dates=${yyyymmdd}`;
                        const sbData = await fetchJson(sbUrl, { timeoutMs: 2600, raceProxy: true }).catch(() => null);
                        sbEvents = Array.isArray(sbData?.events) ? sbData.events : [];
                        if (espnScoreboardLookupCache.size >= 100) {
                            espnScoreboardLookupCache.delete(espnScoreboardLookupCache.keys().next().value);
                        }
                        espnScoreboardLookupCache.set(sbKey, { events: sbEvents, expiresAt: Date.now() + 3 * 60 * 1000 });
                    }
                    for (const ev of sbEvents) {
                        const comps = ev?.competitions?.[0]?.competitors || [];
                        const eh = comps.find(c => c.homeAway === 'home')?.team?.displayName || comps[0]?.team?.displayName || '';
                        const ea = comps.find(c => c.homeAway === 'away')?.team?.displayName || comps[1]?.team?.displayName || '';
                        if (eh && ea && areTeamNamesMatching(eh, hName, leagueSlug, leagueSlug) && areTeamNamesMatching(ea, aName, leagueSlug, leagueSlug)) {
                            const resolvedId = String(ev.id);
                            if (currentEventId) espnResolvedEventIdCache.set(currentEventId, { espnId: resolvedId, expiresAt: Date.now() + 30 * 60 * 1000 });
                            if (match._id) SoccerMatch.updateOne({ _id: match._id }, { $set: { 'source.espn_id': resolvedId } }).catch(() => {});
                            return resolvedId;
                        }
                    }
                } catch (_) {}
            }
        }
    }
    return null;
}

let isCleanupSyncing = false;

/**
 * Auto-finalizes stuck matches older than 3 hours, re-classifies miscategorized games,
 * purges duplicate match documents, and removes accidental NCAA basketball entries
 */
async function cleanupStuckMatchesAndPurgeNcaa() {
    if (isCleanupSyncing) return;
    isCleanupSyncing = true;
    try {
        // 0. Hydrate dynamic league rosters from latest standings so promotion/relegation
        // classification is up to date before any match reclassification runs
        await refreshDynamicLeagueRostersFromDb();

        // 1. Purge NCAA basketball and non-soccer records completely
        await SoccerMatch.deleteMany({
            $or: [
                { league_slug: 'usa.ncaa' },
                { 'source.uid': /ncaa/i },
                { name: /ncaam|ncaa basketball/i },
                { note: /ncaam|ncaa basketball/i }
            ]
        });
        await SoccerLeague.deleteMany({
            $or: [
                { slug: 'usa.ncaa' },
                { name: /ncaa/i }
            ]
        });

        // 2a. Auto-finalize ALL stuck in-play matches that started more than 180 minutes (3 hours) ago
        const threeHoursAgo = new Date(Date.now() - 180 * 60 * 1000);
        const finalRes = await SoccerMatch.updateMany(
            {
                'status.state': 'in',
                date: { $lt: threeHoursAgo }
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_FINAL',
                    'status.description': 'Full Time',
                    'status.detail': 'FT',
                    'status.short_detail': 'FT',
                    'status.clock': 'FT',
                    'status.completed': true
                }
            }
        );
        if (finalRes.modifiedCount > 0) {
            console.log(`🧹 [AutoFinalize] Finalized ${finalRes.modifiedCount} stale in-progress matches older than 3 hours.`);
        }

        // 2b. Purge ancient orphaned 'pre' placeholder matches older than 48 hours with 0-0 score and no events
        const fortyEightHoursAgo = new Date(Date.now() - 48 * 3600 * 1000);
        const deadPreRes = await SoccerMatch.deleteMany({
            'status.state': 'pre',
            date: { $lt: fortyEightHoursAgo },
            'home.score': 0,
            'away.score': 0,
            $or: [
                { key_events: { $exists: false } },
                { key_events: { $size: 0 } }
            ]
        });
        if (deadPreRes.deletedCount > 0) {
            console.log(`🧹 [DeadPrePurge] Purged ${deadPreRes.deletedCount} ancient orphaned pre placeholder matches older than 48 hours.`);
        }

        // 2c. Auto-mark unstarted past matches between 4h and 48h ago that never started and have 0-0 as Postponed
        const fourHoursAgo = new Date(Date.now() - 4 * 3600 * 1000);
        const postpRes = await SoccerMatch.updateMany(
            {
                'status.state': 'pre',
                date: { $lt: fourHoursAgo, $gte: fortyEightHoursAgo },
                'home.score': 0,
                'away.score': 0,
                $or: [
                    { key_events: { $exists: false } },
                    { key_events: { $size: 0 } }
                ]
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_POSTPONED',
                    'status.description': 'Postponed',
                    'status.detail': 'Postp.',
                    'status.short_detail': 'Postp.',
                    'status.clock': 'Postp.',
                    'status.completed': true
                }
            }
        );
        if (postpRes.modifiedCount > 0) {
            console.log(`🧹 [AutoFinalize] Marked ${postpRes.modifiedCount} unplayed past matches (4h-48h old) as Postponed.`);
        }

        // 3. Clean any corrupted league names starting with "International "
        const intlLeagues = await SoccerLeague.find({ name: /^international\s+/i }).lean();
        for (const l of intlLeagues) {
            const cleanName = l.name.replace(/^international\s+/i, '');
            if (cleanName && cleanName !== l.name) {
                await SoccerLeague.updateOne({ _id: l._id }, { $set: { name: cleanName } });
            }
        }

        // 4. Re-classify matches mistakenly categorized under 'eng.1'
        const misclassifiedEngMatches = await SoccerMatch.find({
            league_slug: 'eng.1',
            $or: [
                { note: /tanzan|mbeya|singida|simba|young africans|yanga|azam|mashujaa|namungo|fountain gate|kagera|pamba|ghana|aduana|berekum|ashanti|asante kotoko|medeama|hearts of oak|bechem|dreams fc|samartex|bibiani|karela|botswana|township rollers|tonota|enesia|israel|maccabi|hapoel|beitar|kuwait|al-qadsia|al-arabi|al-jahra|fahaheel|jamaica|montego bay|portmore|tivoli|arnett|tru-juice|chapelton|racing united|dunbeholden|humble lions|azerbaijan|sumqayit|shafa|belarus|torpedo zhodino|belshina|minsk|maxline|armenia|ararat|gandzasar|libya|al-ahli tripoli|al khmes|egypt|kenya|ghana|uganda|singapore|bahrain|canada|scotland|saudi|kuwait|russia|ukraine|new zealand|women|wsl|nwsl|u21|u-21|u23|northern|southern|isthmian|national league/i },
                { name: /tanzan|mbeya|singida|simba|young africans|yanga|azam|mashujaa|namungo|fountain gate|kagera|pamba|ghana|aduana|berekum|ashanti|asante kotoko|medeama|hearts of oak|bechem|dreams fc|samartex|bibiani|karela|botswana|township rollers|tonota|enesia|israel|maccabi|hapoel|beitar|kuwait|al-qadsia|al-arabi|al-jahra|fahaheel|jamaica|montego bay|portmore|tivoli|arnett|tru-juice|chapelton|racing united|dunbeholden|humble lions|azerbaijan|sumqayit|shafa|belarus|torpedo zhodino|belshina|minsk|maxline|armenia|ararat|gandzasar|libya|al-ahli tripoli|al khmes|women|ladies|femenin|frauen|u21|u-21|u23|u19|u18|u17|pl2/i },
                { 'home.name': /tanzan|mbeya|singida|simba|young africans|yanga|azam|mashujaa|namungo|fountain gate|kagera|pamba|ghana|aduana|berekum|ashanti|asante kotoko|medeama|hearts of oak|bechem|dreams fc|samartex|bibiani|karela|botswana|township rollers|tonota|enesia|israel|maccabi|hapoel|beitar|kuwait|al-qadsia|al-arabi|al-jahra|fahaheel|jamaica|montego bay|portmore|tivoli|arnett|tru-juice|chapelton|racing united|dunbeholden|humble lions|azerbaijan|sumqayit|shafa|belarus|torpedo zhodino|belshina|minsk|maxline|armenia|ararat|gandzasar|libya|al-ahli tripoli|al khmes|women|ladies|femenin|frauen|u21|u-21|u23|u19|u18|u17/i },
                { 'away.name': /tanzan|mbeya|singida|simba|young africans|yanga|azam|mashujaa|namungo|fountain gate|kagera|pamba|ghana|aduana|berekum|ashanti|asante kotoko|medeama|hearts of oak|bechem|dreams fc|samartex|bibiani|karela|botswana|township rollers|tonota|enesia|israel|maccabi|hapoel|beitar|kuwait|al-qadsia|al-arabi|al-jahra|fahaheel|jamaica|montego bay|portmore|tivoli|arnett|tru-juice|chapelton|racing united|dunbeholden|humble lions|azerbaijan|sumqayit|shafa|belarus|torpedo zhodino|belshina|minsk|maxline|armenia|ararat|gandzasar|libya|al-ahli tripoli|al khmes|women|ladies|femenin|frauen|u21|u-21|u23|u19|u18|u17/i }
            ]
        }).lean();

        const reclassOps = [];
        for (const m of misclassifiedEngMatches) {
            const rawHint = `${m.note || ''} ${m.name || ''} ${m.home?.name || ''} ${m.away?.name || ''}`;
            const newSlug = resolveLeagueSlug(rawHint, m.venue?.country || '', m.source?.uid || '');
            if (newSlug && newSlug !== 'eng.1') {
                reclassOps.push({
                    updateOne: {
                        filter: { _id: m._id },
                        update: { $set: { league_slug: newSlug } }
                    }
                });
            }
        }
        if (reclassOps.length > 0) {
            await SoccerMatch.bulkWrite(reclassOps, { ordered: false });
        }

        // 4b. Re-classify matches mistakenly categorized under 'w.other'
        const misclassifiedWOther = await SoccerMatch.find({ league_slug: 'w.other' }).lean();
        for (const m of misclassifiedWOther) {
            const rawHint = `${m.note || ''} ${m.name || ''} ${m.home?.name || ''} ${m.away?.name || ''}`;
            const newSlug = resolveLeagueSlug(rawHint, m.venue?.country || '', m.source?.uid || '') || 'w.international';
            await SoccerMatch.updateOne({ _id: m._id }, { $set: { league_slug: newSlug } });
        }
        await SoccerLeague.deleteOne({ slug: 'w.other' }).catch(() => {});

        // 4c. Re-classify matches mistakenly categorized under 'fifa.youth'
        await SoccerMatch.updateMany(
            { league_slug: 'fifa.youth' },
            { $set: { league_slug: 'uefa.youth' } }
        );
        // 4c-2. Re-classify UEFA Youth League (U19/Youth) matches that leaked into senior 'uefa.champions'
        await SoccerMatch.updateMany(
            {
                league_slug: 'uefa.champions',
                $or: [
                    { name: /\b(u-?19|u-?21|youth)\b/i },
                    { note: /\b(u-?19|u-?21|youth)\b/i },
                    { 'home.name': /\b(u-?19|u-?21|youth)\b/i },
                    { 'away.name': /\b(u-?19|u-?21|youth)\b/i }
                ]
            },
            { $set: { league_slug: 'uefa.youth' } }
        );
        await SoccerLeague.updateOne(
            { slug: 'uefa.youth' },
            {
                $set: {
                    name: 'UEFA Youth League',
                    abbreviation: 'Youth League',
                    country: 'Europe',
                    kind: 'club',
                    active: true,
                    sort_order: 66
                }
            },
            { upsert: true }
        );
        await SoccerLeague.deleteOne({ slug: 'fifa.youth' }).catch(() => {});

        // 4d. Re-classify matches mistakenly categorized under European Big 5
        const europeanBig5Slugs = ['ita.1', 'ita.2', 'esp.1', 'esp.2', 'ger.1', 'ger.2', 'fra.1', 'fra.2', 'eng.1', 'eng.2', 'eng.league_cup'];
        const misclassifiedRegionalMatches = await SoccerMatch.find({
            $or: [
                {
                    league_slug: { $in: europeanBig5Slugs },
                    $or: [
                        { note: /brazil|brasileir|ecuador|ligapro|guatemala|mexic|liga mx|egypt|tanzan|ghana|nigeria|kenya|uganda|benin|burkina|senegal|mali|guinea|togo|gabon|taiwan/i },
                        { name: /brazil|brasileir|ecuador|ligapro|guatemala|mexic|liga mx|egypt|chapecoense|mirassol|mushuc runa|manta|san pedro|municipal|xelaju|marquense|mbeya|singida|simba|young africans|yanga|azam|coritiba|sport recife|novorizontino|guarani|enyimba|rivers utd|plateau|remo stars|kano pillars|rangers int|bendel/i },
                        { 'home.name': /chapecoense|mirassol|mushuc runa|manta|san pedro|municipal|xelaju|marquense|america|cruz azul|guadalajara|chivas|tigres|monterrey|pachuca|toluca|santos laguna|pumas|necaxa|atlas|puebla|mazatlan|juarez|queretaro|tijuana|leon|atletico san luis|mbeya|singida|simba|young africans|yanga|azam|coritiba|sport recife|novorizontino|guarani|enyimba|rivers utd|plateau|remo stars|kano pillars|rangers int|bendel/i },
                        { 'away.name': /chapecoense|mirassol|mushuc runa|manta|san pedro|municipal|xelaju|marquense|america|cruz azul|guadalajara|chivas|tigres|monterrey|pachuca|toluca|santos laguna|pumas|necaxa|atlas|puebla|mazatlan|juarez|queretaro|tijuana|leon|atletico san luis|mbeya|singida|simba|young africans|yanga|azam|coritiba|sport recife|novorizontino|guarani|enyimba|rivers utd|plateau|remo stars|kano pillars|rangers int|bendel/i }
                    ]
                },
                {
                    league_slug: { $in: europeanBig5Slugs },
                    'venue.country': { $exists: true, $nin: ['', 'Italy', 'Spain', 'Germany', 'France', 'England', 'United Kingdom', 'Great Britain', 'Wales', 'Scotland', 'Northern Ireland', 'Europe', 'International'] }
                }
            ]
        }).lean();

        const regionalReclassOps = [];
        for (const m of misclassifiedRegionalMatches) {
            const rawHint = `${m.note || ''} ${m.name || ''} ${m.home?.name || ''} ${m.away?.name || ''}`;
            const countryHint = m.venue?.country || (m.note && /brazil/i.test(m.note) ? 'Brazil' : (m.note && /mexic/i.test(m.note) ? 'Mexico' : (m.note && /ecuador/i.test(m.note) ? 'Ecuador' : '')));
            const newSlug = resolveLeagueSlug(rawHint, countryHint, m.source?.uid || '');
            if (newSlug && newSlug !== m.league_slug) {
                regionalReclassOps.push({
                    updateOne: {
                        filter: { _id: m._id },
                        update: { $set: { league_slug: newSlug } }
                    }
                });
            }
        }
        if (regionalReclassOps.length > 0) {
            await SoccerMatch.bulkWrite(regionalReclassOps, { ordered: false });
        }

        // 4e. Re-classify Moldovan matches mistakenly categorized under Turkish Süper Lig ('tur.1')
        const misclassifiedMoldovanMatches = await SoccerMatch.find({
            league_slug: 'tur.1',
            $or: [
                { note: /moldov|zimbru|sireti|sheriff|petrocub|milsami|dacia buiucani|floresti|cupa moldovei/i },
                { name: /moldov|zimbru|sireti|sheriff|petrocub|milsami|dacia buiucani|floresti|cupa moldovei/i },
                { 'home.name': /zimbru|sireti|sheriff|petrocub|milsami|dacia buiucani|floresti|sfintul/i },
                { 'away.name': /zimbru|sireti|sheriff|petrocub|milsami|dacia buiucani|floresti|sfintul/i },
                { 'venue.country': 'Moldova' }
            ]
        }).lean().catch(() => []);

        if (misclassifiedMoldovanMatches.length > 0) {
            await SoccerMatch.updateMany(
                { _id: { $in: misclassifiedMoldovanMatches.map(m => m._id) } },
                { $set: { league_slug: 'mda.1' } }
            );
        }
        await SoccerLeague.updateOne(
            { slug: 'mda.1' },
            {
                $set: {
                    name: 'Moldovan Super Liga',
                    abbreviation: 'Super Liga',
                    country: 'Moldova',
                    kind: 'club',
                    active: true,
                    sort_order: 149
                }
            },
            { upsert: true }
        ).catch(() => {});

        // 4e-bis. Re-classify Turkish 1. Lig (tur.2) and 2. Lig (tur.3) matches mistakenly stored under Turkish Süper Lig ('tur.1') or 'tur.lower'
        const misclassifiedTurkishMatches = await SoccerMatch.find({
            league_slug: { $in: ['tur.1', 'tur.lower'] }
        }).select('_id league_slug home.name away.name note').lean().catch(() => []);

        const turkishReclassOps = [];
        for (const m of misclassifiedTurkishMatches) {
            const hName = m.home?.name || '';
            const aName = m.away?.name || '';
            let fixedSlug = demoteIfNotTopFlight(m.league_slug, hName, aName, m.note || '');
            fixedSlug = inferCountryFromTeamNames(hName, aName, fixedSlug) || fixedSlug;
            if (fixedSlug && fixedSlug !== m.league_slug) {
                turkishReclassOps.push({
                    updateOne: {
                        filter: { _id: m._id },
                        update: { $set: { league_slug: fixedSlug } }
                    }
                });
            }
        }
        if (turkishReclassOps.length > 0) {
            await SoccerMatch.bulkWrite(turkishReclassOps, { ordered: false }).catch(() => {});
        }
        await SoccerLeague.updateOne(
            { slug: 'tur.2' },
            {
                $set: {
                    name: 'Turkish 1. Lig',
                    abbreviation: '1. Lig',
                    country: 'Turkey',
                    kind: 'club',
                    active: true,
                    sort_order: 151
                }
            },
            { upsert: true }
        ).catch(() => {});
        await SoccerLeague.updateOne(
            { slug: 'tur.3' },
            {
                $set: {
                    name: 'Turkish 2. Lig',
                    abbreviation: '2. Lig',
                    country: 'Turkey',
                    kind: 'club',
                    active: true,
                    sort_order: 152
                }
            },
            { upsert: true }
        ).catch(() => {});

        // 4f. Upsert Liga Portugal 2 and re-classify any Portuguese matches mistakenly categorized under Spanish Segunda
        await SoccerLeague.updateOne(
            { slug: 'por.2' },
            {
                $set: {
                    name: 'Liga Portugal 2',
                    abbreviation: 'Liga 2',
                    country: 'Portugal',
                    kind: 'club',
                    active: true,
                    sort_order: 141
                }
            },
            { upsert: true }
        ).catch(() => {});

        await SoccerMatch.updateMany(
            {
                $or: [
                    { league_slug: 'por.2', note: /segunda divisi[oó]n|spanish/i },
                    {
                        league_slug: 'esp.2',
                        $or: [
                            { note: /felgueiras|leixoes|leixões|penafiel|pacos de ferreira|paços de ferreira|vizela|chaves|portimonense|feirense|oliveirense|torreense|alverca|maritimo|marítimo|porto b|benfica b|uniao de leiria|tondela|mafra/i },
                            { name: /felgueiras|leixoes|leixões|penafiel|vizela|feirense|oliveirense|torreense|alverca|tondela|mafra/i },
                            { 'home.name': /felgueiras|leixoes|leixões|penafiel|vizela|feirense|oliveirense|torreense|alverca|tondela|mafra/i },
                            { 'away.name': /felgueiras|leixoes|leixões|penafiel|vizela|feirense|oliveirense|torreense|alverca|tondela|mafra/i },
                            { 'venue.country': 'Portugal' }
                        ]
                    }
                ]
            },
            {
                $set: {
                    league_slug: 'por.2',
                    note: 'Liga Portugal 2'
                }
            }
        ).catch(() => {});

        // 4g. Upsert Japan Women's WE League ('jpn.w.1') and re-classify Japanese women's matches
        await SoccerLeague.updateOne(
            { slug: 'jpn.w.1' },
            {
                $set: {
                    name: "Japan Women's WE League",
                    abbreviation: 'WE League',
                    country: 'Japan',
                    kind: 'club',
                    active: true,
                    sort_order: 107
                }
            },
            { upsert: true }
        ).catch(() => {});

        await SoccerMatch.updateMany(
            {
                $or: [
                    {
                        league_slug: { $in: ['mex.w.1', 'w.other', 'w.international', 'jpn.1', 'jpn.cup', 'jap.we.league', 'women.s.we.league'] },
                        $or: [
                            { note: /we league|we-league|inac kobe|cerezo osaka sakai|elfen saitama/i },
                            { name: /inac kobe|cerezo osaka sakai|elfen saitama|urawa reds ladies|tokyo verdy beleza/i },
                            { 'home.name': /inac kobe|cerezo osaka sakai|elfen saitama|urawa reds ladies|tokyo verdy beleza|nagano parceiro w|nojima stella/i },
                            { 'away.name': /inac kobe|cerezo osaka sakai|elfen saitama|urawa reds ladies|tokyo verdy beleza|nagano parceiro w|nojima stella/i }
                        ]
                    }
                ]
            },
            {
                $set: {
                    league_slug: 'jpn.w.1',
                    note: "Japan Women's WE League",
                    'venue.country': 'Japan'
                }
            }
        ).catch(() => {});

        // 4h. Re-classify Bolivian matches mistakenly categorized under '2nd.1' or others
        await SoccerMatch.updateMany(
            {
                $or: [
                    { league_slug: { $in: ['2nd.1', '1st.1', 'bol.1', 'bolivian.liga.profesional'] }, note: /copa bolivia/i },
                    {
                        league_slug: { $in: ['2nd.1', '1st.1'] },
                        $or: [
                            { note: /bolivia|always ready|independiente petrolero/i },
                            { 'home.name': /always ready|independiente petrolero|the strongest|bolivar|blooming|oriente petrolero/i },
                            { 'away.name': /always ready|independiente petrolero|the strongest|bolivar|blooming|oriente petrolero/i },
                            { 'venue.country': 'Bolivia' }
                        ]
                    }
                ]
            },
            {
                $set: {
                    league_slug: 'bol.copa',
                    note: 'Copa Bolivia',
                    'venue.country': 'Bolivia'
                }
            }
        ).catch(() => {});

        // 4i. Re-classify Mexican Liga de Expansión matches mistakenly categorized under '2nd.1' or '1st.1'
        await SoccerMatch.updateMany(
            {
                league_slug: { $in: ['2nd.1', '1st.1'] },
                $or: [
                    { note: /expansi[oó]n|mexic/i },
                    { 'home.name': /leones negros|atletico morelia|morelia|atletico la paz|dorados|mineros de zacatecas|alebrijes|piratas/i },
                    { 'away.name': /leones negros|atletico morelia|morelia|atletico la paz|dorados|mineros de zacatecas|alebrijes|piratas/i },
                    { 'venue.country': 'Mexico' }
                ]
            },
            {
                $set: {
                    league_slug: 'mex.2',
                    note: 'Liga de Expansión MX',
                    'venue.country': 'Mexico'
                }
            }
        ).catch(() => {});

        // Purge dummy leagues '2nd.1' and '1st.1'
        await SoccerLeague.deleteMany({ slug: { $in: ['2nd.1', '1st.1', 'jap.we.league', 'women.s.we.league'] } }).catch(() => {});

        // 5. Purge duplicate match documents across the past 5 days and upcoming 2 days
        const targetDates = [];
        const nowMs = Date.now();
        for (let i = -5; i <= 2; i++) {
            targetDates.push(formatDateToScoreboard(new Date(nowMs + i * 86400000)));
        }
        const recentMatches = await SoccerMatch.find({
            $or: [
                { scoreboard_date: { $in: targetDates } },
                { date: { $gte: new Date(nowMs - 5 * 24 * 3600 * 1000), $lte: new Date(nowMs + 2 * 24 * 3600 * 1000) } }
            ]
        })
            .select('_id source league_slug name short_name scoreboard_date date status home.name home.score home.logo away.name away.score away.logo')
            .lean()
            .catch(() => []);
        recentMatches.sort((a, b) => new Date(a.date) - new Date(b.date));
        const signatureMap = new Map();
        const idsToDelete = [];
        const bulkMergeOps = [];

        const calcMatchQuality = (x) => {
            const isCompleted = x.status?.completed || x.status?.state === 'post' || /FT|Final|AET|AP/i.test(String(x.status?.detail || x.status?.clock || ''));
            const isLive = x.status?.isLive || x.status?.state === 'in';
            return (isCompleted ? 30 : 0) +
                   (isLive ? 25 : 0) +
                   (x.home?.logo?.includes('espncdn') ? 4 : 0) +
                   (x.away?.logo?.includes('espncdn') ? 4 : 0) +
                   (x.source?.livescore_id ? 3 : 0) +
                   (x.source?.espn_id ? 3 : 0);
        };

        for (const m of recentMatches) {
            const homeNorm = normalizeTeamName(m.home?.name || m.home?.display_name || '');
            const awayNorm = normalizeTeamName(m.away?.name || m.away?.display_name || '');
            if (!homeNorm || !awayNorm) continue;
            const categoryKey = getMatchTier(m.home?.name || m.home?.display_name || '', m.away?.name || m.away?.display_name || '', m.league_slug || '');
            const teamsKey = [homeNorm, awayNorm].sort().join('_vs_');
            const rawD = m.scoreboard_date || (m.date ? m.date.toISOString().slice(0, 10) : '');
            const dateKey = String(rawD).replace(/[^0-9]/g, '').slice(0, 8);
            const rawSlug = String(m.league_slug || '').trim().toLowerCase();
            const isWeakSlug = !rawSlug || rawSlug === 'other' || rawSlug === 'w.other' || rawSlug === 'international' || rawSlug === 'all' || rawSlug.endsWith('.lower');
            // Include canonical league slug so distinct competitions (e.g. esp.1 Barcelona vs esp.3 / ecu.1 / uefa.champions) are never deleted as duplicates
            const sig = `${teamsKey}_${dateKey}_${categoryKey}_${isWeakSlug ? 'weak' : rawSlug}`;

            if (signatureMap.has(sig)) {
                const primary = signatureMap.get(sig);
                const currentScore = calcMatchQuality(m);
                const primaryScore = calcMatchQuality(primary);

                const toDelete = (currentScore > primaryScore) ? primary : m;
                const winnerDoc = (currentScore > primaryScore) ? m : primary;

                const mergeUpdates = {};
                if (toDelete.source?.livescore_id && !winnerDoc.source?.livescore_id) {
                    mergeUpdates['source.livescore_id'] = toDelete.source.livescore_id;
                }
                if (toDelete.source?.espn_id && !winnerDoc.source?.espn_id) {
                    mergeUpdates['source.espn_id'] = toDelete.source.espn_id;
                }
                if (toDelete.home?.logo?.includes('espncdn') && !winnerDoc.home?.logo?.includes('espncdn')) {
                    mergeUpdates['home.logo'] = toDelete.home.logo;
                }
                if (toDelete.away?.logo?.includes('espncdn') && !winnerDoc.away?.logo?.includes('espncdn')) {
                    mergeUpdates['away.logo'] = toDelete.away.logo;
                }
                if (toDelete.status?.state === 'in' && winnerDoc.status?.state !== 'post') {
                    mergeUpdates['status.state'] = toDelete.status.state;
                    mergeUpdates['status.clock'] = toDelete.status.clock;
                    mergeUpdates['status.detail'] = toDelete.status.detail;
                    mergeUpdates['status.period'] = toDelete.status.period;
                    mergeUpdates['home.score'] = toDelete.home?.score ?? winnerDoc.home?.score;
                    mergeUpdates['away.score'] = toDelete.away?.score ?? winnerDoc.away?.score;
                } else if (toDelete.status?.state === 'post' && winnerDoc.status?.state === 'pre') {
                    mergeUpdates['status.state'] = 'post';
                    mergeUpdates['status.completed'] = true;
                    mergeUpdates['status.clock'] = 'FT';
                    mergeUpdates['status.detail'] = toDelete.status.detail || 'FT';
                    mergeUpdates['status.period'] = 2;
                    mergeUpdates['home.score'] = toDelete.home?.score ?? winnerDoc.home?.score;
                    mergeUpdates['away.score'] = toDelete.away?.score ?? winnerDoc.away?.score;
                }
                if (Object.keys(mergeUpdates).length > 0) {
                    bulkMergeOps.push({
                        updateOne: {
                            filter: { _id: winnerDoc._id },
                            update: { $set: mergeUpdates }
                        }
                    });
                }

                if (currentScore > primaryScore) {
                    idsToDelete.push(primary._id);
                    signatureMap.set(sig, m);
                } else {
                    idsToDelete.push(m._id);
                }
            } else {
                signatureMap.set(sig, m);
            }
        }

        if (bulkMergeOps.length > 0) {
            await SoccerMatch.bulkWrite(bulkMergeOps, { ordered: false });
        }

        if (idsToDelete.length > 0) {
            await SoccerMatch.deleteMany({ _id: { $in: idsToDelete } });
            console.log(`🧹 [Deduplication] Purged ${idsToDelete.length} duplicate match documents from database.`);
        }
    } catch (err) {
        console.warn('Notice running startup match cleanup:', err.message);
    }
}

let isLiveScoreInPlaySyncing = false;

async function syncLiveScoreInPlay() {
    if (isLiveScoreInPlaySyncing) return 0;
    isLiveScoreInPlaySyncing = true;
    const now = new Date();
    let updatedCount = 0;
    try {
        const todayStr = formatDateToScoreboard(now);
        const tomorrow = new Date(now.getTime() + 86400000);
        const tomorrowStr = formatDateToScoreboard(tomorrow);
        const yesterday = new Date(now.getTime() - 86400000);
        const yesterdayStr = formatDateToScoreboard(yesterday);

        const stages = await getCachedOrFetchLiveScoreStages();
        if (stages.length === 0) return 0;

        // Preload today, tomorrow, and yesterday's existing matches from database once to eliminate N+1 DB lookups
        const existingList = await SoccerMatch.find({ scoreboard_date: { $in: [todayStr, tomorrowStr, yesterdayStr] } })
            .select('_id source league_slug name short_name date status home away venue')
            .lean()
            .catch(() => []);

        const byEventId = new Map();
        const bySig = new Map();
        for (const m of existingList) {
            if (m.source?.event_id) byEventId.set(String(m.source.event_id), m);
            if (m.source?.livescore_id) byEventId.set(String(m.source.livescore_id), m);
            if (m.source?.espn_id) byEventId.set(String(m.source.espn_id), m);
            const h = normalizeTeamName(m.home?.name || m.home?.display_name || '');
            const a = normalizeTeamName(m.away?.name || m.away?.display_name || '');
            if (h && a) {
                const tier = getMatchTier(m.home?.name || m.home?.display_name, m.away?.name || m.away?.display_name, m.league_slug);
                const dKey = m.scoreboard_date || (m.date ? formatDateToScoreboard(new Date(m.date)) : '');
                bySig.set(`${h}_vs_${a}_${m.league_slug}_${tier}_${dKey}`, m);
                bySig.set(`${h}_vs_${a}_${m.league_slug}_${tier}`, m);
                bySig.set(`${h}_vs_${a}_${tier}_${dKey}`, m);
            }
        }

        const matchBulkOps = [];
        const boardPatchUpdates = [];
        const seenMatchesInBatch = new Set();

        for (const stage of stages) {
            const country = stage.Cnm || stage.Sdn || 'International';
            const leagueName = stage.Snm || 'Football Competition';
            const cLower = country.toLowerCase();

            let targetSlug = resolveLeagueSlug(leagueName, country, stage.Scd || '');
            if (!targetSlug) {
                if (cLower.includes('tanzania')) targetSlug = 'tza.1';
                else if (cLower.includes('botswana')) targetSlug = 'bwa.1';
                else if (cLower.includes('jamaica')) targetSlug = 'jam.1';
                else if (cLower.includes('israel')) targetSlug = 'isr.1';
                else if (cLower.includes('belarus')) targetSlug = 'blr.1';
                else if (cLower.includes('azerbaijan')) targetSlug = 'aze.1';
                else if (cLower.includes('armenia')) targetSlug = 'arm.1';
                else if (cLower.includes('libya')) targetSlug = 'lby.1';
                else if (cLower.includes('zambia')) targetSlug = 'zmb.1';
                else if (cLower.includes('zimbabwe')) targetSlug = 'zwe.1';
                else if (cLower.includes('rwanda')) targetSlug = 'rwa.1';
                else if (cLower.includes('congo')) targetSlug = 'cod.1';
                else if (cLower.includes('cameroon')) targetSlug = 'cmr.1';
                else if (cLower.includes('ivory') || cLower.includes('côte')) targetSlug = 'civ.1';
                else if (cLower.includes('algeria')) targetSlug = 'dza.1';
                else if (cLower.includes('tunisia')) targetSlug = 'tun.1';
                else if (cLower.includes('sudan')) targetSlug = 'sdn.1';
                else if (cLower.includes('angola')) targetSlug = 'ago.1';
                else if (cLower.includes('malawi')) targetSlug = 'mwi.1';
                else if (cLower.includes('bosnia')) targetSlug = 'bih.1';
                else if (cLower.includes('wales')) targetSlug = 'wal.1';
                else if (cLower.includes('northern ireland')) targetSlug = /championship/i.test(leagueName) ? 'nir.2' : 'nir.1';
                else if (cLower.includes('ireland')) targetSlug = 'irl.1';
                else if (cLower.includes('indonesia')) targetSlug = 'idn.1';
                else if (cLower.includes('cambodia')) targetSlug = 'khm.1';
                else if (cLower.includes('bangladesh')) targetSlug = 'bgd.1';
                else if (cLower.includes('taiwan') || cLower.includes('chinese taipei')) targetSlug = 'twn.1';
                else if (cLower.includes('vietnam')) targetSlug = 'vie.1';
                else if (cLower.includes('thailand')) targetSlug = 'tha.1';
                else if (cLower.includes('malaysia')) targetSlug = 'mys.1';
                else if (cLower.includes('singapore')) targetSlug = 'sgp.1';
                else if (cLower.includes('kenya')) targetSlug = 'ken.1';
                else if (cLower.includes('ghana')) targetSlug = 'gha.1';
                else if (cLower.includes('sierra leone')) targetSlug = 'sle.1';
                else if (cLower.includes('uganda')) targetSlug = 'uga.1';
                else if (cLower.includes('india')) targetSlug = 'ind.1';
                else if (cLower.includes('iran')) targetSlug = 'irn.1';
                else if (cLower.includes('emirates') || cLower.includes('uae')) targetSlug = 'uae.1';
                else if (cLower.includes('uzbekistan')) targetSlug = 'uzb.1';
                else if (cLower.includes('romania')) targetSlug = /liga 2|2/i.test(leagueName) ? 'rou.2' : 'rou.1';
                else if (cLower.includes('poland')) targetSlug = 'pol.1';
                else if (cLower.includes('czech')) targetSlug = 'cze.1';
                else if (cLower.includes('bulgaria')) targetSlug = 'bul.1';
                else if (cLower.includes('croatia')) targetSlug = 'cro.1';
                else if (cLower.includes('panama')) targetSlug = 'pan.1';
                else if (cLower.includes('nicaragua')) targetSlug = 'nic.1';
                else if (cLower.includes('trinidad')) targetSlug = 'tto.1';
                else if (cLower.includes('mozambique')) targetSlug = 'moz.1';
                else if (cLower.includes('namibia')) targetSlug = 'nam.1';
                else if (cLower.includes('myanmar')) targetSlug = 'mmr.1';
                else if (cLower.includes('montenegro')) targetSlug = 'mne.1';
                else if (cLower.includes('qatar')) targetSlug = 'qat.1';
                else if (cLower.includes('iraq')) targetSlug = 'irq.1';
                else if (cLower.includes('jordan')) targetSlug = 'jor.1';
                else if (cLower.includes('bahrain')) targetSlug = 'bhr.1';
                else if (cLower.includes('egypt')) targetSlug = 'egy.1';
                else if (cLower.includes('saudi')) targetSlug = 'ksa.1';
                else if (cLower.includes('colombia')) targetSlug = 'col.1';
                else if (cLower.includes('morocco')) targetSlug = 'mar.1';
                else if (cLower.includes('nigeria')) targetSlug = 'nga.1';
                else if (cLower.includes('south africa')) targetSlug = 'rsa.1';
                else if (cLower.includes('brazil')) targetSlug = 'bra.1';
                else if (cLower.includes('argentina')) targetSlug = 'arg.1';
                else if (cLower.includes('korea') || cLower.includes('republic of korea')) {
                    targetSlug = /2|challenge/i.test(leagueName) ? 'kor.2' : 'kor.1';
                }
                else if (cLower.includes('china')) {
                    if (/cup|fa cup/i.test(leagueName)) targetSlug = 'chn.cup';
                    else targetSlug = /2|jia|league one/i.test(leagueName) ? 'chn.2' : 'chn.1';
                }
                else if (cLower.includes('latvia')) targetSlug = 'lva.1';
                else if (cLower.includes('england')) {
                    const ln = leagueName.toLowerCase();
                    if (ln.includes('league two')) targetSlug = 'eng.4';
                    else if (ln.includes('league one')) targetSlug = 'eng.3';
                    else if (ln.includes('championship')) targetSlug = 'eng.2';
                    else if (ln.includes('national league')) targetSlug = 'eng.5';
                    else if (ln.includes('fa cup')) targetSlug = 'eng.fa';
                    else if (ln.includes('efl cup') || ln.includes('league cup') || ln.includes('carabao')) targetSlug = 'eng.league_cup';
                    else targetSlug = 'eng.1';
                }
                else if (cLower.includes('spain') || cLower.includes('españa')) {
                    const ln = leagueName.toLowerCase();
                    if (/\bliga\s*f\b/i.test(ln) || ln.includes('femenina')) targetSlug = 'esp.w.1';
                    else if (ln.includes('copa del rey')) targetSlug = 'esp.copa_del_rey';
                    else if (ln.includes('tercera') || ln.includes('3ª rfef') || ln.includes('3. federacion')) targetSlug = 'esp.5';
                    else if (ln.includes('segunda federacion') || ln.includes('segunda federación') || ln.includes('2ª rfef') || ln.includes('2. federacion') || ln.includes('segunda rfef') || ln.includes('segunda b')) targetSlug = 'esp.4';
                    else if (ln.includes('primera rfef') || ln.includes('primera rfe') || ln.includes('1ª rfef') || ln.includes('1. federacion') || ln.includes('primera federacion')) targetSlug = 'esp.3';
                    else if (ln.includes('segunda') || ln.includes('laliga2') || ln.includes('hypermotion')) targetSlug = 'esp.2';
                    else if (ln.includes('laliga') || ln.includes('la liga') || ln.includes('primera division')) targetSlug = 'esp.1';
                    else targetSlug = 'esp.lower';
                }
                else if (cLower.includes('italy') || cLower.includes('italia')) {
                    const ln = leagueName.toLowerCase();
                    if (ln.includes('femminile')) targetSlug = 'ita.w.1';
                    else if (ln.includes('coppa italia')) targetSlug = 'ita.coppa_italia';
                    else if (ln.includes('serie d')) targetSlug = 'ita.4';
                    else if (ln.includes('serie c') || ln.includes('lega pro')) targetSlug = 'ita.3';
                    else if (ln.includes('serie b')) targetSlug = 'ita.2';
                    else if (ln.includes('serie a')) targetSlug = 'ita.1';
                    else targetSlug = 'ita.lower';
                }
                else if (cLower.includes('austria') || cLower.includes('österreich')) {
                    const ln = leagueName.toLowerCase();
                    if (ln.includes('2. liga') || ln.includes('2 liga')) targetSlug = 'aut.2';
                    else if (ln.includes('cup') || ln.includes('ofb') || ln.includes('öfb')) targetSlug = 'aut.cup';
                    else targetSlug = 'aut.1';
                }
                else if (cLower.includes('germany') || cLower.includes('deutschland')) {
                    const ln = leagueName.toLowerCase();
                    if (ln.includes('frauen')) targetSlug = 'ger.w.1';
                    else if (ln.includes('dfb-pokal') || ln.includes('dfb pokal')) targetSlug = 'ger.dfb_pokal';
                    else if (ln.includes('oberliga')) targetSlug = 'ger.5';
                    else if (ln.includes('regionalliga')) targetSlug = 'ger.4';
                    else if (ln.includes('3. liga') || ln.includes('3 liga')) targetSlug = 'ger.3';
                    else if (ln.includes('2. bundesliga') || ln.includes('2 bundesliga')) targetSlug = 'ger.2';
                    else if (ln.includes('bundesliga')) targetSlug = 'ger.1';
                    else targetSlug = 'ger.lower';
                }
                else if (cLower.includes('france')) {
                    const ln = leagueName.toLowerCase();
                    if (ln.includes('arkema') || ln.includes('fem') || ln.includes('première ligue') || ln.includes('premiere ligue')) targetSlug = 'fra.w.1';
                    else if (ln.includes('coupe de france')) targetSlug = 'fra.coupe_de_france';
                    else if (ln.includes('national 3')) targetSlug = 'fra.5';
                    else if (ln.includes('national 2')) targetSlug = 'fra.4';
                    else if (ln.includes('national 1') || (ln.includes('national') && !ln.includes('international'))) targetSlug = 'fra.3';
                    else if (ln.includes('ligue 2')) targetSlug = 'fra.2';
                    else if (ln.includes('ligue 1')) targetSlug = 'fra.1';
                    else targetSlug = 'fra.lower';
                }
                else if (cLower.includes('peru')) targetSlug = 'per.1';
                else if (cLower.includes('bolivia')) targetSlug = 'bol.1';
                else if (cLower.includes('ecuador')) targetSlug = 'ecu.1';
                else if (cLower.includes('paraguay')) targetSlug = 'par.1';
                else if (cLower.includes('venezuela')) targetSlug = 'ven.1';
                else if (cLower.includes('uruguay')) targetSlug = 'uru.1';
                else if (cLower.includes('costa rica')) targetSlug = 'crc.1';
                else if (cLower.includes('honduras')) targetSlug = 'hon.1';
                else if (cLower.includes('guatemala')) targetSlug = 'gua.1';
                else if (cLower.includes('iceland')) targetSlug = 'isl.1';
                else {
                    const cSlug = (stage.Ccd || country).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 3);
                    const sSlug = (stage.Scd || leagueName).toLowerCase().replace(/[^a-z0-9]+/g, '.').slice(0, 16);
                    targetSlug = `${cSlug}.${sSlug}`.replace(/^\.+|\.+$/g, '');
                }
            }

            // Hard guard: slug country prefix must match stage country
            targetSlug = enforceCountryOnSlug(targetSlug, country, leagueName);

            // Never allow non-England stages to keep eng.* (common LiveScore mislabel)
            if (targetSlug && targetSlug.startsWith('eng.') && !cLower.includes('england') && !cLower.includes('united kingdom')) {
                targetSlug = enforceCountryOnSlug(null, country, leagueName) || targetSlug;
            }
            if (targetSlug && targetSlug.startsWith('esp.') && !cLower.includes('spain') && !cLower.includes('espa')) {
                targetSlug = enforceCountryOnSlug(null, country, leagueName) || targetSlug;
            }
            if (targetSlug && targetSlug.startsWith('ita.') && !cLower.includes('italy') && !cLower.includes('italia')) {
                targetSlug = enforceCountryOnSlug(null, country, leagueName) || targetSlug;
            }

            let displayName = leagueName;
            if (cLower !== 'international' && cLower !== 'world') {
                if (!leagueName.toLowerCase().startsWith(cLower) && !cLower.startsWith(leagueName.toLowerCase())) {
                    displayName = `${country} ${leagueName}`;
                }
            } else {
                displayName = leagueName.replace(/^international\s+/i, '');
            }
            displayName = cleanCompetitionName(displayName, targetSlug, country);

            const leagueDef = TARGET_LEAGUES.find(l => l.slug === targetSlug) || {
                slug: targetSlug,
                name: displayName,
                abbreviation: cleanCompetitionName(leagueName, targetSlug, country).slice(0, 16),
                country: (cLower === 'international' || cLower === 'world') ? 'International' : country,
                kind: 'club'
            };

            for (const ev of (stage.Events || [])) {
                const eid = String(ev.Eid);
                if (seenMatchesInBatch.has(eid)) continue;
                seenMatchesInBatch.add(eid);

                const h = ev.T1?.[0] || {};
                const a = ev.T2?.[0] || {};
                const homeName = h.Nm || 'Home Club';
                const awayName = a.Nm || 'Away Club';

                let matchDate = now;
                if (ev.Esd && String(ev.Esd).length >= 12) {
                    const s = String(ev.Esd);
                    const yr = parseInt(s.slice(0, 4), 10);
                    const mo = parseInt(s.slice(4, 6), 10) - 1;
                    const da = parseInt(s.slice(6, 8), 10);
                    const hr = parseInt(s.slice(8, 10), 10);
                    const mi = parseInt(s.slice(10, 12), 10);
                    matchDate = new Date(Date.UTC(yr, mo, da, hr, mi));
                }

                let matchSlug = targetSlug;
                matchSlug = demoteIfNotTopFlight(matchSlug, homeName, awayName, leagueName) || matchSlug;
                matchSlug = inferCountryFromTeamNames(homeName, awayName, matchSlug) || matchSlug;

                // Keep senior top-flight & continental boards clean — no B/II/U19/U21 sides mixed in
                const seniorSlug = String(matchSlug || '').toLowerCase();
                if (isSeniorTopLeagueSlug(seniorSlug) && (isReserveOrBTeamName(homeName) || isReserveOrBTeamName(awayName))) {
                    matchSlug = demoteToJuniorOrLowerTier(matchSlug, homeName, awayName, leagueName);
                }
                const homeScore = parseInt(ev.Tr1 || 0, 10);
                const awayScore = parseInt(ev.Tr2 || 0, 10);
                const rawClock = String(ev.Eps || '').trim() || (ev.Epr === 2 ? 'FT' : (ev.Epr === 0 ? 'NS' : String(ev.Epr || 'NS'))).trim();

                const isZeroOrSched = rawClock === '0' || rawClock === "0'" || rawClock === '00' || rawClock === '00:00';
                const isFutureMatch = matchDate && (matchDate.getTime() - now.getTime() > 5 * 60 * 1000);
                const isPastUnstarted = matchDate && (now.getTime() - matchDate.getTime() > 3 * 3600 * 1000);
                const isNotStarted = rawClock === 'NS' || rawClock === 'Upcoming' || rawClock === '' || rawClock === 'Sched' || rawClock.includes(':') || isZeroOrSched || isFutureMatch;
                let isPostponed = rawClock.includes('Postp') || rawClock.includes('Canc') || rawClock.includes('Aband') || (isNotStarted && isPastUnstarted);
                const isFinished = rawClock === 'FT' || rawClock === 'AET' || rawClock === 'AP' || (ev.Epr === 2 && !isPostponed);
                const isInPlay = !isNotStarted && !isFinished && !isPostponed;
                const state = isInPlay ? 'in' : (isFinished || isPostponed) ? 'post' : 'pre';
                const displayClock = isFinished ? 'FT' : isPostponed ? 'Postp.' : (isInPlay ? (rawClock === 'HT' ? 'HT' : (rawClock.includes("'") ? rawClock : `${rawClock}'`)) : 'NS');

                const scoreboardDate = formatDateToScoreboard(matchDate);
                const homeCrest = formatLiveScoreLogo(h.Img || h.ImgUrl || h.logo || '');
                const awayCrest = formatLiveScoreLogo(a.Img || a.ImgUrl || a.logo || '');

                // Zero-latency in-memory lookup (forward orientation + same date/league to prevent cross-competition or reverse-fixture collisions)
                const hNorm = normalizeTeamName(homeName);
                const aNorm = normalizeTeamName(awayName);
                const tier = getMatchTier(homeName, awayName, matchSlug);
                const isWeakIncoming = !matchSlug || matchSlug === 'other' || matchSlug === 'w.other' || matchSlug === 'international' || matchSlug.endsWith('.lower');
                const exactSigMatch = bySig.get(`${hNorm}_vs_${aNorm}_${matchSlug}_${tier}_${scoreboardDate}`) || bySig.get(`${hNorm}_vs_${aNorm}_${matchSlug}_${tier}`);
                const dateSigCandidate = bySig.get(`${hNorm}_vs_${aNorm}_${tier}_${scoreboardDate}`);
                const isWeakCandidate = !dateSigCandidate?.league_slug || dateSigCandidate.league_slug === 'other' || dateSigCandidate.league_slug === 'w.other' || dateSigCandidate.league_slug === 'international' || dateSigCandidate.league_slug.endsWith('.lower');
                const safeDateMatch = (dateSigCandidate && (isWeakIncoming || isWeakCandidate || dateSigCandidate.league_slug === matchSlug)) ? dateSigCandidate : null;
                const existingMatch = byEventId.get(eid) || exactSigMatch || safeDateMatch;

                // Never overwrite a legitimately completed match with an in-play or scheduled match,
                // EXCEPT heal postponed/rescheduled matches or revive prematurely finalized matches inside < 102m window
                if (existingMatch?.status?.completed && (state === 'in' || state === 'pre')) {
                    const exKickoff = existingMatch.date ? new Date(existingMatch.date).getTime() : NaN;
                    const exElapsed = Number.isFinite(exKickoff) ? (now.getTime() - exKickoff) : Infinity;
                    const exIsPostp = /^(Postp|Canc|Abd)/i.test(String(existingMatch.status?.detail || existingMatch.status?.clock || ''));
                    const exGoals = (Number(existingMatch.home?.score) || 0) + (Number(existingMatch.away?.score) || 0);
                    const inGoals = (isNaN(homeScore) ? 0 : homeScore) + (isNaN(awayScore) ? 0 : awayScore);
                    const isFutureReschedule = state === 'pre' && matchDate && (matchDate.getTime() - now.getTime() > 5 * 60 * 1000);
                    const canReviveDb = isFutureReschedule || (state === 'in' && !exIsPostp && (
                        (exElapsed >= 0 && exElapsed < 102 * 60 * 1000) ||
                        (exElapsed >= 0 && exElapsed < 155 * 60 * 1000 && inGoals > exGoals)
                    ));
                    if (!canReviveDb) continue;
                }

                // Prevent regressing an already-completed match's score downward from a lagging stage feed,
                // while ALWAYS clearing bogus scores on postponed/cancelled or unstarted future matches
                let resolvedHomeScore = (isPostponed || state === 'pre') ? null : (isNaN(homeScore) ? (existingMatch?.home?.score ?? 0) : homeScore);
                let resolvedAwayScore = (isPostponed || state === 'pre') ? null : (isNaN(awayScore) ? (existingMatch?.away?.score ?? 0) : awayScore);
                if (existingMatch?.status?.completed && isFinished && !isPostponed) {
                    const exH = Number(existingMatch.home?.score);
                    const exA = Number(existingMatch.away?.score);
                    if (Number.isFinite(exH) && Number.isFinite(exA) && (resolvedHomeScore + resolvedAwayScore) < (exH + exA)) {
                        resolvedHomeScore = exH;
                        resolvedAwayScore = exA;
                    }
                }

                const finalHomeLogo = existingMatch?.home?.logo || homeCrest || '';
                const finalAwayLogo = existingMatch?.away?.logo || awayCrest || '';

                if (state === 'in' || isFinished) {
                    boardPatchUpdates.push({
                        id: existingMatch?.source?.event_id || eid,
                        uid: existingMatch?.source?.uid || `ls:${eid}`,
                        league_slug: existingMatch?.league_slug || matchSlug,
                        source: {
                            event_id: existingMatch?.source?.event_id || eid,
                            livescore_id: eid,
                            ...(existingMatch?.source?.espn_id ? { espn_id: existingMatch.source.espn_id } : {})
                        },
                        status: {
                            state,
                            name: state === 'in' ? 'STATUS_IN_PROGRESS' : 'STATUS_FINAL',
                            description: state === 'in' ? 'In Progress' : 'Full Time',
                            detail: displayClock,
                            short_detail: displayClock,
                            clock: displayClock,
                            completed: isFinished,
                            isLive: state === 'in'
                        },
                        home: { name: homeName, displayName: homeName, score: resolvedHomeScore },
                        away: { name: awayName, displayName: awayName, score: resolvedAwayScore },
                        _authoritative: isFinished
                    });
                }

                if (existingMatch) {
                    matchBulkOps.push({
                        updateOne: {
                            filter: { _id: existingMatch._id },
                            update: {
                                $set: {
                                    'source.livescore_id': eid,
                                    'status.state': state,
                                    'status.name': state === 'in' ? 'STATUS_IN_PROGRESS' : state === 'post' ? (isPostponed ? 'STATUS_POSTPONED' : 'STATUS_FINAL') : 'STATUS_SCHEDULED',
                                    'status.description': state === 'in' ? 'In Progress' : state === 'post' ? (isPostponed ? 'Postponed' : 'Full Time') : 'Scheduled',
                                    'status.detail': displayClock,
                                    'status.short_detail': displayClock,
                                    'status.clock': displayClock,
                                    'status.clock_seconds': parseInt(displayClock, 10) ? parseInt(displayClock, 10) * 60 : (displayClock === 'HT' ? 2700 : 0),
                                    'status.period': ev.Epr || (displayClock === 'HT' ? 1 : 2),
                                    'status.completed': isFinished || isPostponed,
                                    'status.suspended': isPostponed,
                                    'home.score': resolvedHomeScore,
                                    'away.score': resolvedAwayScore,
                                    'home.winner': isFinished && resolvedHomeScore > resolvedAwayScore,
                                    'away.winner': isFinished && resolvedAwayScore > resolvedHomeScore,
                                    'home.logo': finalHomeLogo,
                                    'away.logo': finalAwayLogo,
                                    last_synced_at: now
                                }
                            }
                        }
                    });
                } else {
                    const matchDoc = {
                        source: {
                            provider: 'livescore',
                            event_id: eid,
                            livescore_id: eid,
                            competition_id: String(stage.CompId || stage.Sid || matchSlug),
                            uid: `ls:${eid}`,
                            modified_at: now
                        },
                        league_slug: matchSlug,
                        scoreboard_date: scoreboardDate,
                        date: matchDate,
                        name: `${homeName} vs ${awayName}`,
                        short_name: `${h.Abr || homeName.slice(0, 3)} vs ${a.Abr || awayName.slice(0, 3)}`,
                        season: {
                            year: matchDate.getUTCFullYear(),
                            type_id: '1',
                            slug: 'regular-season',
                            name: `${leagueDef.name} ${matchDate.getUTCFullYear()}`
                        },
                        status: {
                            state,
                            name: state === 'in' ? 'STATUS_IN_PROGRESS' : state === 'post' ? (isPostponed ? 'STATUS_POSTPONED' : 'STATUS_FINAL') : 'STATUS_SCHEDULED',
                            description: state === 'in' ? 'In Progress' : state === 'post' ? (isPostponed ? 'Postponed' : 'Full Time') : 'Scheduled',
                            detail: displayClock,
                            short_detail: displayClock,
                            clock: displayClock,
                            clock_seconds: parseInt(displayClock, 10) ? parseInt(displayClock, 10) * 60 : (displayClock === 'HT' ? 2700 : 0),
                            period: ev.Epr || (displayClock === 'HT' ? 1 : 2),
                            completed: isFinished || isPostponed,
                            suspended: isPostponed
                        },
                        home: {
                            source_id: String(h.ID || homeName.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
                            name: homeName,
                            display_name: homeName,
                            abbreviation: h.Abr || homeName.slice(0, 3).toUpperCase(),
                            logo: finalHomeLogo,
                            score: isNaN(homeScore) ? 0 : homeScore,
                            winner: isFinished && homeScore > awayScore,
                            form: ''
                        },
                        away: {
                            source_id: String(a.ID || awayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
                            name: awayName,
                            display_name: awayName,
                            abbreviation: a.Abr || awayName.slice(0, 3).toUpperCase(),
                            logo: finalAwayLogo,
                            score: isNaN(awayScore) ? 0 : awayScore,
                            winner: isFinished && awayScore > homeScore,
                            form: ''
                        },
                        venue: stage.Vnm ? { name: stage.Vnm, city: country, country } : undefined,
                        attendance: 0,
                        note: leagueDef.name,
                        play_by_play_available: true,
                        broadcasts: [],
                        key_events: [],
                        last_synced_at: now
                    };

                    matchBulkOps.push({
                        updateOne: {
                            filter: { 'source.provider': 'livescore', 'source.event_id': eid, league_slug: matchSlug },
                            update: { $set: matchDoc, $setOnInsert: { created_at: now } },
                            upsert: true
                        }
                    });
                }
                updatedCount++;
            }
        }

        if (matchBulkOps.length > 0) {
            await safeBulkWrite(SoccerMatch, matchBulkOps, 'bulkWrite matches');
        }
        if (boardPatchUpdates.length > 0) {
            try {
                dailyBoardCache.patchMatchesInBoards(boardPatchUpdates, { authoritative: true });
            } catch (_) {}
        }

        // Auto-finalize ANY stuck in-play matches that have concluded (started > 160 minutes ago to cover extra time/delays)
        const conclusionCutoff = new Date(Date.now() - 160 * 60 * 1000);
        await SoccerMatch.updateMany(
            {
                'status.state': 'in',
                date: { $lt: conclusionCutoff }
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_FINAL',
                    'status.description': 'Full Time',
                    'status.detail': 'FT',
                    'status.short_detail': 'FT',
                    'status.clock': 'FT',
                    'status.completed': true
                }
            }
        ).catch(() => {});

        // Auto-mark ANY unstarted past matches older than 180 minutes as Postponed
        const unstartedCutoff = new Date(Date.now() - 180 * 60 * 1000);
        await SoccerMatch.updateMany(
            {
                'status.state': 'pre',
                date: { $lt: unstartedCutoff },
                'home.score': 0,
                'away.score': 0,
                $or: [
                    { key_events: { $exists: false } },
                    { key_events: { $size: 0 } }
                ]
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_POSTPONED',
                    'status.description': 'Postponed',
                    'status.detail': 'Postp.',
                    'status.short_detail': 'Postp.',
                    'status.clock': 'Postp.',
                    'status.completed': true,
                    'status.suspended': true
                }
            }
        ).catch(() => {});
    } catch (err) {
        console.warn('[LiveSync] LiveScore in-play ingest notice:', err.message);
    } finally {
        isLiveScoreInPlaySyncing = false;
    }
    return updatedCount;
}

const CORE_AND_REGIONAL_SCOREBOARD_FEEDS = [
    // Prime UEFA Continental & Youth
    'uefa.champions', 'uefa.europa', 'uefa.europa.conf', 'uefa.youth',
    // English tiers & domestic cups
    'eng.1', 'eng.2',
    // Top European domestic leagues & second tiers
    'esp.1', 'esp.2', 'ita.1', 'ger.1', 'fra.1', 'por.1', 'por.2',
    // African Premier Competitions
    'caf.champions', 'nga.1', 'gha.1', 'ken.1', 'tza.1', 'egy.1', 'rsa.1',
    // Asian continental
    'afc.champions', 'afc.cup',
    // Americas & Women's Premier
    'conmebol.libertadores', 'bra.1', 'arg.1', 'mex.1', 'mex.w.1', 'col.1', 'esp.w.1'
];

let isScoreboardSyncing = false;

async function syncLiveScoreboards() {
    if (isScoreboardSyncing) return 0;
    isScoreboardSyncing = true;
    const now = new Date();
    let updatedCount = 0;
    try {
        const todayStr = formatDateToScoreboard(now);
        const tomorrow = new Date(now.getTime() + 86400000);
        const tomorrowStr = formatDateToScoreboard(tomorrow);
        const yesterday = new Date(now.getTime() - 86400000);
        const yesterdayStr = formatDateToScoreboard(yesterday);

        // Fetch in parallel:
        // 1. Default rolling active scoreboard (no dates filter = active rolling 24-48h window including live & recently completed games)
        // 2. Today's date feed
        // 3. Yesterday's date feed (captures evening games from other time zones that just concluded)
        const [defaultScoreboard, todayScoreboard, yestScoreboard] = await Promise.all([
            fetchJson('https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?limit=300').catch(() => ({ events: [] })),
            fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${todayStr}&limit=300`).catch(() => ({ events: [] })),
            fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${yesterdayStr}&limit=300`).catch(() => ({ events: [] }))
        ]);

        const feedResults = [];
        const batchSize = 5;
        for (let i = 0; i < CORE_AND_REGIONAL_SCOREBOARD_FEEDS.length; i += batchSize) {
            const batch = CORE_AND_REGIONAL_SCOREBOARD_FEEDS.slice(i, i + batchSize);
            const batchRes = await Promise.all(
                batch.map(async slug => {
                    const [defFeed, todayFeed] = await Promise.all([
                        fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard`).catch(() => ({ events: [] })),
                        fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${todayStr}`).catch(() => ({ events: [] }))
                    ]);
                    const combined = [...(todayFeed.events || []), ...(defFeed.events || [])];
                    return {
                        events: combined.map(e => ({ ...e, _forcedLeagueSlug: slug }))
                    };
                })
            );
            feedResults.push(...batchRes);
        }
        // Global scoreboards come AFTER forced core league feeds so Big-5 matches always keep their exact _forcedLeagueSlug
        feedResults.push(defaultScoreboard, todayScoreboard, yestScoreboard);
        const events = [];
        const seenEvIds = new Set();
        for (const res of feedResults) {
            for (const ev of (res?.events || [])) {
                if (!seenEvIds.has(String(ev.id))) {
                    seenEvIds.add(String(ev.id));
                    events.push(ev);
                }
            }
        }

        // Preload matches across today, yesterday, and tomorrow from database once to eliminate N+1 DB lookups
        const existingScoreboardMatches = await SoccerMatch.find({
            $or: [
                { scoreboard_date: { $in: [todayStr, yesterdayStr, tomorrowStr] } },
                { date: { $gte: new Date(now.getTime() - 48 * 3600 * 1000), $lte: new Date(now.getTime() + 48 * 3600 * 1000) } }
            ]
        })
            .select('_id source league_slug name short_name date status home away venue')
            .lean()
            .catch(() => []);
        const byEvId = new Map();
        const byNormSig = new Map();
        for (const m of existingScoreboardMatches) {
            if (m.source?.event_id) byEvId.set(String(m.source.event_id), m);
            if (m.source?.espn_id) byEvId.set(String(m.source.espn_id), m);
            if (m.source?.livescore_id) byEvId.set(String(m.source.livescore_id), m);
            const h = normalizeTeamName(m.home?.name || m.home?.display_name || '');
            const a = normalizeTeamName(m.away?.name || m.away?.display_name || '');
            if (h && a) {
                const tier = getMatchTier(m.home?.name || m.home?.display_name, m.away?.name || m.away?.display_name, m.league_slug);
                byNormSig.set(`${h}_vs_${a}_${tier}`, m);
                byNormSig.set(`${a}_vs_${h}_${tier}`, m);
            }
        }

        const sbMatchOps = [];
        const sbBoardPatchUpdates = [];

        for (const ev of events) {
            const comp = ev.competitions?.[0];
            if (!comp) continue;

            const competitors = comp.competitors || [];
            const homeComp = competitors.find(c => c.homeAway === 'home') || competitors[0];
            const awayComp = competitors.find(c => c.homeAway === 'away') || competitors[1];
            if (!homeComp || !awayComp) continue;

            const statusType = ev.status?.type || {};
            const state = ['pre', 'in', 'post'].includes(statusType.state) ? statusType.state : 'pre';
            const homeScore = parseInt(homeComp.score, 10);
            const awayScore = parseInt(awayComp.score, 10);

            let targetSlug = ev._forcedLeagueSlug || resolveLeagueSlug(comp.altGameNote || '', comp.notes?.[0]?.headline || '', ev.uid || '');
            if (!targetSlug || targetSlug === 'usa.ncaa') {
                continue;
            }

            const homeCompName = homeComp.team?.displayName || homeComp.team?.name || '';
            const awayCompName = awayComp.team?.displayName || awayComp.team?.name || '';
            targetSlug = demoteIfNotTopFlight(targetSlug, homeCompName, awayCompName, comp.altGameNote || '') || targetSlug;
            targetSlug = inferCountryFromTeamNames(homeCompName, awayCompName, targetSlug) || targetSlug;
            const eventDate = ev.date ? new Date(ev.date) : now;
            const scoreboardDate = formatDateToScoreboard(eventDate);

            // Zero-latency in-memory lookup
            const hNorm = normalizeTeamName(homeCompName);
            const aNorm = normalizeTeamName(awayCompName);
            const tier = getMatchTier(homeCompName, awayCompName, targetSlug);
            const sig = `${hNorm}_vs_${aNorm}_${tier}`;
            const existingMatch = byEvId.get(String(ev.id)) || byNormSig.get(sig);

            // Never overwrite a legitimately completed match with an in-play or scheduled state,
            // EXCEPT revive prematurely finalized matches inside the < 102m impossible-FT window or with higher live score (< 155m)
            if (existingMatch?.status?.completed && (state === 'pre' || state === 'in')) {
                const exKickoff = existingMatch.date ? new Date(existingMatch.date).getTime() : NaN;
                const exElapsed = Number.isFinite(exKickoff) ? (now.getTime() - exKickoff) : Infinity;
                const exIsPostp = /^(Postp|Canc|Abd)/i.test(String(existingMatch.status?.detail || existingMatch.status?.clock || ''));
                const exGoals = (Number(existingMatch.home?.score) || 0) + (Number(existingMatch.away?.score) || 0);
                const inGoals = (isNaN(homeScore) ? 0 : homeScore) + (isNaN(awayScore) ? 0 : awayScore);
                const canReviveDb = state === 'in' && !exIsPostp && (
                    (exElapsed >= 0 && exElapsed < 102 * 60 * 1000) ||
                    (exElapsed >= 0 && exElapsed < 155 * 60 * 1000 && inGoals > exGoals)
                );
                if (!canReviveDb) continue;
            }

            if (!targetSlug && existingMatch?.league_slug) {
                targetSlug = existingMatch.league_slug;
            }

            const leagueDef = TARGET_LEAGUES.find(l => l.slug === targetSlug) || {
                slug: targetSlug,
                name: comp.altGameNote ? comp.altGameNote.split(',')[0].trim().replace(/^international\s+/i, '') : 'Football Competition',
                abbreviation: comp.altGameNote ? comp.altGameNote.split(',')[0].trim().replace(/^international\s+/i, '').slice(0, 16) : 'Soccer',
                country: 'International',
                kind: 'club'
            };

            const isEventPast = eventDate && (now.getTime() - eventDate.getTime() > 3 * 3600 * 1000);
            const isUnstartedPast = state === 'pre' && isEventPast && (isNaN(homeScore) || homeScore === 0) && (isNaN(awayScore) || awayScore === 0);
            const finalState = isUnstartedPast ? 'post' : state;
            const isCompletedMatch = finalState === 'post' || statusType.completed === true;
            const finalDetail = isUnstartedPast ? 'Postp.' : (statusType.detail || ev.status?.displayClock || statusType.shortDetail || (state === 'in' ? "45'" : isCompletedMatch ? 'FT' : 'Scheduled'));
            let resolvedHomeScore = isNaN(homeScore) ? (existingMatch?.home?.score ?? 0) : homeScore;
            let resolvedAwayScore = isNaN(awayScore) ? (existingMatch?.away?.score ?? 0) : awayScore;
            if (existingMatch?.status?.completed && isCompletedMatch && !isUnstartedPast) {
                const exH = Number(existingMatch.home?.score);
                const exA = Number(existingMatch.away?.score);
                if (Number.isFinite(exH) && Number.isFinite(exA) && (resolvedHomeScore + resolvedAwayScore) < (exH + exA)) {
                    resolvedHomeScore = exH;
                    resolvedAwayScore = exA;
                }
            }

            const updateFields = {
                league_slug: targetSlug,
                'status.state': finalState,
                'status.name': isUnstartedPast ? 'STATUS_POSTPONED' : (statusType.name || (state === 'in' ? 'STATUS_IN_PROGRESS' : isCompletedMatch ? 'STATUS_FINAL' : 'STATUS_SCHEDULED')),
                'status.description': isUnstartedPast ? 'Postponed' : (statusType.description || (state === 'in' ? 'In Progress' : isCompletedMatch ? 'Full Time' : 'Scheduled')),
                'status.detail': finalDetail,
                'status.short_detail': isUnstartedPast ? 'Postp.' : (statusType.shortDetail || finalDetail),
                'status.clock': isUnstartedPast ? 'Postp.' : (isCompletedMatch ? 'FT' : (ev.status?.displayClock || statusType.shortDetail || statusType.detail || '')),
                'status.clock_seconds': ev.status?.clock || (isCompletedMatch ? 5400 : 0),
                'status.period': ev.status?.period || (isCompletedMatch ? 2 : 1),
                'status.completed': isCompletedMatch,
                'status.suspended': isUnstartedPast || (statusType.state === 'post' && /postp|canc/i.test(finalDetail)),
                'home.score': resolvedHomeScore,
                'away.score': resolvedAwayScore,
                'home.winner': isCompletedMatch ? (resolvedHomeScore > resolvedAwayScore) : (homeComp.winner === true),
                'away.winner': isCompletedMatch ? (resolvedAwayScore > resolvedHomeScore) : (awayComp.winner === true),
                'last_synced_at': now
            };

            if ((finalState === 'in' || (isCompletedMatch && !isUnstartedPast)) && !updateFields['status.suspended']) {
                sbBoardPatchUpdates.push({
                    id: existingMatch?.source?.event_id || String(ev.id),
                    uid: existingMatch?.source?.uid || ev.uid || String(ev.id),
                    league_slug: existingMatch?.league_slug || targetSlug,
                    source: {
                        event_id: existingMatch?.source?.event_id || String(ev.id),
                        espn_id: String(ev.id),
                        ...(existingMatch?.source?.livescore_id ? { livescore_id: existingMatch.source.livescore_id } : {})
                    },
                    status: {
                        state: finalState,
                        name: updateFields['status.name'],
                        description: updateFields['status.description'],
                        detail: updateFields['status.detail'],
                        short_detail: updateFields['status.short_detail'],
                        clock: updateFields['status.clock'],
                        completed: isCompletedMatch,
                        isLive: finalState === 'in'
                    },
                    home: { name: homeCompName, displayName: homeCompName, score: resolvedHomeScore },
                    away: { name: awayCompName, displayName: awayCompName, score: resolvedAwayScore },
                    _authoritative: isCompletedMatch
                });
            }

            if (existingMatch) {
                sbMatchOps.push({
                    updateOne: {
                        filter: { _id: existingMatch._id },
                        update: {
                            $set: {
                                ...updateFields,
                                'source.espn_id': String(ev.id),
                                'home.logo': homeComp.team?.logo || existingMatch.home?.logo || '',
                                'away.logo': awayComp.team?.logo || existingMatch.away?.logo || '',
                                'home.display_name': homeCompName || existingMatch.home?.display_name || '',
                                'away.display_name': awayCompName || existingMatch.away?.display_name || ''
                            }
                        }
                    }
                });
            } else {
                const matchDoc = {
                    source: {
                        provider: 'upstream',
                        event_id: String(ev.id),
                        espn_id: String(ev.id),
                        competition_id: String(comp.id || ev.id),
                        uid: ev.uid || comp.uid || '',
                        modified_at: now
                    },
                    league_slug: targetSlug,
                    scoreboard_date: scoreboardDate,
                    date: eventDate,
                    name: ev.name || `${homeCompName} vs ${awayCompName}`,
                    short_name: ev.shortName || `${homeComp.team?.abbreviation || 'HOM'} vs ${awayComp.team?.abbreviation || 'AWY'}`,
                    season: {
                        year: eventDate.getUTCFullYear(),
                        type_id: '1',
                        slug: 'regular-season',
                        name: `${leagueDef.name} ${eventDate.getUTCFullYear()}`
                    },
                    status: {
                        state,
                        name: updateFields['status.name'],
                        description: updateFields['status.description'],
                        detail: updateFields['status.detail'],
                        short_detail: updateFields['status.short_detail'],
                        clock: updateFields['status.clock'],
                        clock_seconds: updateFields['status.clock_seconds'],
                        period: updateFields['status.period'],
                        completed: updateFields['status.completed'],
                        suspended: false
                    },
                    home: {
                        source_id: String(homeComp.team?.id || '1'),
                        name: homeCompName,
                        display_name: homeCompName,
                        abbreviation: homeComp.team?.abbreviation || '',
                        logo: homeComp.team?.logo || '',
                        score: updateFields['home.score'],
                        winner: updateFields['home.winner'],
                        form: homeComp.form || ''
                    },
                    away: {
                        source_id: String(awayComp.team?.id || '2'),
                        name: awayCompName,
                        display_name: awayCompName,
                        abbreviation: awayComp.team?.abbreviation || '',
                        logo: awayComp.team?.logo || '',
                        score: updateFields['away.score'],
                        winner: updateFields['away.winner'],
                        form: awayComp.form || ''
                    },
                    venue: {
                        name: comp.venue?.fullName || 'Stadium',
                        city: comp.venue?.address?.city || '',
                        country: comp.venue?.address?.country || leagueDef.country
                    },
                    attendance: comp.attendance || 0,
                    note: leagueDef.name,
                    play_by_play_available: true,
                    broadcasts: (comp.broadcasts || []).map(b => ({
                        market: b.market || 'National',
                        names: b.names || []
                    })),
                    key_events: [],
                    last_synced_at: now
                };

                sbMatchOps.push({
                    updateOne: {
                        filter: { 'source.provider': 'upstream', league_slug: targetSlug, 'source.event_id': String(ev.id) },
                        update: { $set: matchDoc, $setOnInsert: { created_at: now } },
                        upsert: true
                    }
                });
                byEvId.set(String(ev.id), matchDoc);
                byNormSig.set(sig, matchDoc);
                byNormSig.set(`${aNorm}_vs_${hNorm}_${tier}`, matchDoc);
            }
            updatedCount++;
        }

        if (sbMatchOps.length > 0) {
            await safeBulkWrite(SoccerMatch, sbMatchOps, 'bulkWrite scoreboard');
        }
        if (sbBoardPatchUpdates.length > 0) {
            try {
                dailyBoardCache.patchMatchesInBoards(sbBoardPatchUpdates, { authoritative: true });
            } catch (_) {}
        }

        // Auto-finalize any in-play matches that have concluded (started > 180 minutes ago)
        const conclusionCutoffSb = new Date(Date.now() - 180 * 60 * 1000);
        await SoccerMatch.updateMany(
            {
                'status.state': 'in',
                date: { $lt: conclusionCutoffSb }
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_FINAL',
                    'status.description': 'Full Time',
                    'status.detail': 'FT',
                    'status.short_detail': 'FT',
                    'status.clock': 'FT',
                    'status.completed': true
                }
            }
        ).catch(() => {});

        // Auto-mark ANY unstarted past matches older than 180 minutes as Postponed
        await SoccerMatch.updateMany(
            {
                'status.state': 'pre',
                date: { $lt: conclusionCutoffSb },
                'home.score': 0,
                'away.score': 0,
                $or: [
                    { key_events: { $exists: false } },
                    { key_events: { $size: 0 } }
                ]
            },
            {
                $set: {
                    'status.state': 'post',
                    'status.name': 'STATUS_POSTPONED',
                    'status.description': 'Postponed',
                    'status.detail': 'Postp.',
                    'status.short_detail': 'Postp.',
                    'status.clock': 'Postp.',
                    'status.completed': true,
                    'status.suspended': true
                }
            }
        ).catch(() => {});
    } catch (err) {
        console.warn('[LiveSync] Real-time scoreboard tick warning:', err.message);
    } finally {
        isScoreboardSyncing = false;
    }
    return updatedCount;
}

/**
 * Procedural Atlas Storage Hygiene:
 * Strips heavy ephemeral blobs (lineups, commentary, odds, broadcasts, news, videos, officials, leaders)
 * from finished matches older than keepFullDays (default 7) and prunes soccer_match_events older than
 * keepEventsDays (default 14). Preserves 100% of scores, home/away stats, key_events, H2H, and Norra AI
 * /training-data vectors. Old match lineups are hydrated on-demand in RAM via sendSummary.
 */
async function pruneOldTelemetryStorage({ keepFullDays = 7, keepEventsDays = 14 } = {}) {
    if (mongoose.connection.readyState !== 1) return { strippedMatches: 0, prunedEvents: 0 };
    try {
        const matchCutoff = new Date(Date.now() - keepFullDays * 86400 * 1000);
        const eventCutoff = new Date(Date.now() - keepEventsDays * 86400 * 1000);

        const stripRes = await SoccerMatch.updateMany(
            {
                date: { $lt: matchCutoff },
                'status.state': 'post',
                $or: [
                    { 'lineups.0': { $exists: true } },
                    { 'commentary.0': { $exists: true } },
                    { 'odds.0': { $exists: true } },
                    { 'broadcasts.0': { $exists: true } },
                    { 'news.0': { $exists: true } },
                    { 'videos.0': { $exists: true } }
                ]
            },
            {
                $set: {
                    lineups: [],
                    commentary: [],
                    odds: [],
                    broadcasts: [],
                    news: [],
                    videos: [],
                    officials: [],
                    leaders: []
                }
            }
        );

        const delRes = await SoccerMatchEvent.deleteMany({ created_at: { $lt: eventCutoff } });
        const summary = {
            strippedMatches: stripRes.modifiedCount || 0,
            prunedEvents: delRes.deletedCount || 0
        };
        if (summary.strippedMatches > 0 || summary.prunedEvents > 0) {
            console.log(`🧹 [StorageHygiene] Stripped blobs from ${summary.strippedMatches} matches (> ${keepFullDays}d) and pruned ${summary.prunedEvents} events (> ${keepEventsDays}d).`);
        }
        return summary;
    } catch (err) {
        console.warn('[StorageHygiene] Auto-prune notice:', err.message);
        return { strippedMatches: 0, prunedEvents: 0 };
    }
}

module.exports = {
    normalizeCountryName,
    syncLeague,
    syncLeagueFromLiveScoreStages,
    getCachedOrFetchLiveScoreStages,
    syncAllLeagues,
    syncLiveScoreboards,
    syncLiveScoreInPlay,
    syncInGameStats,
    cleanupStuckMatchesAndPurgeNcaa,
    pruneOldTelemetryStorage,
    getTeamCategory,
    isReserveOrBTeamName,
    hasTopFlightClub,
    demoteIfNotTopFlight,
    looksLikeWrongCountryForSlug,
    demoteToJuniorOrLowerTier,
    isSeniorTopLeagueSlug,
    syncLiveScoreStandingsForLeague,
    ingestLiveScoreStageEvents,
    parseLiveScoreEsd,
    syncEspnStandingsForLeague,
    ensureFreshStandings,
    LIVESCORE_STAGE_TABLE_MAP,
    inferCountryFromTeamNames,
    applyTeamAlias,
    getMatchTier,
    normalizeTeamName,
    areTeamNamesMatching,
    fetchLiveScoreMatchDetails,
    fetchEspnMatchDetails,
    formatLiveScoreLogo,
    resolveLeagueSlug,
    enforceCountryOnSlug,
    resolveMatchEspnId,
    cleanCompetitionName,
    getSyncHealthStatus,
    recordSyncRun,
    TOP_FLIGHT_CLUBS,
    DYNAMIC_LEAGUE_CLUBS,
    updateDynamicLeagueRoster,
    refreshDynamicLeagueRostersFromDb,
    TURKISH_SECOND_TIER_CLUBS,
    TURKISH_THIRD_TIER_CLUBS,
    resolveTurkishTierFromTeams,
    TARGET_LEAGUES
};
