/**
 * Merge Atlas DB `soccer` → `scores` (canonical).
 *
 * From the repo root (after npm install):
 *
 *   set MONGODB_URL=mongodb+srv://USER:PASS@norrascore.qgfc3rl.mongodb.net/
 *   node scripts/merge-soccer-into-scores.js
 *
 * Optional dry run:
 *   set DRY_RUN=1
 *   node scripts/merge-soccer-into-scores.js
 *
 * Then Azure: MONGODB_DB_NAME=scores and restart.
 */

'use strict';

const path = require('path');

// Load .env if present (local)
try {
    require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
} catch (_) {}

let mongoose;
try {
    mongoose = require('mongoose');
} catch (e) {
    console.error(`
MODULE NOT FOUND: mongoose

Run these from the scores repo root (folder that contains package.json):

  cd path\\to\\scores
  npm install
  node scripts/merge-soccer-into-scores.js

Do not run the script from a random folder without node_modules.
`);
    process.exit(1);
}

const URI = process.env.MONGODB_URL || process.env.MONGO_URL || '';
const SOURCE_DB = process.env.SOURCE_DB || 'soccer';
const TARGET_DB = process.env.TARGET_DB || 'scores';
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const BATCH = Math.max(50, parseInt(process.env.BATCH_SIZE || '150', 10));

if (!URI) {
    console.error(`
Set MONGODB_URL first, e.g. Windows CMD:

  set MONGODB_URL=mongodb+srv://USER:PASS@norrascore.qgfc3rl.mongodb.net/
  node scripts/merge-soccer-into-scores.js

PowerShell:

  $env:MONGODB_URL="mongodb+srv://USER:PASS@norrascore.qgfc3rl.mongodb.net/"
  node scripts/merge-soccer-into-scores.js
`);
    process.exit(1);
}

const COLLECTIONS = [
    { name: 'soccer_matches', keyFields: ['source.provider', 'league_slug', 'source.event_id'] },
    { name: 'soccer_match_events', keyFields: null }, // by _id
    { name: 'soccer_leagues', keyFields: ['slug'] },
    { name: 'soccer_clubs', keyFields: null },
    { name: 'soccer_standings', keyFields: ['league_slug', 'season'] },
    { name: 'soccer_sync_states', keyFields: ['league_slug'] },
    { name: 'api_keys', keyFields: ['key'] },
    { name: 'users', keyFields: ['email'] },
    { name: 'transactions', keyFields: null },
    { name: 'site_settings', keyFields: ['key'], mergeDeep: true }
];

