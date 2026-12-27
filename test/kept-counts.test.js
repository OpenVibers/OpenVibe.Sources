'use strict';
/** Real migrated PostgreSQL/PGlite, no remote inputs. Also runs with test:pg
 * (independent runtime connections, held writer and late commit). */
const assert = require('assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { testDb } = require('./db');
const { createItems } = require('../server/items');
const { createRetention } = require('../server/retention');
const { readItemTotals, createItemTotalsJob, DAY_MS } = require('../server/item-totals');

const NOW = Date.parse('2026-12-01T00:00:00Z');
const source = (key) => ({ key, category: 'news' });
const parsed = (identity, title = identity) => ({ identity, kind: 'article', title });
const context = (at = NOW) => ({ retrievedAt: at, parserVersion: 'test@1', runId: 'fake-run' });
const silent = { log() {}, warn() {}, error() {} };

async function actual(db) {
    return await db.one(`SELECT COUNT(*) FILTER (WHERE removed_at IS NULL) AS current,
        COUNT(removed_at) AS removed FROM items`);
}
async function equal(db, expected) {
    assert.deepEqual(await actual(db), expected);
    assert.deepEqual(await readItemTotals(db), expected);
}

// Upgrade a real old schema, not just an empty migrated database. Running
// the migration must leave historical rows intact and the baseline unknown.
async function upgrade() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-before-totals-'));
    const db = createDb({ pglite: true, log: silent });
    try {
        for (const name of fs.readdirSync(MIGRATIONS).filter((n) => /^00(?:0[1-9]|1[0-5])_/.test(n))) {
            fs.copyFileSync(path.join(MIGRATIONS, name), path.join(dir, name));
        }
        await db.migrate({ dir, log: silent });
        await db.query(`INSERT INTO items
            (id, source_key, category, identity, kind, content_hash, parser_version, first_seen_at, retrieved_at, change_seq, removed_at)
            VALUES ('legacy-live','legacy','news','live','article','hash','test',1,1,1,NULL),
                ('legacy-removed','legacy','news','removed','article','hash','test',1,1,2,2)`);
        await db.migrate({ dir: MIGRATIONS, log: silent });
        assert.equal(await readItemTotals(db), null);
        assert.equal(await db.value('SELECT COUNT(*) FROM item_total_deltas'), 0, 'migration does not visit old items');
        assert.deepEqual(await actual(db), { current: 1, removed: 1 });
        const job = createItemTotalsJob({ db, now: () => NOW, log: silent });
        assert.equal((await job.runOnce()).kind, 'reconciled');
        await equal(db, { current: 1, removed: 1 });
        assert.equal((await job.runOnce()).kind, 'folded');
    } finally {
        await db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

(async () => {
    const h = await testDb();
    const db = h.db;
    const writer2 = h.open ? h.open() : db;
    let now = NOW;
    const logs = [];
    // Count the maintenance full-count SQL calls (not the test's deliberate real-count oracle).
    let fullCounts = 0;
    const traced = {
        tx: (fn) => db.tx((t) => fn({ ...t, one: async (sql, args) => {
            if (/COUNT\(removed_at\) AS removed FROM items/.test(sql)) fullCounts++;
            return t.one(sql, args);
        } })),
    };
    const job = createItemTotalsJob({ db: traced, now: () => now, log: { log: (m) => logs.push(m) } });
    const a = createItems({ db, emitEvent: async () => {}, now: () => now });
    const b = createItems({ db: writer2, emitEvent: async () => {}, now: () => now });
    const ingest = (conn, items, key, members, at = now) =>
        conn.tx(() => items.ingest(source(key), members, context(at)));
    try {
        // A migrated database has no count yet, even with committed items.
        await ingest(db, a, 'one', [parsed('one'), parsed('two')]);
        assert.equal(await readItemTotals(db), null);
        assert.equal(fullCounts, 0);
        assert.equal((await job.runOnce()).kind, 'reconciled');
        await equal(db, { current: 2, removed: 0 });
        assert.equal(fullCounts, 1);

        // Simultaneously scheduled writers use one item transaction apiece. PG
        // uses a second pool; PGlite queues the two transactions on its engine.
        await Promise.all([
            ingest(db, a, 'one', [parsed('three'), parsed('four')]),
            ingest(writer2, b, 'two', [parsed('five'), parsed('six')]),
        ]);
        await equal(db, { current: 6, removed: 0 });
        const id = await db.value("SELECT id FROM items WHERE source_key='one' AND identity='one'");
        const id2 = await db.value("SELECT id FROM items WHERE source_key='two' AND identity='five'");
        await Promise.all([
            a.remove(source('one'), id, 'gone', 'test'),
            b.remove(source('two'), id2, 'gone', 'test'),
        ]);
        await equal(db, { current: 4, removed: 2 });
        const pending = await db.value('SELECT COUNT(*) FROM item_total_deltas');
        // Re-fetch is sticky for a removal; duplicate remove and content/seen
        // updates are not new items and create no count delta.
        now += 2 * 3600_000;
        await Promise.all([
            ingest(db, a, 'one', [parsed('one'), parsed('two', 'changed')]),
            ingest(writer2, b, 'two', [parsed('five'), parsed('six')]),
        ]);
        await a.remove(source('one'), id, 'gone', 'test');
        assert.equal(await db.value('SELECT COUNT(*) FROM item_total_deltas'), pending);
        await equal(db, { current: 4, removed: 2 });

        // There is no public restore route: the stored state transition itself
        // must count correctly (including a repeated restoration).
        await db.query('UPDATE items SET removed_at=NULL, removed_reason=NULL WHERE id=$1', [id]);
        await db.query('UPDATE items SET removed_at=NULL WHERE id=$1', [id]);
        await equal(db, { current: 5, removed: 1 });

        // A failure AFTER the item insert and trigger rolls back both in the
        // real ingest transaction, before a retry of exactly the same input.
        const crashing = createItems({ db, emitEvent: async () => { throw new Error('crash after item write'); } });
        const beforeCrash = await db.value('SELECT COUNT(*) FROM item_total_deltas');
        await assert.rejects(ingest(db, crashing, 'one', [parsed('retry')]), /crash after item write/);
        assert.equal(await db.value('SELECT COUNT(*) FROM item_total_deltas'), beforeCrash);
        await equal(db, { current: 5, removed: 1 });
        await ingest(db, a, 'one', [parsed('retry')]);
        await ingest(db, a, 'one', [parsed('retry')]);
        await equal(db, { current: 6, removed: 1 });

        // The actual daily retention path physically deletes a live and a
        // removed row (and revisions); retries cannot subtract them twice.
        await db.query('UPDATE items SET removed_at=$1 WHERE id=$2', [now - 40 * DAY_MS, id2]);
        await db.query("UPDATE items SET retrieved_at=$1 WHERE source_key='one' AND identity='four'", [now - 40 * DAY_MS]);
        const retention = createRetention({ db, now: () => now, log: silent });
        assert.equal((await retention.runOnce()).pruned, 2);
        assert.equal((await retention.runOnce()).pruned, 0);
        await equal(db, { current: 5, removed: 0 });

        // A fold is cheap and preserves the exact answer before/after; two
        // calls to the same in-process folder share the maintenance pass.
        const p = job.runOnce();
        assert.equal(job.runOnce(), p);
        assert.equal((await p).kind, 'folded');
        assert.equal(fullCounts, 1);
        assert.equal(await db.value('SELECT COUNT(*) FROM item_total_deltas'), 0);
        await equal(db, { current: 5, removed: 0 });

        if (h.open) {
            // True simultaneous PostgreSQL writers: keep one uncommitted while
            // another writes and a due full count completes. No shared writer
            // row can block either, and the late delta cannot be lost.
            let ready, release;
            const entered = new Promise((resolve) => { ready = resolve; });
            const hold = new Promise((resolve) => { release = resolve; });
            const write = (tx, id) => tx.query(`INSERT INTO items
                (id, source_key, category, identity, kind, content_hash, parser_version, first_seen_at, retrieved_at, change_seq)
                VALUES ($1, $1, 'news', $1, 'article', 'hash', 'test@1', $2, $2, 1)`, [id, now]);
            const late = writer2.tx(async (tx) => { await write(tx, 'late'); ready(); await hold; });
            try {
                await Promise.race([entered, late]);
                await db.tx((tx) => write(tx, 'early'));
                now += DAY_MS;
                assert.equal((await job.runOnce()).kind, 'reconciled');
                await equal(db, { current: 6, removed: 0 });
            } finally {
                release();
                await late;
            }
            await equal(db, { current: 7, removed: 0 });
            assert.equal((await job.runOnce()).kind, 'folded');
            assert.equal(fullCounts, 2);
        } else {
            console.log('PGlite queues writers; independent concurrent connections are also covered by the test:pg variant');
        }

        // Simulate a pre-existing discrepancy. Before the next day, folds do
        // not conceal it with a recount. The durable last count survives a
        // fresh job instance. The next day measures and corrects both numbers.
        const expected = await actual(db);
        await db.query('UPDATE item_totals SET current_n=current_n+9, removed_n=removed_n+2');
        const fresh = createItemTotalsJob({ db, now: () => now, log: { log: (m) => logs.push(m) } });
        assert.equal((await fresh.runOnce()).kind, 'folded');
        assert.deepEqual(await readItemTotals(db), { current: expected.current + 9, removed: expected.removed + 2 });
        now += DAY_MS;
        const beforeDaily = fullCounts;
        const daily = await job.runOnce();
        assert.deepEqual(daily.drift, { current: -9, removed: -2 });
        assert.equal(fullCounts, beforeDaily + 1);
        assert.match(logs.at(-1), /drift current=-9, removed=-2/);
        await equal(db, expected);
        assert.equal((await job.runOnce()).kind, 'folded');
        assert.equal(fullCounts, beforeDaily + 1);

    } finally {
        if (writer2 !== db) await writer2.close();
        await h.close();
    }
    await upgrade();
    console.log('kept counts: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
