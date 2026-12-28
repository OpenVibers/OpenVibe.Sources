'use strict';
/**
 * Registry and fetch-run API (service tokens, one capability per route).
 *
 *   sources.source.read
 *     GET  /api/v1/sources                    every source with health and staleness, the overdue ones by cause, and
 *                                             `lag`: per source, the 7-day median and 90th percentile of first seen minus
 *                                             published, in seconds (server/lag.js; null with too few timed items)
 *     GET  /api/v1/sources/:key               the source, and its `lag`
 *     GET  /api/v1/sources/:key/watchlist     a sec-submissions source's companies (server/sec-submissions.js): the list a
 *                                             service sent, else the seed, with its origin and date
 *     GET  /api/v1/sources/:key/runs?before=&limit=   fetch runs, newest first
 *     GET  /api/v1/sources/:key/crawl         a crawl source's frontier: pages by state, due, the latest fetches
 *     GET  /api/v1/runs?state=&source=&after=&limit=  fetch runs across sources, oldest first
 *     GET  /api/v1/health                     status counts, every source that is not healthy, the overdue ones by cause
 *   sources.source.manage
 *     POST   /api/v1/sources                  create (disabled unless enabled: true + notes)
 *     PATCH  /api/v1/sources/:key             change fields (enable/disable too)
 *     DELETE /api/v1/sources/:key             only while it has no items
 *     POST   /api/v1/sources/:key/fetch       run now (409 while a run is in flight); a crawl starts and answers 202
 *   sources.source.manage, or sources.watchlist.write (a first-party service acting as itself, auth.js)
 *     PUT    /api/v1/sources/:key/watchlist   replace a sec-submissions source's companies; with only
 *                                             sources.watchlist.write any other key is 403, not 404
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { CAPS } = require('../auth');
const { RegistryError } = require('../registry');
const { SCHEDULED_MIN_SAMPLES } = require('../lag');
const { ListError } = require('../sec-submissions');

const STATES = ['ok', 'not_modified', 'http_error', 'timeout', 'robots_denied', 'parse_error', 'rate_limited', 'disabled'];

function runView(r) {
    const iso = (v) => (v == null ? null : new Date(v).toISOString());
    return {
        id: r.id, source_key: r.source_key, endpoint_url: r.endpoint_url, trigger: r.trigger,
        started_at: iso(r.started_at), finished_at: iso(r.finished_at), state: r.state, http_status: r.http_status,
        error_code: r.error_code, detail: r.detail, bytes: r.bytes, raw_body_hash: r.raw_body_hash, parser_version: r.parser_version,
        items: { seen: r.items_seen, created: r.items_created, updated: r.items_updated, unchanged: r.items_unchanged, skipped: r.items_skipped },
        seq: r.rid,
    };
}

function sourcesRouter({ db, registry, ingest, auth, limits, terms = null, lag = null, log = console }) {
    const router = express.Router();
    // Each guard, then the principal's per-actor limit (api/actor-limits.js), before any work.
    const read = [auth.requireCap(CAPS.read), limits.reads('sources.read')];
    const manage = [auth.requireCap(CAPS.manage), limits.budget('sources.source.manage')];
    const fetchNow = [auth.requireCap(CAPS.manage), limits.budget('sources.source.fetch')];
    const watchlistWrite = [auth.requireCap(CAPS.manage, { serviceOnly: CAPS.watchlist }), limits.budget('sources.watchlist.write')];

    const fail = (res, req, err) => {
        if (err instanceof RegistryError) {
            const status = err.code === 'sources.exists' || err.code === 'sources.has_items' ? 409 : 422;
            return http.sendProblem(res, status, err.code, { detail: err.message, ctx: req.ov });
        }
        throw err;
    };
    // A release clock's lag counts from its first release (server/lag.js).
    const isClock = (row) => registry.fromRow(row).endpoints.some((e) => e && e.resolver === 'release-clock');
    const notFound = (res, req) => http.sendProblem(res, 404, 'sources.not_found', { detail: 'no such source', ctx: req.ov });

    router.get('/api/v1/sources', read, async (req, res) => {
        const rows = await registry.all();
        // Beside each source, not in it (sources.source@1 fixes a source's shape), like overdue: the job's last pass.
        const clocks = new Set(rows.filter(isClock).map((r) => r.key));
        res.json({ sources: rows.map(registry.view), overdue: registry.overdueAll(rows), ...(lag ? { lag: lag.view(rows.map((r) => r.key), clocks) } : {}) });
    });

    router.get('/api/v1/sources/:key', read, async (req, res) => {
        const row = await registry.get(req.params.key);
        if (!row) return notFound(res, req);
        res.json({ source: registry.view(row), ...(lag ? { lag: lag.of(row.key, isClock(row) ? SCHEDULED_MIN_SAMPLES : undefined) } : {}) });
    });

    router.get('/api/v1/sources/:key/runs', read, async (req, res) => {
        if (!await registry.get(req.params.key)) return notFound(res, req);
        const before = /^\d{1,15}$/.test(String(req.query.before || '')) ? Number(req.query.before) : Number.MAX_SAFE_INTEGER;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const rows = await db.prepare('SELECT * FROM fetch_runs WHERE source_key = ? AND rid < ? ORDER BY rid DESC LIMIT ?').all(req.params.key, before, limit);
        res.json({ runs: rows.map(runView), next_before: rows.length === limit ? rows[rows.length - 1].rid : null });
    });

    router.get('/api/v1/sources/:key/crawl', read, async (req, res) => {
        const out = await ingest.crawlStatus(req.params.key);
        if (!out) return notFound(res, req);
        if (out.not_crawl) return http.sendProblem(res, 409, 'sources.not_crawl', { detail: 'only a crawl source has a frontier', ctx: req.ov });
        res.json({ crawl: out });
    });

    router.get('/api/v1/runs', read, async (req, res) => {
        const state = req.query.state ? String(req.query.state) : null;
        if (state && state !== 'failed' && !STATES.includes(state)) return http.sendProblem(res, 400, 'sources.bad_query', { detail: `state must be failed or one of ${STATES.join('|')}`, ctx: req.ov });
        const after = /^\d{1,15}$/.test(String(req.query.after || '')) ? Number(req.query.after) : 0;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        const rows = await db.prepare(`SELECT * FROM fetch_runs WHERE rid > @after AND (@source::text IS NULL OR source_key = @source)
            AND (@state::text IS NULL OR state = @state OR (@state = 'failed' AND state IN ('http_error','timeout','robots_denied','parse_error','rate_limited')))
            ORDER BY rid LIMIT @limit`).all({ after, source: req.query.source ? String(req.query.source) : null, state, limit });
        res.json({ runs: rows.map(runView), next_after: rows.length ? rows[rows.length - 1].rid : after });
    });

    // What we may do with each outside data source, and whose terms need reading again (server/terms.js).
    router.get('/api/v1/data-rights', read, async (req, res) => {
        const list = terms ? await terms.list() : [];
        res.json({ sources: list, attention: list.filter((x) => x.attention.length).map((x) => x.id) });
    });

    router.get('/api/v1/health', read, async (req, res) => {
        const rows = await registry.all();
        const views = rows.map(r => ({ key: r.key, category: r.category, type: r.type, ...registry.health(r) }));
        const counts = {};
        for (const v of views) counts[v.status] = (counts[v.status] || 0) + 1;
        res.json({ counts, attention: views.filter(v => ['failing', 'stale', 'never_fetched'].includes(v.status)), overdue: registry.overdueAll(rows) });
    });

    router.post('/api/v1/sources', manage, async (req, res) => {
        try {
            const row = await registry.create(req.body, req.principal.sub);
            res.status(201).json({ source: registry.view(row) });
        } catch (err) { fail(res, req, err); }
    });

    router.patch('/api/v1/sources/:key', manage, async (req, res) => {
        try {
            const row = await registry.patch(req.params.key, req.body, req.principal.sub);
            if (!row) return notFound(res, req);
            res.json({ source: registry.view(row) });
        } catch (err) { fail(res, req, err); }
    });

    router.delete('/api/v1/sources/:key', manage, async (req, res) => {
        try {
            const ok = await db.tx(async () => {
                const r = await registry.remove(req.params.key);
                if (r) {
                    await db.prepare('DELETE FROM fetch_runs WHERE source_key = ?').run(req.params.key);
                    await db.prepare('DELETE FROM endpoint_state WHERE source_key = ?').run(req.params.key);
                }
                return r;
            });
            if (!ok) return notFound(res, req);
            res.status(204).end();
        } catch (err) { fail(res, req, err); }
    });

    // A source whose endpoint reads SEC submissions has a list of companies; any other source has none (404).
    const watched = async (key) => {
        const row = await registry.get(key);
        return row && registry.fromRow(row).endpoints.some((e) => e.resolver === 'sec-submissions') ? row : null;
    };

    router.get('/api/v1/sources/:key/watchlist', read, async (req, res) => {
        if (!(await watched(req.params.key))) return notFound(res, req);
        res.json({ watchlist: await ingest.secSubmissions.list(req.params.key) });
    });

    // PUT { ciks: [...] }, at most 500, replaces the list (OpenVibe.Trade: watchlists and fresh signals). A token that
    // holds only sources.watchlist.write learns nothing about other keys: 403, as if the route were not there for it.
    router.put('/api/v1/sources/:key/watchlist', watchlistWrite, async (req, res, next) => {
        try {
            if (!(await watched(req.params.key))) {
                if (req.principal.via) return http.sendProblem(res, 403, 'capability.denied', { detail: `${CAPS.watchlist} covers only a sec-submissions source's list`, ctx: req.ov });
                return notFound(res, req);
            }
            const out = await ingest.secSubmissions.putList(req.params.key, req.body, req.principal.sub);
            log.log(`[sources] watchlist ${req.params.key}: ${out.ciks.length} companies set by ${req.principal.sub} (${req.principal.via || CAPS.manage})`);
            res.json({ watchlist: out });
        } catch (err) {
            if (err instanceof ListError) return http.sendProblem(res, 422, 'sources.bad_watchlist', { detail: err.message, ctx: req.ov });
            next(err);
        }
    });

    router.post('/api/v1/sources/:key/fetch', fetchNow, async (req, res, next) => {
        try {
            const row = await registry.get(req.params.key);
            if (row && row.type === 'crawl') {
                // A crawl run takes minutes: it starts now and its pages show up in /runs and /crawl as they are fetched.
                if (ingest.inflight().includes(row.key)) return http.sendProblem(res, 409, 'sources.fetch_in_flight', { detail: 'a run of this source is in flight', ctx: req.ov });
                ingest.run(row.key, { trigger: 'manual' }).catch(err => console.error(`[sources] crawl ${row.key}: ${err.stack || err}`));
                return res.status(202).json({ started: true, source_key: row.key });
            }
            const out = await ingest.run(req.params.key, { trigger: 'manual' });
            if (!out) return notFound(res, req);
            if (out.manual) return http.sendProblem(res, 409, 'sources.manual_source', { detail: 'a manual source is not fetched; add items with POST /api/v1/sources/:key/items', ctx: req.ov });
            if (out.busy) return http.sendProblem(res, 409, 'sources.fetch_in_flight', { detail: 'a run of this source is in flight', ctx: req.ov });
            res.json({ runs: out.runs.map(r => runView({ ...r, rid: null })) });
        } catch (err) { next(err); }
    });

    return router;
}

module.exports = { sourcesRouter, runView };
