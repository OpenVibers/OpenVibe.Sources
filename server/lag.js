'use strict';
/**
 * How late each source shows us what it publishes: over the items first seen in the last 7 days, first_seen_at minus
 * published_at, its median and 90th percentile in seconds (GET /api/v1/sources, `lag`). Only an item whose published_at
 * carries a time counts: a date-only value is stored as midnight UTC (adapters/util.js toIsoDate), so an exact midnight
 * is left out with it. Fewer than MIN_SAMPLES such items in the window: null, not a number from a handful. A release clock
 * (resolver release-clock) is the exception: each release is one exact sample, its first sight minus its planned minute,
 * and a few a week is all there are, so it shows its lag from the first one (SCHEDULED_MIN_SAMPLES).
 *
 * Computed by a job every LAG_EVERY_MS and kept in memory, never per request: the request reads the last pass. The pass
 * reads only the window's rows, selected on first_seen_at itself through its index (migrations/0017): rid order does not
 * follow first_seen_at, which is stamped when a fetch finishes, before parse and commit, so concurrent sources commit out
 * of stamp order. The window is [at - 7 days, at] for the pass's own clock `at`: a row stamped after it is not counted in
 * a result dated `at`.
 */
const WINDOW_MS = 7 * 24 * 3600_000;
const MIN_SAMPLES = 20;
const SCHEDULED_MIN_SAMPLES = 1;
const LAG_EVERY_MS = 10 * 60_000;
const FIRST_PASS_MS = 30_000;

// A full ISO date-time (anchored, so the cast below cannot fail on anything else stored there), and not exactly midnight.
const TIMED = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})$";
const MIDNIGHT = 'T00:00(:00([.]0+)?)?(Z|[+-]00:?00)$';

function createLagJob({ db, now = () => Date.now(), log = console, everyMs = LAG_EVERY_MS, minSamples = MIN_SAMPLES } = {}) {
    const st = {
        lag: db.prepare(`SELECT source_key, COUNT(*) AS n,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY lag_ms) AS p50,
                percentile_cont(0.9) WITHIN GROUP (ORDER BY lag_ms) AS p90
            FROM (SELECT source_key, first_seen_at - CASE WHEN published_at ~ '${TIMED}' AND published_at !~ '${MIDNIGHT}'
                    THEN (extract(epoch FROM published_at::timestamptz) * 1000)::bigint END AS lag_ms
                FROM items WHERE first_seen_at >= @since AND first_seen_at <= @at) x
            WHERE lag_ms IS NOT NULL GROUP BY source_key`),
    };
    let last = { computedAt: null, bySource: new Map() };
    let running = null;
    let timers = [];

    async function compute() {
        const at = now();
        const since = at - WINDOW_MS;
        const bySource = new Map();
        for (const r of await st.lag.all({ since, at })) {
            bySource.set(r.source_key, { n: Number(r.n), p50: Math.round(Number(r.p50) / 1000), p90: Math.round(Number(r.p90) / 1000) });
        }
        last = { computedAt: at, bySource };
        return { computed_at: at, sources: bySource.size };
    }

    function runOnce() {
        if (!running) running = compute().finally(() => { running = null; });
        return running;
    }

    /** One source's numbers from the last pass (nulls before the first pass, or with fewer items than `min`). */
    function of(key, min = minSamples) {
        const r = last.bySource.get(key);
        if (!r) return { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 };
        return r.n < min ? { lag_seconds_p50: null, lag_seconds_p90: null, samples: r.n } : { lag_seconds_p50: r.p50, lag_seconds_p90: r.p90, samples: r.n };
    }

    /** Every listed source's numbers, as GET /api/v1/sources shows them; `scheduled` names the release clocks. */
    function view(keys, scheduled = new Set()) {
        const sources = {};
        for (const k of keys) sources[k] = of(k, scheduled.has(k) ? SCHEDULED_MIN_SAMPLES : minSamples);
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

module.exports = { createLagJob, WINDOW_MS, MIN_SAMPLES, SCHEDULED_MIN_SAMPLES, LAG_EVERY_MS };
