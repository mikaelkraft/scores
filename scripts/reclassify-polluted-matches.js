#!/usr/bin/env node
/**
 * Reclassify polluted league_slug rows (Macedonian under Eliteserien, etc.)
 *
 *   MONGODB_URL="mongodb+srv://..." MONGODB_DB_NAME=scores node scripts/reclassify-polluted-matches.js
 *   DRY_RUN=1 ... node scripts/reclassify-polluted-matches.js
 */
'use strict';
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch (_) {}

const mongoose = require('mongoose');
const URI = process.env.MONGODB_URL || '';
const DB = process.env.MONGODB_DB_NAME || 'scores';
const DRY = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const LIMIT = Math.min(parseInt(process.env.LIMIT || '15000', 10), 50000);

if (!URI) {
    console.error('Set MONGODB_URL');
    process.exit(1);
}

async function main() {
    await mongoose.connect(URI, { dbName: DB, serverSelectionTimeoutMS: 25000 });
    // Load demote helpers after mongoose is up
    const sync = require('../services/soccerSyncService');
    const col = mongoose.connection.db.collection('soccer_matches');
    const since = new Date(Date.now() - 180 * 86400000);
    const cursor = col.find({ date: { $gte: since } }).project({
        league_slug: 1, home: 1, away: 1, note: 1, league: 1
    }).limit(LIMIT);

    let scanned = 0, changed = 0;
    for await (const m of cursor) {
        scanned++;
        const h = m.home?.display_name || m.home?.name || '';
        const a = m.away?.display_name || m.away?.name || '';
        const note = m.note || m.league?.name || '';
        const oldSlug = String(m.league_slug || '').toLowerCase();
        let next = oldSlug;
        if (typeof sync.looksLikeWrongCountryForSlug === 'function') {
            next = sync.looksLikeWrongCountryForSlug(oldSlug, h, a, note) || next;
        }
        if (typeof sync.demoteIfNotTopFlight === 'function') {
            next = sync.demoteIfNotTopFlight(next, h, a, note) || next;
        }
        next = String(next || oldSlug).toLowerCase();
        if (next && next !== oldSlug) {
            changed++;
            console.log(`${oldSlug} -> ${next} | ${h} vs ${a}`);
            if (!DRY) {
                await col.updateOne({ _id: m._id }, { $set: { league_slug: next, 'league.slug': next } });
            }
        }
    }
    console.log(`scanned=${scanned} changed=${changed} dryRun=${DRY} db=${DB}`);
    await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
