'use strict';
/** Transactional item counts, and the low-cost folder/daily repair. */
const DAY_MS = 24 * 3600_000;
const FOLD_MS = 60_000;

async function readItemTotals(db) {
    // One statement/snapshot sees either the old base + pending deltas or the
    // committed fold, never the base and deltas from two different generations.
    const r = await db.maybe(`SELECT current_n + delta.current_delta AS current,
        removed_n + delta.removed_delta AS removed FROM item_totals CROSS JOIN (
            SELECT COALESCE(SUM(current_delta), 0) AS current_delta,
                COALESCE(SUM(removed_delta), 0) AS removed_delta FROM item_total_deltas
        ) delta WHERE singleton AND counted_at IS NOT NULL`);
    return r || null;
}

// Only the maintenance jobs serialize on item_totals. INSERT/UPDATE/DELETE of
// items append independently. DELETE...RETURNING and the daily full COUNT
// deliberately share a single statement snapshot: a late committing mutation
// is visible to neither operation, and its delta survives for the next fold.
const DRAIN = `WITH drained AS (
    DELETE FROM item_total_deltas RETURNING current_delta, removed_delta
), delta AS (
    SELECT COALESCE(SUM(current_delta), 0) AS current_delta,
        COALESCE(SUM(removed_delta), 0) AS removed_delta FROM drained
)`;

function createItemTotalsJob({ db, now = () => Date.now(), log = console, everyMs = FOLD_MS } = {}) {
    let timer = null;
    let running = null;

    async function maintain() {
        const result = await db.tx(async (t) => {
            const before = await t.maybe('SELECT * FROM item_totals WHERE singleton FOR UPDATE SKIP LOCKED');
            if (!before) return { kind: 'busy' };
            const at = now();
            if (before.counted_at == null || at - before.counted_at >= DAY_MS) {
                const row = await t.one(`${DRAIN}, actual AS (
                    SELECT COUNT(*) FILTER (WHERE removed_at IS NULL) AS current,
                        COUNT(removed_at) AS removed FROM items
                ) UPDATE item_totals SET current_n = actual.current, removed_n = actual.removed, counted_at = $1
                    FROM delta, actual WHERE singleton
                    RETURNING current_n, removed_n, delta.current_delta, delta.removed_delta`, [at]);
                return { kind: 'reconciled', current: row.current_n, removed: row.removed_n,
                    drift: before.counted_at == null ? null : {
                        current: row.current_n - before.current_n - row.current_delta,
                        removed: row.removed_n - before.removed_n - row.removed_delta,
                    } };
            }
            await t.query(`${DRAIN} UPDATE item_totals SET current_n = current_n + delta.current_delta,
                removed_n = removed_n + delta.removed_delta FROM delta WHERE singleton
                AND (delta.current_delta != 0 OR delta.removed_delta != 0)`);
            return { kind: 'folded' };
        });
        // This message describes the committed repair, not an uncommitted retry.
        if (result.kind === 'reconciled') {
            const drift = result.drift == null ? 'initial count (previous total unknown)' :
                `drift current=${result.drift.current}, removed=${result.drift.removed}`;
            log.log(`[item-totals] current=${result.current}, removed=${result.removed}; ${drift}`);
        }
        return result;
    }

    function runOnce() {
        if (!running) running = maintain().finally(() => { running = null; });
        return running;
    }
    function start() {
        if (timer) return false;
        // The first pass is delayed, not part of start or a readiness scrape.
        // Worker-less drills and tests do not arm this timer at all.
        timer = setInterval(() => runOnce().catch((err) => log.error(`[item-totals] ${err.message}`)), everyMs);
        timer.unref?.();
        return true;
    }
    async function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        if (running) await running.catch(() => {});
    }
    return { runOnce, start, stop };
}

module.exports = { readItemTotals, createItemTotalsJob, DAY_MS, FOLD_MS };