function getPath(obj, dotted) {
    return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function buildFilter(doc, keyFields) {
    if (!keyFields) return doc._id ? { _id: doc._id } : null;
    const filter = {};
    for (const f of keyFields) {
        let v = getPath(doc, f);
        if (f === 'email' && v) v = String(v).toLowerCase();
        if (f === 'source.provider') v = v || 'upstream';
        if (f === 'key' && (doc.key == null || doc.key === '') && keyFields.length === 1) v = doc.key || 'global';
        if (v == null || v === '') return null;
        filter[f] = v;
    }
    // site_settings often single global doc
    if (keyFields[0] === 'key' && filter.key == null) filter.key = 'global';
    return filter;
}

function richness(doc) {
    if (!doc) return 0;
    try {
        return JSON.stringify(doc).length
            + (doc.home?.logo ? 50 : 0)
            + (doc.away?.logo ? 50 : 0)
            + (doc.headerLogoUrl || doc.faviconUrl ? 100 : 0);
    } catch {
        return 0;
    }
}

function mergeDeepPreferNonEmpty(target, source) {
    const out = { ...(target || {}) };
    for (const [k, v] of Object.entries(source || {})) {
        if (k === '_id') continue;
        const cur = out[k];
        const empty = cur == null || cur === ''
            || (Array.isArray(cur) && !cur.length)
            || (typeof cur === 'object' && !Array.isArray(cur) && !Object.keys(cur || {}).length);
        if (empty && v != null && v !== '') out[k] = v;
        else if (v && typeof v === 'object' && !Array.isArray(v) && typeof cur === 'object' && cur && !Array.isArray(cur)) {
            out[k] = mergeDeepPreferNonEmpty(cur, v);
        } else if (Array.isArray(v) && v.length && (!Array.isArray(cur) || cur.length < v.length)) {
            out[k] = v;
        }
    }
    return out;
}

async function mergeCollection(srcDb, dstDb, meta) {
    const srcCol = srcDb.collection(meta.name);
    const dstCol = dstDb.collection(meta.name);
    const total = await srcCol.countDocuments();
    console.log(`\n→ ${meta.name}: ${total} in ${SOURCE_DB}`);
    if (!total) return { total: 0, written: 0, updated: 0, skipped: 0 };

    let inserted = 0, updated = 0, skipped = 0;
    const cursor = srcCol.find({}).batchSize(BATCH);

    for await (const doc of cursor) {
        const filter = buildFilter(doc, meta.keyFields);
        if (!filter) {
            skipped++;
            continue;
        }
        if (DRY_RUN) {
            skipped++;
            continue;
        }

        const { _id, ...rest } = doc;
        try {
            if (meta.mergeDeep) {
                const existing = await dstCol.findOne(filter);
                if (existing) {
                    const merged = mergeDeepPreferNonEmpty(existing, rest);
                    delete merged._id;
                    await dstCol.updateOne({ _id: existing._id }, { $set: merged });
                    updated++;
                } else {
                    await dstCol.updateOne(filter, { $setOnInsert: rest }, { upsert: true });
                    inserted++;
                }
            } else if (meta.keyFields) {
                const existing = await dstCol.findOne(filter);
                if (!existing) {
                    await dstCol.updateOne(filter, { $setOnInsert: rest }, { upsert: true });
                    inserted++;
                } else if (richness(rest) > richness(existing) * 1.05) {
                    await dstCol.updateOne({ _id: existing._id }, { $set: rest });
                    updated++;
                } else {
                    skipped++;
                }
            } else {
                await dstCol.updateOne({ _id }, { $setOnInsert: { _id, ...rest } }, { upsert: true });
                inserted++;
            }
        } catch (e) {
            if (e.code !== 11000) {
                // duplicate or transient — count skip
                skipped++;
            } else {
                skipped++;
            }
        }
    }

    const after = await dstCol.countDocuments();
    console.log(`  inserted≈${inserted} updated≈${updated} skipped≈${skipped} | ${TARGET_DB}.${meta.name}=${after}`);
    return { total, inserted, updated, skipped, after };
}

async function main() {
    console.log(`Merge ${SOURCE_DB} → ${TARGET_DB}${DRY_RUN ? ' (DRY RUN)' : ''}`);
    console.log('Connecting…');

    mongoose.set('strictQuery', false);
    await mongoose.connect(URI, {
        serverSelectionTimeoutMS: 25000,
        connectTimeoutMS: 25000
        // no dbName — we use connection.useDb for both
    });

    const client = mongoose.connection.getClient();
    const srcDb = client.db(SOURCE_DB);
    const dstDb = client.db(TARGET_DB);

    const srcNames = (await srcDb.listCollections().toArray()).map(c => c.name);
    console.log(`Source ${SOURCE_DB} collections: ${srcNames.join(', ') || '(none)'}`);

    if (!srcNames.length) {
        console.error(`No collections in ${SOURCE_DB}. Check SOURCE_DB name and Atlas access.`);
        await mongoose.disconnect();
        process.exit(1);
    }

    for (const meta of COLLECTIONS) {
        if (!srcNames.includes(meta.name)) {
            console.log(`\n→ ${meta.name}: not in source, skip`);
            continue;
        }
        await mergeCollection(srcDb, dstDb, meta);
    }

    for (const name of srcNames) {
        if (COLLECTIONS.some(m => m.name === name) || name.startsWith('system.')) continue;
        console.log(`\n→ ${name}: extra — copy by _id`);
        if (!DRY_RUN) {
            let n = 0;
            for await (const doc of srcDb.collection(name).find({})) {
                const { _id, ...rest } = doc;
                await dstDb.collection(name).updateOne({ _id }, { $setOnInsert: { _id, ...rest } }, { upsert: true });
                n++;
            }
            console.log(`  copied ${n}`);
        }
    }

    const matchCount = await dstDb.collection('soccer_matches').countDocuments();
    const leagueCount = await dstDb.collection('soccer_leagues').countDocuments();
    console.log(`\n=== Done ===`);
    console.log(`${TARGET_DB}.soccer_matches = ${matchCount}`);
    console.log(`${TARGET_DB}.soccer_leagues = ${leagueCount}`);
    console.log(`
Azure next:
  MONGODB_DB_NAME=scores
  MONGODB_URL=...mongodb.net/scores?retryWrites=true&w=majority
  Restart App Service
`);
    await mongoose.disconnect();
}

main().catch(async (e) => {
    console.error(e);
    try { await mongoose.disconnect(); } catch (_) {}
    process.exit(1);
});
