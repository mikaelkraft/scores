/**
 * Merge Atlas DB `soccer` → `scores` (canonical).
 *
 * Usage (from repo root, with your Atlas URI — no need for /soccer or /scores path):
 *   MONGODB_URL="mongodb+srv://USER:PASS@norrascore.qgfc3rl.mongodb.net/" node scripts/merge-soccer-into-scores.js
 *
 * Optional:
 *   SOURCE_DB=soccer TARGET_DB=scores DRY_RUN=1 node scripts/merge-soccer-into-scores.js
 *
 * After a successful merge, set Azure:
 *   MONGODB_DB_NAME=scores
 *   MONGODB_URL=...mongodb.net/scores?retryWrites=true&w=majority
 * and restart the App Service. You can leave `soccer` as a backup or drop it later.
 */

const { MongoClient } = require('mongodb');

const URI = process.env.MONGODB_URL || process.env.MONGO_URL || '';
const SOURCE_DB = process.env.SOURCE_DB || 'soccer';
const TARGET_DB = process.env.TARGET_DB || 'scores';
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const BATCH = Math.max(50, parseInt(process.env.BATCH_SIZE || '200', 10));

if (!URI) {
    console.error('Set MONGODB_URL to your Atlas connection string.');
    process.exit(1);
}

const COLLECTIONS = [
    { name: 'soccer_matches', key: (d) => ({
        'source.provider': d.source?.provider || 'upstream',
        league_slug: d.league_slug,
        'source.event_id': String(d.source?.event_id || '')
    }), preferRicher: true },
    { name: 'soccer_match_events', key: (d) => {
        if (d.event_id && d.match_id) return { event_id: d.event_id, match_id: d.match_id };
        if (d.source?.event_id) return { 'source.event_id': d.source.event_id, league_slug: d.league_slug };
        return d._id ? { _id: d._id } : null;
    }, preferRicher: true },
    { name: 'soccer_leagues', key: (d) => ({ slug: d.slug }), preferRicher: true },
    { name: 'soccer_clubs', key: (d) => {
        if (d.source_id) return { source_id: d.source_id };
        if (d.slug) return { slug: d.slug };
        return d._id ? { _id: d._id } : null;
    }, preferRicher: true },
    { name: 'soccer_standings', key: (d) => ({
        league_slug: d.league_slug,
        season: d.season || d.season_year || d.year || ''
    }), preferRicher: true },
    { name: 'soccer_sync_states', key: (d) => ({ league_slug: d.league_slug }), preferRicher: true },
    { name: 'api_keys', key: (d) => ({ key: d.key }), preferRicher: false },
    { name: 'users', key: (d) => (d.email ? { email: String(d.email).toLowerCase() } : (d._id ? { _id: d._id } : null)), preferRicher: true },
    { name: 'transactions', key: (d) => (d._id ? { _id: d._id } : null), preferRicher: false },
    { name: 'site_settings', key: (d) => ({ key: d.key || 'global' }), preferRicher: true, mergeDeep: true }
];

function richness(doc) {
    if (!doc) return 0;
    const json = JSON.stringify(doc);
    let score = json.length;
    if (doc.home?.logo) score += 50;
    if (doc.away?.logo) score += 50;
    if (doc.home?.score != null || doc.away?.score != null) score += 30;
    if (doc.status?.clock || doc.status?.detail) score += 20;
    if (doc.headerLogoUrl || doc.faviconUrl) score += 100;
    if (Array.isArray(doc.key_events) && doc.key_events.length) score += doc.key_events.length * 5;
    return score;
}

function mergeDeepPreferNonEmpty(target, source) {
    const out = { ...(target || {}) };
    for (const [k, v] of Object.entries(source || {})) {
        if (k === '_id') continue;
        const cur = out[k];
        const empty = cur == null || cur === '' || (Array.isArray(cur) && !cur.length) || (typeof cur === 'object' && !Array.isArray(cur) && !Object.keys(cur || {}).length);
        if (empty && v != null && v !== '') {
            out[k] = v;
        } else if (v && typeof v === 'object' && !Array.isArray(v) && typeof cur === 'object' && !Array.isArray(cur)) {
            out[k] = mergeDeepPreferNonEmpty(cur, v);
        } else if (Array.isArray(v) && v.length && (!Array.isArray(cur) || cur.length < v.length)) {
            out[k] = v;
        }
    }
    return out;
}

