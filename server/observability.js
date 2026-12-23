'use strict';
/**
 * Track O: truthful readiness for GET /api/ready and the Sources gauges on GET /metrics
 * (openvibe-shared/ready and openvibe-shared/metrics).
 *
 *   db            required  a real query on the source registry: without it nothing is served or fetched
 *   network_jwks  optional  the Network signing keys have loaded into the SDK's JWKS client. Without them
 *                           no service token can be verified (the API answers 503), but the fetcher keeps
 *                           ingesting, so it degrades rather than fails
 *   fetcher       optional  the ingestion worker is on and running, and its queue keeps up: no enabled
 *                           source has waited longer than OVERDUE_MS. Without it the API still
 *                           serves what was fetched, but nothing new arrives
 *
 * details.overdue names every enabled source with no success for three of its own poll intervals, with its cause
 * (merchant sources only counted). Gauges: sources by health status, the overdue count, items (current and removed), the queue (due sources, runs in
 * flight), the time of the last finished fetch and of the last successful one, and the outbox backlog.
 */
const { createReadiness } = require('openvibe-shared/ready');
const { jwksStatus } = require('openvibe-sdk/auth');

const OVERDUE_MS = 15 * 60 * 1000;
const STATUSES = ['healthy', 'stale', 'failing', 'never_fetched', 'disabled', 'manual'];

/**
 * A read kept for keepMs and shared by callers at the same moment. The item count walks every item (47 ms, asked on each
 * scrape and readiness probe: 151k calls and 118 minutes of database time from 09-28 to 11-02). A 30 s keep was shorter
 * than the ~38 s between scrapes, so on 2026-11-08 it still ran 2,111 times (213 ms mean, 463 ms cold): 120 s in
 * production, every call elsewhere (tests read their own writes).
 */
const COUNTS_MS = process.env.NODE_ENV === 'production' ? 120_000 : 0;
function kept(read, keepMs = COUNTS_MS, now = () => Date.now()) {
    if (!(keepMs > 0)) return read;
    let hold = null;
    return () => {
        const t = now();
        if (hold && (hold.pending || t - hold.at < keepMs)) return hold.pending || Promise.resolve(hold.value);
        const pending = Promise.resolve().then(read);
        hold = { at: t, pending };
        return pending.then((value) => { if (hold && hold.pending === pending) hold = { at: t, value }; return value; },
            (err) => { if (hold && hold.pending === pending) hold = null; throw err; });
    };
}

function readers(db, { startedAt }) {
    // A source waits from when it became due, when it was last changed (a new or re-enabled source
    // is due at once, from next_due_at 0) or when this process started, whichever is latest.
    const due = db.prepare(`SELECT COUNT(*) AS n, MIN(GREATEST(next_due_at, not_before, updated_at)) AS oldest FROM sources
        WHERE enabled = 1 AND type != 'manual' AND next_due_at <= @now AND not_before <= @now`);
    const lastRun = db.prepare('SELECT finished_at FROM fetch_runs ORDER BY rid DESC LIMIT 1');
    const lastSuccess = db.prepare('SELECT MAX(last_success_at) AS t FROM sources');
    const items = db.prepare('SELECT COUNT(*) AS n, COUNT(removed_at) AS removed FROM items');
    return {
        /** Enabled fetched sources whose turn has come, and how long the oldest has waited. */
        async queue(t) {
            const r = await due.get({ now: t });
            return { due: r.n, oldest_wait_ms: r.n ? Math.max(0, t - Math.max(r.oldest, startedAt)) : 0 };
        },
        lastFetchAt: async () => { const r = await lastRun.get(); return r ? r.finished_at : null; },
        lastSuccessAt: async () => (await lastSuccess.get()).t,
        items: kept(async () => { const r = await items.get(); return { current: r.n - r.removed, removed: r.removed }; }),
    };
}

