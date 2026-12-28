'use strict';
/**
 * How late each source shows us what it publishes: over the items first seen in the last 7 days, first_seen_at minus
 * published_at, its median and 90th percentile in seconds (GET /api/v1/sources, `lag`). Only an item whose published_at
 * carries a time counts: a date-only value is stored as midnight UTC (adapters/util.js toIsoDate), so an exact midnight
 * is left out with it. Fewer than MIN_SAMPLES such items in the window: null, not a number from a handful.
 *
 * Computed by a job every LAG_EVERY_MS and kept in memory, never per request: the request reads the last pass. The pass
 * itself reads only the window's rows: items.rid grows with insertion and first_seen_at is written once at insertion,
 * so a binary search over the primary key (a few dozen single-row lookups) finds where the window starts, and the
 * aggregate scans the primary key from there (the window an hour wider, then filtered exactly on first_seen_at).
 */
const WINDOW_MS = 7 * 24 * 3600_000;
const MARGIN_MS = 3600_000;
const MIN_SAMPLES = 20;
const LAG_EVERY_MS = 10 * 60_000;
const FIRST_PASS_MS = 30_000;

// A full ISO date-time (anchored, so the cast below cannot fail on anything else stored there), and not exactly midnight.
const TIMED = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})$";
const MIDNIGHT = 'T00:00(:00([.]0+)?)?(Z|[+-]00:?00)$';

function createLagJob({ db, now = () => Date.now(), log = console, everyMs = LAG_EVERY_MS, minSamples = MIN_SAMPLES } = {}) {
    const st = {
        bounds: db.prepare('SELECT MIN(rid) AS lo, MAX(rid) AS hi FROM items'),
        at: db.prepare('SELECT rid, first_seen_at FROM items WHERE rid >= ? ORDER BY rid LIMIT 1'),
        lag: db.prepare(`SELECT source_key, COUNT(*) AS n,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY lag_ms) AS p50,
                percentile_cont(0.9) WITHIN GROUP (ORDER BY lag_ms) AS p90
            FROM (SELECT source_key, first_seen_at - CASE WHEN published_at ~ '${TIMED}' AND published_at !~ '${MIDNIGHT}'
                    THEN (extract(epoch FROM published_at::timestamptz) * 1000)::bigint END AS lag_ms
                FROM items WHERE rid >= @from AND first_seen_at >= @since) x
            WHERE lag_ms IS NOT NULL GROUP BY source_key`),
    };
    let last = { computedAt: null, bySource: new Map() };
    let running = null;
    let timers = [];

    /** The first rid whose row was first seen at or after `since` (rows before it are older, give or take a run). */
    async function firstRidSince(since) {
        const b = await st.bounds.get();
        if (!b || b.lo == null) return null;
        let lo = Number(b.lo);
        let hi = Number(b.hi) + 1;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            const row = await st.at.get(mid);
            if (!row) { hi = mid; continue; }
            if (Number(row.first_seen_at) >= since) hi = mid;
            else lo = Number(row.rid) + 1;
        }
        return lo;
    }

    async function compute() {
        const at = now();
        const since = at - WINDOW_MS;
        const from = await firstRidSince(since - MARGIN_MS);
        const bySource = new Map();
        if (from != null) {
            for (const r of await st.lag.all({ from, since })) {
                const n = Number(r.n);
                bySource.set(r.source_key, n < minSamples
                    ? { lag_seconds_p50: null, lag_seconds_p90: null, samples: n }
                    : { lag_seconds_p50: Math.round(Number(r.p50) / 1000), lag_seconds_p90: Math.round(Number(r.p90) / 1000), samples: n });
            }
        }
        last = { computedAt: at, bySource };
        return { computed_at: at, sources: bySource.size };
    }

    function runOnce() {
        if (!running) running = compute().finally(() => { running = null; });
        return running;
    }

    /** One source's numbers from the last pass (nulls before the first pass, or with too few items). */
    function of(key) {
        return last.bySource.get(key) || { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 };
    }

    /** Every listed source's numbers, as GET /api/v1/sources shows them. */
    function view(keys) {
        const sources = {};
        for (const k of keys) sources[k] = of(k);
        return { window_days: WINDOW_MS / (24 * 3600_000), min_samples: minSamples,
            computed_at: last.computedAt == null ? null : new Date(last.computedAt).toISOString(), sources };
    }

    function start() {
        if (timers.length) return false;
        const pass = () => runOnce().catch((err) => log.error(`[lag] ${err.message}`));
        // The first pass soon after boot (not inside it), then every everyMs.
        timers = [setTimeout(pass, Math.min(FIRST_PASS_MS, everyMs)), setInterval(pass, everyMs)];
        for (const t of timers) t.unref?.();
        return true;
    }

    async function stop() {
        for (const t of timers) { clearTimeout(t); clearInterval(t); }
        timers = [];
        if (running) await running.catch(() => {});
    }

    return { runOnce, start, stop, of, view };
}

module.exports = { createLagJob, WINDOW_MS, MIN_SAMPLES, LAG_EVERY_MS };