async function mergeCollection(srcCol, dstCol, meta) {
    const total = await srcCol.countDocuments();
    console.log(`\n→ ${meta.name}: ${total} docs in ${SOURCE_DB}`);
    if (!total) return { inserted: 0, updated: 0, skipped: 0, total: 0 };

    let inserted = 0, updated = 0, skipped = 0;
    const cursor = srcCol.find({}).batchSize(BATCH);
    let batch = [];

    const flush = async () => {
        if (!batch.length) return;
        if (DRY_RUN) {
            skipped += batch.length;
            batch = [];
            return;
        }
        const ops = [];
        for (const doc of batch) {
            const filter = meta.key(doc);
            if (!filter) {
                skipped++;
                continue;
            }
            // Never overwrite target _id with source _id on upsert filter unless key is _id
            const { _id, ...rest } = doc;
            if (meta.mergeDeep) {
                const existing = await dstCol.findOne(filter);
                if (existing) {
                    const merged = mergeDeepPreferNonEmpty(existing, rest);
                    delete merged._id;
                    ops.push({ updateOne: { filter, update: { $set: merged }, upsert: false } });
                    updated++;
                } else {
                    ops.push({ updateOne: { filter, update: { $setOnInsert: rest }, upsert: true } });
                    inserted++;
                }
            } else if (meta.preferRicher) {
                const existing = await dstCol.findOne(filter);
                if (!existing) {
                    ops.push({ updateOne: { filter, update: { $setOnInsert: rest }, upsert: true } });
                    inserted++;
                } else if (richness(rest) > richness(existing) * 1.05) {
                    ops.push({ updateOne: { filter, update: { $set: rest }, upsert: false } });
                    updated++;
                } else {
                    skipped++;
                }
            } else {
                ops.push({ updateOne: { filter, update: { $setOnInsert: rest }, upsert: true } });
                // count roughly
                inserted++;
            }
        }
        if (ops.length) {
            try {
                await dstCol.bulkWrite(ops, { ordered: false });
            } catch (e) {
                if (e.code !== 11000) console.warn(`  bulkWrite notice: ${e.message?.slice(0, 120)}`);
            }
        }
        batch = [];
    };

    for await (const doc of cursor) {
        batch.push(doc);
        if (batch.length >= BATCH) await flush();
    }
    await flush();

    const after = await dstCol.countDocuments();
    console.log(`  done: ~inserted ${inserted}, updated ${updated}, skipped ${skipped}; ${TARGET_DB}.${meta.name} now ${after}`);
    return { inserted, updated, skipped, total, after };
}

async function main() {
    console.log(`Merge ${SOURCE_DB} → ${TARGET_DB} ${DRY_RUN ? '(DRY RUN)' : ''}`);
    console.log(`URI host: ${URI.replace(/\/\/.*@/, '//***@').slice(0, 80)}...`);

    const client = new MongoClient(URI, {
        maxPoolSize: 5,
        serverSelectionTimeoutMS: 20000
    });
    await client.connect();
    const src = client.db(SOURCE_DB);
    const dst = client.db(TARGET_DB);

    const srcCols = await src.listCollections().toArray();
    const names = new Set(srcCols.map(c => c.name));
    console.log(`Collections in ${SOURCE_DB}:`, [...names].join(', ') || '(none)');

    const summary = [];
    for (const meta of COLLECTIONS) {
        if (!names.has(meta.name)) {
            console.log(`\n→ ${meta.name}: not in source, skip`);
            continue;
        }
        const r = await mergeCollection(src.collection(meta.name), dst.collection(meta.name), meta);
        summary.push({ collection: meta.name, ...r });
    }

    // Any other collections not listed — copy missing docs by _id
    for (const c of names) {
        if (COLLECTIONS.some(m => m.name === c)) continue;
        if (c.startsWith('system.')) continue;
        console.log(`\n→ ${c}: extra collection — upsert by _id`);
        const srcCol = src.collection(c);
        const dstCol = dst.collection(c);
        let n = 0;
        if (!DRY_RUN) {
            for await (const doc of srcCol.find({})) {
                const { _id, ...rest } = doc;
                await dstCol.updateOne({ _id }, { $setOnInsert: { _id, ...rest } }, { upsert: true });
                n++;
            }
        }
        console.log(`  copied ~${n}`);
    }

    console.log('\n=== Summary ===');
    console.table(summary);
    console.log(`\nNext steps:
1. Azure: MONGODB_DB_NAME=scores
2. Azure: MONGODB_URL=...mongodb.net/scores?retryWrites=true&w=majority
3. Restart App Service
4. Admin should show combined match/league counts
5. Keep ${SOURCE_DB} as backup for a few days, then drop if satisfied`);

    await client.close();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