function createSourcesReadiness({ db, config, registry, ingest, scheduler, outbox, now, release = null }) {
    const read = readers(db, { startedAt: now() });
    const iso = (v) => (v == null ? null : new Date(v).toISOString());
    return createReadiness({
        service: 'sources',
        release,
        checks: [
            // A real round trip that names the store (postgresql / pglite), and the schema present.
            { name: 'db', required: true, check: async () => { const r = await db.ready(); if (!r.ok) return r.error; await db.prepare('SELECT COUNT(*) AS n FROM sources').get(); return { ok: true, detail: r.detail }; } },
            { name: 'network_jwks', required: false, check: () => {
                // The SDK's client for the JWKS this service verifies against (server/index.js started it).
                // Public: counts and times only — never the internal JWKS URL and never the fetch error
                // behind it (both are logged by the SDK client, not answered).
                const st = jwksStatus().find((s) => s.url === config.jwksUrl) || null;
                if (!st) return 'the Network JWKS client has not started: no service token can be verified';
                const detail = { keys: st.keys || 0, stale: Boolean(st.stale), failures: st.failures || 0, fetchedAt: iso(st.fetchedAt) };
                if (!st.ready) return { ok: false, error: 'Network signing key not loaded yet: no service token can be verified', detail };
                return { ok: true, detail };
            } },
            {
                name: 'fetcher', required: false,
                check: async () => {
                    const q = await read.queue(now());
                    const detail = {
                        enabled: config.worker.enabled, running: scheduler.running(), in_flight: ingest.inflight().length,
                        max_concurrent: config.worker.maxConcurrent, due: q.due, oldest_wait_ms: q.oldest_wait_ms,
                        last_fetch_at: iso(await read.lastFetchAt()),
                    };
                    if (!config.worker.enabled) return { ok: false, error: 'the ingestion worker is off (SOURCES_WORKER=off): nothing is fetched', detail };
                    if (!scheduler.running()) return { ok: false, error: 'the ingestion worker is not running', detail };
                    if (q.oldest_wait_ms > OVERDUE_MS) return { ok: false, error: `the fetch queue is behind: ${q.due} source(s) due, the oldest for ${Math.round(q.oldest_wait_ms / 60000)} min`, detail };
                    return { ok: true, detail };
                },
            },
        ],
        details: async (body) => {
            const dbOk = body.checks.db.status === 'ok';
            let sources = null;
            let overdue = null;
            if (dbOk) {
                sources = {};
                const rows = await registry.all();
                for (const r of rows) {
                    const s = registry.health(r).status;
                    sources[s] = (sources[s] || 0) + 1;
                }
                // This answer is public: a merchant source's key carries the merchant's domain, so it is counted, not named.
                const late = registry.overdueAll(rows);
                const merchant = late.filter((o) => o.key.startsWith('merchant-')).length;
                overdue = { count: late.length, sources: late.filter((o) => !o.key.startsWith('merchant-')).map((o) => `${o.key} (${o.cause})`), merchant };
            }
            return {
                sources,
                overdue,
                runs_in_flight: ingest.inflight().length,
                outbox: dbOk ? await outbox.status() : null,
            };
        },
    });
}

/** Sources gauges on the openvibe-shared/metrics registry. */
function registerSourcesGauges(registry, { db, sources, ingest, outbox, now, terms = null, places = null }) {
    const read = readers(db, { startedAt: now() });
    const seconds = (ms) => (ms == null ? null : ms / 1000);
    registry.gauge({
        name: 'sources_sources', help: 'Registered sources by health status', labelNames: ['status'],
        collect: async () => {
            const n = Object.fromEntries(STATUSES.map((s) => [s, 0]));
            for (const r of await sources.all()) { const s = sources.health(r).status; n[s] = (n[s] || 0) + 1; }
            return Object.entries(n).map(([status, value]) => ({ labels: { status }, value }));
        },
    });
    registry.gauge({
        name: 'sources_overdue', help: 'Enabled fetched sources with no success for three of their own poll intervals',
        collect: async () => sources.overdueAll(await sources.all()).length,
    });
    registry.gauge({
        name: 'sources_items', help: 'Items held, current and removed', labelNames: ['state'],
        collect: async () => Object.entries(await read.items()).map(([state, value]) => ({ labels: { state }, value })),
    });
    registry.gauge({ name: 'sources_fetch_due', help: 'Enabled sources whose next fetch is due now (the fetch queue)', collect: async () => (await read.queue(now())).due });
    registry.gauge({ name: 'sources_fetch_oldest_wait_seconds', help: 'How long the longest-waiting due source has waited', collect: async () => (await read.queue(now())).oldest_wait_ms / 1000 });
    registry.gauge({ name: 'sources_fetch_in_flight', help: 'Fetch runs in progress', collect: () => ingest.inflight().length });
    // Left out until there is a fetch: a timestamp of 0 would read as "1970", not "never".
    registry.gauge({ name: 'sources_last_fetch_timestamp_seconds', help: 'When the last fetch run finished (any outcome), Unix seconds', collect: async () => seconds(await read.lastFetchAt()) });
    registry.gauge({ name: 'sources_last_success_timestamp_seconds', help: 'When a source was last fetched successfully, Unix seconds', collect: async () => seconds(await read.lastSuccessAt()) });
    // Our places index: how many it has and how old it is. Left out until there is one.
    if (places) {
        registry.gauge({ name: 'sources_places', help: 'Places in our own OpenStreetMap index', collect: () => places.status().places });
        registry.gauge({ name: 'sources_places_age_seconds', help: 'How long ago the places index was built', collect: () => places.status().age_seconds });
    }
    // Data sources whose terms changed, cannot be read, or were read half a year ago (server/terms.js): somebody reads them again.
    if (terms) registry.gauge({ name: 'sources_terms_attention', help: 'Outside data sources whose terms need reading again', collect: () => terms.attention() });
    registry.gauge({ name: 'sources_outbox_pending', help: 'Events waiting in the outbox', collect: async () => (await outbox.status()).pending });
}

module.exports = { createSourcesReadiness, registerSourcesGauges, OVERDUE_MS, kept };
