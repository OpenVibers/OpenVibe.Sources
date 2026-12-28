'use strict';
/**
 * Ingestion runs: one source at a time (never two runs of the same source in flight), each
 * endpoint fetched in order, every attempt recorded as a fetch_runs row with an explicit state:
 *
 *   ok             fetched and parsed; items created/updated/unchanged
 *   not_modified   304 to a conditional GET (ETag / Last-Modified from the last good parse)
 *   http_error     any other status, or a refused/failed connection, oversize body, bad redirect
 *   timeout        no complete response within SOURCES_FETCH_TIMEOUT_MS
 *   robots_denied  robots.txt disallows the URL (or a redirect target), or is unreachable
 *   parse_error    the body is not what the adapter reads
 *   rate_limited   the source's rate limit or a Retry-After has not elapsed (nothing requested),
 *                  or the site answered 429
 *   disabled       the source is disabled, or its credential variable is not set
 *
 * A failed run never creates or modifies an item: only the `ok` path calls items.ingest(), in the
 * same transaction as its run row. Validators (ETag/Last-Modified) are stored only after a good
 * parse, so a body that failed to parse is fetched and parsed again next time, not skipped as 304.
 *
 * A source with retire_after_sec (jobs, listings) retires what its feed stopped showing: after a run
 * in which every endpoint answered (ok or 304) and none failed, its items not seen for that long are
 * removed as gone_from_source. A 304 counts as seeing again what the endpoint listed at its last good parse (endpoint_items,
 * per endpoint: two feeds may list the same job); a run the site cut short (a GitHub search refused part way) or the
 * source's max_items cut short did not see everything and retires nothing, nor do the 304s that follow such a parse
 * (they still refresh what that parse listed).
 * When the setting is switched on for a source that had it off, nothing is retired until every endpoint has been parsed
 * again in full (for GitHub: every query of the plan answered), and then with the hour's sampling allowance until a
 * retirement a window and an hour past the switch has run (RETIRE_BASELINE, server/items.js).
 *
 * A crawl source (type crawl) walks its site's frontier instead of a list of endpoints (server/crawl.js): one fetch_runs
 * row per page, a page's own failure stays the page's, and the source fails only when the site does. While pages are
 * still due after a run, the next one comes sooner (SOURCES_CRAWL_SOON_MS) than poll_interval_sec.
 */
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { ADAPTERS, RESOLVERS } = require('./adapters');
const offDelta = require('./adapters/off-delta');
const releaseClock = require('./adapters/release-clock');
const githubAdapter = require('./adapters/github');
const { createGithub } = require('./github');
const { createSecSubmissions, PARSER_VERSION: SEC_SUBMISSIONS_PARSER } = require('./sec-submissions');
const extract = require('./adapters/extract');
const { createCrawler } = require('./crawl');
const { RETIRE_BASELINE, RETIRE_BATCH, SEEN_STEP_MS } = require('./items');
const { sha256, decodeBody, ParseError } = require('./adapters/util');

// How long a refusal without Retry-After (a 429, or a 403 on a feed or API endpoint) holds a source back.
const REFUSED_WAIT_MS = 10 * 60 * 1000;

const FAILURE_STATES = new Set(['http_error', 'timeout', 'robots_denied', 'parse_error', 'rate_limited']);

function retryAfterMs(value, now) {
    if (value == null) return null;
    const s = String(value).trim();
    if (/^\d{1,7}$/.test(s)) return Number(s) * 1000;
    const t = Date.parse(s);
    return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

function createIngest({ db, config, registry, items, robots, fetcher, spacer, emitEvent, now = () => Date.now(), log = console, outbox = null }) {
    const inflight = new Set();
    const { space, setCrawlDelay } = spacer;
    const github = createGithub({ config, fetcher, robots, spacer, now, log });
    const secSubmissions = createSecSubmissions({ db, items, fetcher, robots, spacer, now, log });
    let stopping = false;

    const st = {
        insertRun: db.prepare(`INSERT INTO fetch_runs (id, source_key, endpoint_url, trigger, started_at, finished_at, state, http_status,
            error_code, detail, bytes, raw_body_hash, parser_version, items_seen, items_created, items_updated, items_unchanged, items_skipped)
            VALUES (@id, @source_key, @endpoint_url, @trigger, @started_at, @finished_at, @state, @http_status, @error_code, @detail, @bytes,
            @raw_body_hash, @parser_version, @items_seen, @items_created, @items_updated, @items_unchanged, @items_skipped)`),
        endpoint: db.prepare('SELECT * FROM endpoint_state WHERE source_key = ? AND url = ?'),
        saveValidators: db.prepare(`INSERT INTO endpoint_state (source_key, url, etag, last_modified, last_status, last_fetch_at) VALUES (@k, @u, @etag, @lm, @status, @at)
            ON CONFLICT(source_key, url) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified, last_status = excluded.last_status, last_fetch_at = excluded.last_fetch_at`),
        touchEndpoint: db.prepare(`INSERT INTO endpoint_state (source_key, url, last_status, last_fetch_at) VALUES (@k, @u, @status, @at)
            ON CONFLICT(source_key, url) DO UPDATE SET last_status = excluded.last_status, last_fetch_at = excluded.last_fetch_at`),
        requested: db.prepare('UPDATE sources SET last_request_at = ? WHERE key = ?'),
        stateGet: db.prepare('SELECT value FROM source_state WHERE source_key = ? AND name = ?'),
        stateSet: db.prepare(`INSERT INTO source_state (source_key, name, value, updated_at) VALUES (@k, @n, @v, @at)
            ON CONFLICT(source_key, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
        stateDrop: db.prepare('DELETE FROM source_state WHERE source_key = ? AND name = ?'),
        dropValidators: db.prepare('UPDATE endpoint_state SET etag = NULL, last_modified = NULL WHERE source_key = ? AND url = ?'),
        markListed: db.prepare('UPDATE endpoint_state SET members_run_id = @run, members_complete = @complete WHERE source_key = @k AND url = @u'),
        lastOk: db.prepare(`SELECT id FROM fetch_runs WHERE source_key = ? AND endpoint_url = ? AND state = 'ok' ORDER BY rid DESC LIMIT 1`),
        due: db.prepare('UPDATE sources SET next_due_at = ? WHERE key = ?'),
        finish: db.prepare(`UPDATE sources SET last_run_at = @at, last_state = @state, consecutive_failures = @failures,
            last_success_at = COALESCE(@success_at, last_success_at), next_due_at = @next_due, not_before = @not_before WHERE key = @key`),
    };

    // ── Run rows ─────────────────────────────────────────────

    function baseRun(source, endpointUrl, trigger, startedAt) {
        return {
            id: `frn_${ids.ulid(startedAt)}`, source_key: source.key, endpoint_url: endpointUrl, trigger,
            started_at: startedAt, finished_at: now(), state: null, http_status: null, error_code: null, detail: null,
            bytes: null, raw_body_hash: null, parser_version: null,
            items_seen: 0, items_created: 0, items_updated: 0, items_unchanged: 0, items_skipped: 0,
        };
    }

    // An endpoint may carry a provider credential in its query string (?api_key=…). Events travel to
    // other services and their logs, so the event names the endpoint with such values redacted.
    const SECRET_PARAM = /^(api[_-]?key|apikey|key|token|access[_-]?token|auth|secret|client[_-]?secret|password|passwd|sig|signature)$/i;
    function redactedUrl(u) {
        try {
            const url = new URL(u);
            for (const k of [...url.searchParams.keys()]) if (SECRET_PARAM.test(k)) url.searchParams.set(k, 'redacted');
            return url.href;
        } catch { return null; }
    }

    async function failedEvent(source, run, failures) {
        await emitEvent({
            event_type: 'sources.fetch.failed',
            subject: { type: 'source', id: source.key },
            payload: {
                source_key: source.key, category: source.category, run_id: run.id, endpoint_url: redactedUrl(run.endpoint_url),
                state: run.state, error_code: run.error_code, http_status: run.http_status, consecutive_failures: failures,
            },
        });
    }

    /** Record a run that changed no item (every non-ok outcome, and 304). */
    async function recordNoItems(source, run, { countsAsFailure, failures }) {
        await db.tx(async () => {
            await st.insertRun.run(run);
            if (run.endpoint_url && run.http_status != null) await st.touchEndpoint.run({ k: source.key, u: run.endpoint_url, status: run.http_status, at: run.finished_at });
            if (countsAsFailure) await failedEvent(source, run, failures);
        });
        return run;
    }

    // ── One endpoint ─────────────────────────────────────────

    async function fetchEndpoint(source, endpoint, trigger) {
        const adapter = ADAPTERS[source.type];
        const startedAt = now();
        const run = baseRun(source, endpoint.url, trigger, startedAt);
        const target = new URL(endpoint.url);
        const host = target.host;

        // credential by variable name, read now, never stored
        const headers = { Accept: adapter.accept };
        // An api endpoint may name the Content-Type its GET carries (adapters/api.js `request_content_type`).
        if (endpoint.request_content_type) headers['Content-Type'] = endpoint.request_content_type;
        const sensitive = [];
        let requestUrl = target;
        if (source.auth.mode !== 'none') {
            const secret = config.secrets[source.auth.env];
            if (!secret) {
                Object.assign(run, { state: 'disabled', error_code: 'credential_missing', detail: `environment variable ${source.auth.env} is not set`, finished_at: now() });
                return { run, failed: false };
            }
            if (source.auth.mode === 'bearer') { headers.Authorization = `Bearer ${secret}`; sensitive.push('Authorization'); }
            if (source.auth.mode === 'header') { headers[source.auth.header] = secret; sensitive.push(source.auth.header); }
            if (source.auth.mode === 'query') { requestUrl = new URL(target); requestUrl.searchParams.set(source.auth.param, secret); }
        }

        // robots.txt for the endpoint's origin (a robots fetch is a request to the host too)
        const verdict = await robots.check(target.toString());
        setCrawlDelay(host, verdict.crawlDelaySec);
        if (!verdict.allowed) {
            if (verdict.refusedCode) Object.assign(run, { state: 'http_error', error_code: verdict.refusedCode, detail: `${host} is not fetchable (${verdict.refusedCode})`, finished_at: now() });
            else Object.assign(run, { state: 'robots_denied', error_code: 'robots', detail: verdict.reason, finished_at: now() });
            return { run, failed: true };
        }

        const validators = await st.endpoint.get(source.key, endpoint.url) || {};
        await space(host, source.min_interval_ms);
        await st.requested.run(now(), source.key);
        let res;
        try {
            res = await fetcher.fetchUrl(requestUrl.toString(), {
                headers,
                etag: validators.etag || null,
                lastModified: validators.last_modified || null,
                sensitiveHeaders: sensitive,
                // an api endpoint may set its own body cap (adapters/api.js `max_bytes`)
                capBytes: endpoint.max_bytes || undefined,
                // and its own deadline (`timeout_ms`)
                timeoutMs: endpoint.timeout_ms || undefined,
                // every redirect hop is checked against its own origin's robots.txt and, on a new
                // host, spaced like any other request to that host
                beforeHop: async (next) => {
                    const v = await robots.check(next.toString());
                    if (!v.allowed) return { refuse: v.reason };
                    if (next.host !== host) {
                        setCrawlDelay(next.host, v.crawlDelaySec);
                        await space(next.host, source.min_interval_ms);
                    }
                    return null;
                },
            });
        } catch (err) {
            const state = err.code === 'timeout' ? 'timeout' : err.code === 'hop_refused' ? 'robots_denied' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            return { run, failed: true };
        }
        run.http_status = res.status;
        run.bytes = res.bytes != null ? res.bytes : null;
        run.finished_at = now();

        if (res.status === 304) {
            Object.assign(run, { state: 'not_modified' });
            if (source.retire_after_sec) {
                // The 304 refreshes what the endpoint listed at its last good parse (endpoint_items), when that listing is
                // that parse's. A parse cut short by max_items did not list everything the feed shows, so neither does its
                // 304: the run is partial and retires nothing; the jobs that parse did list are still seen, and refreshed, or a
                // later complete parse that drops one would retire it by a stamp from before this confirmation. A last parse
                // with no listing (made before listings were kept, or while the source did not retire) cannot say what it
                // saw: partial too, nothing is refreshed, and its validators go, so the next pass parses in full and records one.
                const last = await st.lastOk.get(source.key, endpoint.url);
                const listed = Boolean(last) && validators.members_run_id === last.id;
                if (!listed) {
                    await st.dropValidators.run(source.key, endpoint.url);
                    return { run, failed: false, success: true, partial: true };
                }
                await items.seenListed(source, endpoint.url, run.finished_at);
                if (!validators.members_complete) return { run, failed: false, success: true, partial: true };
            }
            return { run, failed: false, success: true };
        }
        if (res.status === 429) {
            const wait = Math.min(retryAfterMs(res.headers['retry-after'], now()) ?? REFUSED_WAIT_MS, 24 * 3600 * 1000);
            Object.assign(run, { state: 'rate_limited', error_code: 'upstream_429', detail: `the site asked us to wait ${Math.round(wait / 1000)} s` });
            return { run, failed: true, notBefore: now() + wait };
        }
        if (res.status !== 200 && res.status !== 203) {
            // A 403 is how SEC.gov refuses a requester over its fair-access rate, for 10 minutes: a source polled more
            // often than that waits it out instead of asking again at its next poll (Retry-After, when sent, decides).
            const wait = res.status === 503 ? retryAfterMs(res.headers['retry-after'], now())
                : res.status === 403 ? retryAfterMs(res.headers['retry-after'], now()) ?? REFUSED_WAIT_MS : null;
            Object.assign(run, { state: 'http_error', error_code: `http_${res.status}`, detail: `HTTP ${res.status}` });
            return { run, failed: true, notBefore: wait != null ? now() + Math.min(wait, 24 * 3600 * 1000) : null };
        }

        run.raw_body_hash = sha256(res.body);
        run.parser_version = adapter.version;
        let parsed;
        try {
            const text = decodeBody(res.body, res.headers['content-type']);
            parsed = adapter.parse(text, { url: res.finalUrl, endpoint, summaryMax: config.items.summaryMax, maxItems: source.max_items });
            // An endpoint that reads facts out of its items' prose keeps only the items that state them (adapters/extract.js).
            if (endpoint.extract) {
                const x = extract.apply(parsed.items, endpoint.extract);
                parsed = { ...parsed, items: x.items, skipped: parsed.skipped + x.skipped };
            }
        } catch (err) {
            Object.assign(run, { state: 'parse_error', error_code: err.code === 'parse_error' ? 'unreadable' : 'adapter_error', detail: String(err.message).slice(0, 500) });
            if (err.code !== 'parse_error') log.error(`[ingest] ${source.key}: adapter crashed: ${err.stack || err}`);
            return { run, failed: true };
        }

        // The only path that touches items: the run row, items, validators and events commit together. A source that retires
        // also keeps what the endpoint listed, for its 304s (endpoint_items).
        const members = source.retire_after_sec ? [] : null;
        await db.tx(async () => {
            const counts = await items.ingest(source, parsed.items, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: adapter.version, retrievedAt: run.finished_at, members,
            });
            Object.assign(run, {
                state: 'ok', items_seen: parsed.items.length, items_created: counts.created, items_updated: counts.updated,
                items_unchanged: counts.unchanged, items_skipped: parsed.skipped + counts.skipped,
            });
            await st.insertRun.run(run);
            await st.saveValidators.run({
                k: source.key, u: endpoint.url, etag: res.headers.etag || null, lm: res.headers['last-modified'] || null,
                status: res.status, at: run.finished_at,
            });
            if (members) {
                await items.recordListed(source, endpoint.url, members);
                await st.markListed.run({ run: run.id, complete: !parsed.truncated, k: source.key, u: endpoint.url });
            }
        });
        // A parse the source's max_items cut short did not list everything the endpoint shows: an item past the cap was not
        // seen, not gone, so the run is partial (no retirement, no baseline credit).
        return { run, failed: false, success: true, recorded: true, partial: Boolean(parsed.truncated) };
    }

    /**
     * A bulk dataset file: one streamed GET, parsed row by row. The stream is stopped at the row limit, so a
     * multi-GB file is never downloaded whole and never held in memory; the endpoint's max_bytes is the cap.
     */
    async function fetchBulkEndpoint(source, endpoint, trigger) {
        const adapter = ADAPTERS.bulk;
        const startedAt = now();
        const run = baseRun(source, endpoint.url, trigger, startedAt);
        const target = new URL(endpoint.url);
        const host = target.host;

        const headers = { Accept: adapter.accept };
        const sensitive = [];
        let requestUrl = target;
        if (source.auth.mode !== 'none') {
            const secret = config.secrets[source.auth.env];
            if (!secret) {
                Object.assign(run, { state: 'disabled', error_code: 'credential_missing', detail: `environment variable ${source.auth.env} is not set`, finished_at: now() });
                return { run, failed: false };
            }
            if (source.auth.mode === 'bearer') { headers.Authorization = `Bearer ${secret}`; sensitive.push('Authorization'); }
            if (source.auth.mode === 'header') { headers[source.auth.header] = secret; sensitive.push(source.auth.header); }
            if (source.auth.mode === 'query') { requestUrl = new URL(target); requestUrl.searchParams.set(source.auth.param, secret); }
        }

        const verdict = await robots.check(target.toString());
        setCrawlDelay(host, verdict.crawlDelaySec);
        if (!verdict.allowed) {
            if (verdict.refusedCode) Object.assign(run, { state: 'http_error', error_code: verdict.refusedCode, detail: `${host} is not fetchable (${verdict.refusedCode})`, finished_at: now() });
            else Object.assign(run, { state: 'robots_denied', error_code: 'robots', detail: verdict.reason, finished_at: now() });
            return { run, failed: true };
        }

        await space(host, source.min_interval_ms);
        await st.requested.run(now(), source.key);
        const parser = adapter.createParser({ endpoint, url: endpoint.url, maxItems: source.max_items, summaryMax: config.items.summaryMax });
        const hash = crypto.createHash('sha256');
        let res;
        try {
            res = await fetcher.streamUrl(requestUrl.toString(), {
                headers,
                capBytes: endpoint.max_bytes || config.fetch.maxBytes,
                timeoutMs: endpoint.timeout_ms || undefined,
                beforeHop: async (next) => {
                    const v = await robots.check(next.toString());
                    if (!v.allowed) return { refuse: v.reason };
                    if (next.host !== host) {
                        setCrawlDelay(next.host, v.crawlDelaySec);
                        await space(next.host, source.min_interval_ms);
                    }
                    return null;
                },
            }, (chunk) => { hash.update(chunk); return parser.write(chunk); });
        } catch (err) {
            const state = err.code === 'timeout' ? 'timeout' : err.code === 'hop_refused' ? 'robots_denied'
                : err.code === 'parse_error' ? 'parse_error' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            return { run, failed: true };
        }
        run.http_status = res.status;
        run.bytes = res.bytes != null ? res.bytes : null;
        run.finished_at = now();

        if (res.status === 429) {
            const wait = Math.min(retryAfterMs(res.headers['retry-after'], now()) ?? 10 * 60 * 1000, 24 * 3600 * 1000);
            Object.assign(run, { state: 'rate_limited', error_code: 'upstream_429', detail: `the site asked us to wait ${Math.round(wait / 1000)} s` });
            return { run, failed: true, notBefore: now() + wait };
        }
        if (res.status !== 200 && res.status !== 203) {
            const wait = res.status === 503 ? retryAfterMs(res.headers['retry-after'], now()) : null;
            Object.assign(run, { state: 'http_error', error_code: `http_${res.status}`, detail: `HTTP ${res.status}` });
            return { run, failed: true, notBefore: wait != null ? now() + Math.min(wait, 24 * 3600 * 1000) : null };
        }

        let parsed;
        try {
            parsed = parser.end();
        } catch (err) {
            Object.assign(run, { state: 'parse_error', error_code: err.code === 'parse_error' ? 'unreadable' : 'adapter_error', detail: String(err.message).slice(0, 500) });
            return { run, failed: true };
        }
        run.raw_body_hash = hash.digest('hex');
        run.parser_version = adapter.version;
        await db.tx(async () => {
            const counts = await items.ingest(source, parsed.items, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: adapter.version, retrievedAt: run.finished_at,
            });
            Object.assign(run, {
                state: 'ok', items_seen: parsed.items.length, items_created: counts.created, items_updated: counts.updated,
                items_unchanged: counts.unchanged, items_skipped: parsed.skipped + counts.skipped,
            });
            await st.insertRun.run(run);
            await st.saveValidators.run({
                k: source.key, u: endpoint.url, etag: res.headers.etag || null, lm: res.headers['last-modified'] || null,
                status: res.status, at: run.finished_at,
            });
        });
        return { run, failed: false, success: true, recorded: true };
    }

    /**
     * An api endpoint with a resolver (HN Who is hiring): a few JSON documents walked by server/adapters/hn.js.
     * Every URL is checked against robots and must be a .json path; the resolver returns the same shape a parser does.
     */
    async function fetchResolverEndpoint(source, endpoint, trigger) {
        const adapter = ADAPTERS.api;
        const { resolve, version: resolverVersion } = RESOLVERS[endpoint.resolver];
        const startedAt = now();
        const run = baseRun(source, endpoint.url, trigger, startedAt);
        const target = new URL(endpoint.url);
        const host = target.host;

        const headers = { Accept: 'application/json' };
        const sensitive = [];
        let requestUrl = target;
        if (source.auth.mode !== 'none') {
            const secret = config.secrets[source.auth.env];
            if (!secret) {
                Object.assign(run, { state: 'disabled', error_code: 'credential_missing', detail: `environment variable ${source.auth.env} is not set`, finished_at: now() });
                return { run, failed: false };
            }
            if (source.auth.mode === 'bearer') { headers.Authorization = `Bearer ${secret}`; sensitive.push('Authorization'); }
            if (source.auth.mode === 'header') { headers[source.auth.header] = secret; sensitive.push(source.auth.header); }
            if (source.auth.mode === 'query') { requestUrl = new URL(target); requestUrl.searchParams.set(source.auth.param, secret); }
        }

        const hash = crypto.createHash('sha256');
        let bytes = 0;
        let lastStatus = null;
        const getJson = async (url, cap) => {
            const verdict = await robots.check(url);
            if (!verdict.allowed) throw Object.assign(new Error(verdict.reason || 'robots.txt disallows this URL'), { code: 'robots_denied' });
            const r = await fetcher.fetchUrl(url, {
                headers,
                capBytes: Math.min(Number(cap) || 1048576, 32 * 1024 * 1024),
                timeoutMs: endpoint.timeout_ms || undefined,
                sensitiveHeaders: sensitive,
                beforeHop: async (next) => {
                    const v = await robots.check(next.toString());
                    return v.allowed ? null : { refuse: v.reason };
                },
            });
            lastStatus = r.status;
            run.http_status = r.status;
            if (r.status === 429) throw Object.assign(new Error('the Hacker News API answered 429'), { code: 'rate_limited' });
            if (r.status !== 200 && r.status !== 203) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { code: 'http_error' });
            bytes += r.bytes || 0;
            hash.update(r.body || Buffer.alloc(0));
            try { return JSON.parse(decodeBody(r.body, r.headers['content-type'])); } catch { throw new ParseError('the Hacker News API answered non-JSON'); }
        };

        await space(host, source.min_interval_ms);
        await st.requested.run(now(), source.key);
        let parsed;
        try {
            parsed = await resolve({ endpoint, getJson, maxItems: source.max_items, summaryMax: config.items.summaryMax, cap: endpoint.max_bytes || 1048576 });
        } catch (err) {
            const state = err.code === 'robots_denied' ? 'robots_denied' : err.code === 'rate_limited' ? 'rate_limited'
                : err.code === 'parse_error' ? 'parse_error' : err.code === 'timeout' ? 'timeout' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            if (err.code !== 'parse_error') log.error(`[ingest] ${source.key}: resolver failed: ${err.stack || err}`);
            return { run, failed: true };
        }
        run.http_status = lastStatus;
        run.bytes = bytes;
        run.finished_at = now();
        run.raw_body_hash = hash.digest('hex');
        run.parser_version = resolverVersion;
        await db.tx(async () => {
            const counts = await items.ingest(source, parsed.items, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: resolverVersion, retrievedAt: run.finished_at,
            });
            Object.assign(run, {
                state: 'ok', items_seen: parsed.items.length, items_created: counts.created, items_updated: counts.updated,
                items_unchanged: counts.unchanged, items_skipped: parsed.skipped + counts.skipped,
            });
            await st.insertRun.run(run);
            await st.saveValidators.run({ k: source.key, u: endpoint.url, etag: null, lm: null, status: lastStatus, at: run.finished_at });
        });
        // Cut short by max_items: as for a feed, the comments past the cap were not seen (fetchEndpoint).
        return { run, failed: false, success: true, recorded: true, partial: Boolean(parsed.truncated) };
    }

    /**
     * A release-clock endpoint (server/adapters/release-clock.js): the resolver asks for pages, each one through robots,
     * the host's limiter and a conditional GET, keeps its plan in source_state and names when it wants the next run. A
     * run that asks nothing (another series is due) records nothing. A 403 or a 429 stops the round and holds the source
     * back 10 minutes, twice that after a second refusal in a row, and so on (Retry-After, when longer, decides).
     */
    async function fetchClockEndpoint(source, endpoint, trigger, failures) {
        const run = baseRun(source, endpoint.url, trigger, now());
        const name = `clock:${endpoint.url}`;
        let saved = null;
        try { saved = JSON.parse((await st.stateGet.get(source.key, name))?.value || 'null'); } catch { saved = null; }
        const hash = crypto.createHash('sha256');
        const validators = [];
        run.bytes = 0;
        const getPage = async (url, { missingOk = false } = {}) => {
            const host = new URL(url).host;
            const verdict = await robots.check(url);
            if (!verdict.allowed) throw Object.assign(new Error(verdict.reason || 'robots.txt disallows this URL'), { code: 'robots_denied' });
            setCrawlDelay(host, verdict.crawlDelaySec);
            const v = await st.endpoint.get(source.key, url) || {};
            await space(host, source.min_interval_ms);
            await st.requested.run(now(), source.key);
            const r = await fetcher.fetchUrl(url, {
                headers: { Accept: ADAPTERS.jsonld.accept }, etag: v.etag || null, lastModified: v.last_modified || null,
                capBytes: endpoint.max_bytes || undefined, timeoutMs: endpoint.timeout_ms || undefined,
                beforeHop: async (next) => {
                    const h = await robots.check(next.toString());
                    return h.allowed && next.host === host ? null : { refuse: h.reason || `a redirect away from ${host}` };
                },
            });
            run.http_status = r.status;
            if (r.status === 403 || r.status === 429) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { code: 'refused', status: r.status, retryAfter: r.headers['retry-after'] });
            if (r.status === 304 || (missingOk && (r.status === 404 || r.status === 410))) return { status: r.status };
            if (r.status !== 200 && r.status !== 203) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { code: 'http_error' });
            run.bytes += r.bytes || 0;
            hash.update(r.body || Buffer.alloc(0));
            validators.push({ k: source.key, u: url, etag: r.headers.etag || null, lm: r.headers['last-modified'] || null, status: r.status, at: now() });
            return { status: r.status, text: decodeBody(r.body, r.headers['content-type']) };
        };
        let parsed;
        try {
            parsed = await releaseClock.resolve({ endpoint, getPage, state: saved, now });
        } catch (err) {
            if (err.code === 'refused') {
                const wait = Math.min(Math.max(retryAfterMs(err.retryAfter, now()) ?? 0, REFUSED_WAIT_MS * 2 ** Math.min(failures, 8)), 24 * 3600 * 1000);
                Object.assign(run, { state: err.status === 429 ? 'rate_limited' : 'http_error', error_code: err.status === 429 ? 'upstream_429' : 'http_403',
                    detail: `${err.message}: the round stops, next request in ${Math.round(wait / 1000)} s`, finished_at: now() });
                return { run, failed: true, stop: true, notBefore: now() + wait };
            }
            const state = err.code === 'robots_denied' || err.code === 'hop_refused' ? 'robots_denied' : err.code === 'parse_error' ? 'parse_error' : err.code === 'timeout' ? 'timeout' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            return { run, failed: true };
        }
        if (parsed.idle) return { idle: true, nextDueAt: parsed.nextDueAt };
        Object.assign(run, { finished_at: now(), raw_body_hash: hash.digest('hex'), parser_version: releaseClock.PARSER_VERSION, detail: parsed.meta.refused ? parsed.meta.refused.slice(0, 500) : null });
        await db.tx(async () => {
            const counts = await items.ingest(source, parsed.items, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: releaseClock.PARSER_VERSION, retrievedAt: run.finished_at,
            });
            Object.assign(run, { state: 'ok', items_seen: parsed.items.length, items_created: counts.created, items_updated: counts.updated, items_unchanged: counts.unchanged, items_skipped: counts.skipped });
            await st.insertRun.run(run);
            for (const v of validators) await st.saveValidators.run(v);
            await st.stateSet.run({ k: source.key, n: name, v: JSON.stringify(parsed.state), at: run.finished_at });
        });
        return { run, failed: false, success: true, recorded: true, nextDueAt: parsed.nextDueAt };
    }

    /**
     * A GitHub source: one share of the search plan per run through server/github.js. The cursor is kept
     * in source_state, so a run with no token (10 searches a minute) never tries the whole plan at once.
     * Star counts go to github_stars in the same transaction as the items and the run row. The cursor also keeps, per query of
     * the plan, when it was last answered in full (`answered_at`), so retirement can tell whether every query has been asked
     * again within its window (fetchEndpoints).
     */
    async function fetchGithubEndpoint(source, endpoint, trigger) {
        const startedAt = now();
        const run = baseRun(source, endpoint.url, trigger, startedAt);
        let cursor = {};
        try {
            const saved = await st.stateGet.get(source.key, githubAdapter.STATE_NAME);
            if (saved && saved.value) cursor = JSON.parse(saved.value);
        } catch { cursor = {}; }
        const budget = github.hasToken() ? 20 : 8;
        let out;
        try {
            out = await github.fetchQueries({
                source, cursor, budget,
                beforeRequest: async () => { await st.requested.run(now(), source.key); },
            });
        } catch (err) {
            const state = err.code === 'rate_limited' ? 'rate_limited'
                : err.code === 'robots_denied' ? 'robots_denied'
                : err.code === 'parse_error' ? 'parse_error'
                : err.code === 'timeout' ? 'timeout' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            return { run, failed: true, notBefore: err.code === 'rate_limited' ? now() + (err.retryAfterMs || 60000) : null };
        }
        Object.assign(run, {
            http_status: out.lastStatus, bytes: out.bytes, finished_at: now(),
            raw_body_hash: out.rawBodyHash, parser_version: githubAdapter.PARSER_VERSION,
        });
        const answered = Array.isArray(out.answered) ? out.answered : [];
        const plan = Array.isArray(out.plan) ? out.plan : [];
        const was = cursor && cursor.answered_at && typeof cursor.answered_at === 'object' ? cursor.answered_at : {};
        const answeredAt = {};
        for (const k of plan) {
            if (answered.includes(k)) answeredAt[k] = run.finished_at;
            else if (Number.isFinite(was[k])) answeredAt[k] = was[k];
        }
        await db.tx(async () => {
            const counts = await items.ingest(source, out.items, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: githubAdapter.PARSER_VERSION, retrievedAt: run.finished_at,
            });
            Object.assign(run, {
                state: 'ok', items_seen: out.items.length, items_created: counts.created, items_updated: counts.updated,
                items_unchanged: counts.unchanged, items_skipped: counts.skipped,
            });
            await githubAdapter.recordStars(db, source.key, out.stars, run.finished_at);
            await st.insertRun.run(run);
            await st.stateSet.run({ k: source.key, n: githubAdapter.STATE_NAME, v: JSON.stringify({ next: out.next, queries: out.queries, at: run.finished_at, answered_at: answeredAt }), at: run.finished_at });
            await st.saveValidators.run({ k: source.key, u: endpoint.url, etag: null, lm: null, status: out.lastStatus, at: run.finished_at });
        });
        // A run asks a share of the plan, and a refusal or an answer GitHub marks incomplete can cut that share short: what it
        // lists is the answered queries' repositories, not everything the endpoint lists. `partial` keeps such a run from
        // releasing retirement; `queries` lets the retirement baseline count the plan across runs, and `answered_at` lets
        // retirement require every query to have been answered in full within the window (fetchEndpoints).
        return {
            run, failed: false, success: true, recorded: true, notBefore: out.notBefore, partial: Boolean(out.limited) || out.incomplete > 0,
            queries: { answered, plan, answered_at: answeredAt },
        };
    }

    /**
     * The watched companies' SEC submissions (server/sec-submissions.js): one round over the list is one run row. Its items
     * are committed company by company as the round goes, each under this run's id; the row is written when the round ends.
     */
    async function fetchSecSubmissionsEndpoint(source, endpoint, trigger, failures) {
        const run = baseRun(source, endpoint.url, trigger, now());
        const out = await secSubmissions.round(source, endpoint, {
            runId: run.id, failures, stopping: () => stopping,
            beforeRequest: async () => { await st.requested.run(now(), source.key); },
        });
        const c = out.counts;
        Object.assign(run, {
            state: out.state, http_status: out.http_status ?? null, error_code: out.error_code || null, detail: out.detail || null,
            bytes: out.bytes ?? null, raw_body_hash: out.raw_body_hash || null, parser_version: SEC_SUBMISSIONS_PARSER, finished_at: now(),
            items_seen: c.seen || 0, items_created: c.created || 0, items_updated: c.updated || 0, items_unchanged: c.unchanged || 0, items_skipped: c.skipped || 0,
        });
        const failed = out.state !== 'ok';
        if (failed) return { run, failed, notBefore: out.notBefore || null };
        await db.tx(async () => { await st.insertRun.run(run); });
        return { run, failed: false, success: true, recorded: true };
    }

    /**
     * A bulk source with `resolver: "off-delta"`: read a text index, then only the delta parts not finished yet.
     * The full export is one gzip stream and cannot be resumed, so the first run starts at the oldest part in the
     * index. A run reads up to its row limit across parts; a part stopped by the limit keeps its row offset in
     * source_state, and the next run streams that part again only to skip those rows, then continues.
     */
    async function fetchOffDeltaEndpoint(source, endpoint, trigger) {
        const adapter = ADAPTERS.bulk;
        const startedAt = now();
        const run = baseRun(source, endpoint.url, trigger, startedAt);
        const target = new URL(endpoint.url);
        const host = target.host;

        const headers = { Accept: 'text/plain' };
        const sensitive = [];
        let requestUrl = target;
        if (source.auth.mode !== 'none') {
            const secret = config.secrets[source.auth.env];
            if (!secret) {
                Object.assign(run, { state: 'disabled', error_code: 'credential_missing', detail: `environment variable ${source.auth.env} is not set`, finished_at: now() });
                return { run, failed: false };
            }
            if (source.auth.mode === 'bearer') { headers.Authorization = `Bearer ${secret}`; sensitive.push('Authorization'); }
            if (source.auth.mode === 'header') { headers[source.auth.header] = secret; sensitive.push(source.auth.header); }
            if (source.auth.mode === 'query') { requestUrl = new URL(target); requestUrl.searchParams.set(source.auth.param, secret); }
        }

        const verdict = await robots.check(target.toString());
        setCrawlDelay(host, verdict.crawlDelaySec);
        if (!verdict.allowed) {
            if (verdict.refusedCode) Object.assign(run, { state: 'http_error', error_code: verdict.refusedCode, detail: `${host} is not fetchable (${verdict.refusedCode})`, finished_at: now() });
            else Object.assign(run, { state: 'robots_denied', error_code: 'robots', detail: verdict.reason, finished_at: now() });
            return { run, failed: true };
        }

        await space(host, source.min_interval_ms);
        await st.requested.run(now(), source.key);
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        let lastStatus = null;
        const beforeHop = async (next) => {
            const v = await robots.check(next.toString());
            if (!v.allowed) return { refuse: v.reason };
            if (next.host !== host) {
                setCrawlDelay(next.host, v.crawlDelaySec);
                await space(next.host, source.min_interval_ms);
            }
            return null;
        };
        const read = async (url, cap, accept) => {
            const v = await robots.check(url);
            if (!v.allowed) throw Object.assign(new Error(v.reason || 'robots.txt disallows this URL'), { code: 'robots_denied' });
            const r = await fetcher.fetchUrl(url, {
                headers: { Accept: accept }, capBytes: cap, timeoutMs: endpoint.timeout_ms || undefined,
                sensitiveHeaders: sensitive, beforeHop,
            });
            lastStatus = r.status;
            run.http_status = r.status;
            if (r.status === 429) throw Object.assign(new Error('the delta index answered 429'), { code: 'rate_limited' });
            if (r.status !== 200 && r.status !== 203) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { code: 'http_error' });
            bytes += r.bytes || 0;
            hash.update(r.body || Buffer.alloc(0));
            return r;
        };
        const failure = (err) => {
            const state = err.code === 'robots_denied' ? 'robots_denied' : err.code === 'rate_limited' ? 'rate_limited'
                : err.code === 'timeout' ? 'timeout' : err.code === 'parse_error' ? 'parse_error' : 'http_error';
            Object.assign(run, { state, error_code: err.code || 'network', detail: String(err.message).slice(0, 500), finished_at: now() });
            if (err.code !== 'parse_error') log.error(`[ingest] ${source.key}: off-delta failed: ${err.stack || err}`);
            return { run, failed: true };
        };

        let files;
        try {
            const index = await read(requestUrl.toString(), Math.min(endpoint.max_bytes || 1024 * 1024, 1024 * 1024), 'text/plain');
            files = offDelta.parseIndex(decodeBody(index.body, index.headers['content-type'] || 'text/plain'), endpoint.url);
        } catch (err) { return failure(err); }

        const stateRow = await st.stateGet.get(source.key, offDelta.STATE_NAME);
        const state = offDelta.readState(stateRow && stateRow.value);
        if (state.current && !files.some((f) => f.name === state.current)) {
            state.current = null;
            state.offset = 0;
        }
        const queue = offDelta.nextFiles(files, state);
        const budget = Math.max(1, Math.min(Number(endpoint.max_rows) || 1000, Number(source.max_items) || 500));
        let remaining = budget;
        const collected = new Map();         // identity → item, later parts win
        let duplicates = 0;
        let skipped = 0;
        let cursor = { seen: state.seen, seen_end: state.seen_end, current: state.current, offset: state.offset };

        for (const file of queue) {
            if (remaining <= 0) break;
            const offset = cursor.current === file.name ? cursor.offset : 0;
            const parser = adapter.createParser({
                endpoint: { ...endpoint, max_rows: Math.min(Number(endpoint.max_rows) || 1000, remaining) },
                url: file.url, maxItems: remaining, summaryMax: config.items.summaryMax, skipRows: offset,
            });
            let res;
            try {
                const v = await robots.check(file.url);
                if (!v.allowed) throw Object.assign(new Error(v.reason || 'robots.txt disallows this delta'), { code: 'robots_denied' });
                res = await fetcher.streamUrl(file.url, {
                    headers: { Accept: adapter.accept },
                    capBytes: endpoint.max_bytes || config.fetch.maxBytes,
                    timeoutMs: endpoint.timeout_ms || undefined,
                    beforeHop,
                }, (chunk) => { hash.update(chunk); return parser.write(chunk); });
            } catch (err) { return failure(err); }
            lastStatus = res.status;
            run.http_status = res.status;
            if (res.status === 429) {
                const wait = Math.min(retryAfterMs(res.headers['retry-after'], now()) ?? 10 * 60 * 1000, 24 * 3600 * 1000);
                Object.assign(run, { state: 'rate_limited', error_code: 'upstream_429', detail: `the site asked us to wait ${Math.round(wait / 1000)} s` });
                return { run, failed: true, notBefore: now() + wait };
            }
            if (res.status !== 200 && res.status !== 203) {
                Object.assign(run, { state: 'http_error', error_code: `http_${res.status}`, detail: `HTTP ${res.status}` });
                return { run, failed: true };
            }
            bytes += res.bytes || 0;
            let parsed;
            try { parsed = parser.end(); } catch (err) { return failure(err); }
            for (const it of parsed.items) {
                if (collected.has(it.identity)) duplicates++;
                collected.delete(it.identity);
                collected.set(it.identity, it);
            }
            skipped += parsed.skipped;
            remaining -= parsed.items.length;
            if (res.stopped) {               // the row limit stopped this part: keep its offset for the next run
                cursor = { ...cursor, current: file.name, offset: offset + parsed.meta.rows };
                break;
            }
            cursor = { seen: file.name, seen_end: file.end, current: null, offset: 0 };
            if (remaining <= 0) break;
        }

        const parsedItems = [...collected.values()];
        run.bytes = bytes;
        run.finished_at = now();
        run.raw_body_hash = hash.digest('hex');
        run.parser_version = offDelta.PARSER_VERSION;
        await db.tx(async () => {
            const counts = await items.ingest(source, parsedItems, {
                runId: run.id, rawBodyHash: run.raw_body_hash, parserVersion: offDelta.PARSER_VERSION, retrievedAt: run.finished_at,
            });
            Object.assign(run, {
                state: 'ok', items_seen: parsedItems.length, items_created: counts.created, items_updated: counts.updated,
                items_unchanged: counts.unchanged, items_skipped: skipped + duplicates + counts.skipped,
            });
            await st.insertRun.run(run);
            await st.stateSet.run({ k: source.key, n: offDelta.STATE_NAME, v: JSON.stringify(cursor), at: run.finished_at });
            await st.saveValidators.run({ k: source.key, u: endpoint.url, etag: null, lm: null, status: lastStatus, at: run.finished_at });
        });
        return { run, failed: false, success: true, recorded: true };
    }

    const crawler = createCrawler({
        db, config, items, robots, fetcher, spacer, now, log,
        record: { baseRun, insertRun: (r) => st.insertRun.run(r), requested: (t, key) => st.requested.run(t, key) },
    });

    /**
     * The source's retirement baseline, `{ since, endpoints, queries }` (the switch time, the endpoints parsed in full since,
     * and for a GitHub endpoint the plan's queries answered since), or null. A switch time that cannot be read is taken as
     * now and kept: later than the real one, so it only lengthens the allowance.
     */
    async function retireHold(source) {
        const saved = await st.stateGet.get(source.key, RETIRE_BASELINE);
        if (!saved) return null;
        let value = null;
        try { value = JSON.parse(saved.value); } catch { value = null; }
        const endpoints = value && Array.isArray(value.endpoints) ? value.endpoints.filter((u) => typeof u === 'string') : [];
        const queries = {};
        if (value && value.queries && typeof value.queries === 'object') {
            for (const [url, keys] of Object.entries(value.queries)) if (Array.isArray(keys)) queries[url] = keys.filter((k) => typeof k === 'string');
        }
        const hold = { since: value && Number.isFinite(value.since) ? value.since : null, endpoints, queries };
        if (hold.since == null) {
            hold.since = now();
            await st.stateSet.run({ k: source.key, n: RETIRE_BASELINE, v: JSON.stringify(hold), at: hold.since });
        }
        return hold;
    }

    /**
     * An `ok` run of `url` while the baseline is pending: a feed's parse lists everything the endpoint lists, so it counts at
     * once. A GitHub run lists only the queries it had answered; the endpoint counts when every query of the plan has been
     * answered since the switch, across runs.
     */
    function countParsed(hold, url, out) {
        if (hold.endpoints.includes(url)) return;
        if (!out.queries) {
            if (!out.partial) hold.endpoints.push(url);
            return;
        }
        const answered = new Set([...(hold.queries[url] || []), ...out.queries.answered]);
        if (out.queries.plan.length && out.queries.plan.every((k) => answered.has(k))) {
            hold.endpoints.push(url);
            delete hold.queries[url];
        } else hold.queries[url] = [...answered];
    }

    /** Every endpoint in order (feeds, sitemaps, JSON-LD pages, APIs). */
    async function fetchEndpoints(source, row, trigger, t) {
        const runs = [];
        let anyFailure = false;
        let anySuccess = false;
        let allAnswered = true;     // every endpoint ok or 304: what retirement needs to trust the feed
        let notBefore = 0;
        let nextDue = null;         // a release clock names its next run itself
        let failures = row.consecutive_failures;
        const retires = Boolean(source.retire_after_sec) && source.type !== 'bulk';
        // Retirement was switched on after the stamps were sampled: held until every endpoint is parsed again in full, then
        // retiring with the sampling allowance until the switch is a window and an hour old (RETIRE_BASELINE, server/items.js).
        // An endpoint still to parse is asked without validators, as a 304 would not say what it lists now.
        const hold = retires ? await retireHold(source) : null;
        const holdWas = hold ? JSON.stringify(hold) : null;
        const coverage = [];        // per GitHub endpoint: its plan and when each query was last answered in full
        if (hold) for (const e of source.endpoints) if (!hold.endpoints.includes(e.url)) await st.dropValidators.run(source.key, e.url);
        for (const endpoint of source.endpoints) {
            let out;
            try {
                out = source.type === 'bulk'
                    ? endpoint.resolver === 'off-delta'
                        ? await fetchOffDeltaEndpoint(source, endpoint, trigger)
                        : await fetchBulkEndpoint(source, endpoint, trigger)
                    : endpoint.resolver === 'github'
                        ? await fetchGithubEndpoint(source, endpoint, trigger)
                    : endpoint.resolver === 'release-clock'
                        ? await fetchClockEndpoint(source, endpoint, trigger, row.consecutive_failures)
                        : endpoint.resolver === 'sec-submissions'
                            ? await fetchSecSubmissionsEndpoint(source, endpoint, trigger, row.consecutive_failures)
                        : endpoint.resolver
                            ? await fetchResolverEndpoint(source, endpoint, trigger)
                            : await fetchEndpoint(source, endpoint, trigger);
            } catch (err) {
                // Anything unexpected is still a recorded failure, never a silent gap.
                const r = baseRun(source, endpoint.url, trigger, t);
                Object.assign(r, { state: 'http_error', error_code: 'internal', detail: String(err.message).slice(0, 300), finished_at: now() });
                log.error(`[ingest] ${source.key}: ${err.stack || err}`);
                out = { run: r, failed: true };
            }
            if (out.nextDueAt != null) nextDue = Math.min(nextDue ?? Infinity, out.nextDueAt);
            if (out.idle) continue;
            if (out.failed) { anyFailure = true; failures = row.consecutive_failures + 1; }
            if (out.success) anySuccess = true;
            else allAnswered = false;
            if (out.partial) allAnswered = false;   // cut short by the site: it did not list all it shows
            if (hold && out.recorded && out.run.state === 'ok') countParsed(hold, endpoint.url, out);
            if (out.queries) coverage.push(out.queries);
            if (out.notBefore) notBefore = Math.max(notBefore, out.notBefore);
            if (!out.recorded) await recordNoItems(source, out.run, { countsAsFailure: out.failed, failures });
            runs.push(out.run);
            if (out.run.state === 'rate_limited' || out.stop) break;   // the site asked us to stop
        }

        const at = now();
        let cutoff = retires ? at - source.retire_after_sec * 1000 : 0;
        let held = false;
        let release = false;        // the hold goes once a retirement at this cutoff has run to the end
        if (hold) {
            held = !source.endpoints.every((e) => hold.endpoints.includes(e.url));
            // A stamp from before the switch (or from a run that started before it and ended within the hour) is a sample up
            // to SEEN_STEP_MS behind its sighting. Until the cutoff is a step past the switch, such a stamp can still be inside
            // the window, so the cutoff keeps the step. After that every such stamp is older than the cutoff less the step,
            // and a retirement at the cutoff removes them all; only then does the row go. A pass that retires nothing (a
            // failure, a partial answer) keeps it: such a stamp is still live, and a window widened later still needs the step.
            if (!held && cutoff >= hold.since + SEEN_STEP_MS) release = true;
            else if (!held) cutoff -= SEEN_STEP_MS;
            const value = JSON.stringify(hold);
            if (value !== holdWas) await st.stateSet.run({ k: source.key, n: RETIRE_BASELINE, v: value, at });
        }
        // A GitHub run lists only the queries it asked. An item is retired when its stamp is older than the cutoff, so every
        // query of the plan must have been answered in full at or after the cutoff: a repository one of them still lists
        // then carries a stamp at least that new. A query last answered before the cutoff (a long pause, a run that asked
        // only a share) cannot vouch for what it lists, and nothing is retired until it has been asked again.
        const fresh = coverage.every((q) => q.plan.length > 0 && q.plan.every((k) => Number.isFinite(q.answered_at[k]) && q.answered_at[k] >= cutoff));
        if (retires && !held && anySuccess && allAnswered && !anyFailure && fresh) {
            try {
                const retired = await items.retireUnseen(source, cutoff, { limit: RETIRE_BATCH });
                if (retired) log.log(`[ingest] ${source.key}: retired ${retired} item(s) the feed stopped showing`);
                if (release && retired < RETIRE_BATCH) await st.stateDrop.run(source.key, RETIRE_BASELINE);
            } catch (err) {
                log.error(`[ingest] ${source.key}: retiring unseen items failed: ${err.stack || err}`);
            }
        }
        const lastState = runs.map(r => r.state).find(s => FAILURE_STATES.has(s)) || (runs.length ? runs[runs.length - 1].state : row.last_state);
        return { runs, anyFailure, anySuccess, notBefore, lastState, more: false, nextDue };
    }

    /** The site's frontier, up to pages_per_run pages; one sources.fetch.failed when the site fails, never one per page. */
    async function crawl(source, row, trigger) {
        const out = await crawler.run(source, { trigger, stopping: () => stopping });
        if (out.failedRun) {
            const failed = out.failedRun;
            await db.tx(async () => { await failedEvent(source, failed, row.consecutive_failures + 1); });
        }
        return { ...out, lastState: out.failedRun ? out.failedRun.state : 'ok' };
    }

    // ── One source ───────────────────────────────────────────

    /**
     * run(key, { trigger }) → { runs: [...] } | { busy: true } | { manual: true } | null (unknown)
     */
    async function run(key, { trigger = 'schedule' } = {}) {
        const row = await registry.get(key);
        if (!row) return null;
        if (row.type === 'manual') return { manual: true };
        if (inflight.has(key)) return { busy: true };
        inflight.add(key);
        try {
            const source = registry.fromRow(row);
            const t = now();
            const runs = [];

            if (!source.enabled) {
                const r = baseRun(source, null, trigger, t);
                Object.assign(r, { state: 'disabled', error_code: 'source_disabled', detail: 'the source is disabled' });
                runs.push(await recordNoItems(source, r, { countsAsFailure: false }));
                return { runs };
            }
            const sinceLast = row.last_request_at == null ? Infinity : t - row.last_request_at;
            if (sinceLast < source.min_interval_ms || t < row.not_before) {
                const r = baseRun(source, null, trigger, t);
                const until = Math.max(row.not_before, (row.last_request_at || 0) + source.min_interval_ms);
                Object.assign(r, { state: 'rate_limited', error_code: 'local_rate_limit', detail: `next request allowed at ${new Date(until).toISOString()}` });
                runs.push(await recordNoItems(source, r, { countsAsFailure: false }));
                return { runs, rateLimitedUntil: until };
            }

            const { runs: done, anyFailure, anySuccess, notBefore, lastState, more, nextDue } = source.type === 'crawl'
                ? await crawl(source, row, trigger)
                : await fetchEndpoints(source, row, trigger, t);
            runs.push(...done);
            // Every endpoint had nothing due (a release clock between its times): no request, only the next time moves.
            if (!done.length && nextDue != null) {
                await st.due.run(nextDue, key);
                return { runs };
            }

            const finishedAt = now();
            const newFailures = anyFailure ? row.consecutive_failures + 1 : 0;
            const poll = source.poll_interval_sec * 1000;
            // A release clock retries a failure from its 20 s step, not from its daily schedule read.
            const base = source.endpoints.some((e) => e.resolver === 'release-clock') ? releaseClock.STEP_MS : poll;
            const backoff = anyFailure
                ? Math.min(base * 2 ** Math.min(newFailures - 1, 10), Math.max(config.worker.maxBackoffMs, base))
                : nextDue != null ? Math.max(0, nextDue - finishedAt) : more ? Math.min(poll, config.crawl.soonMs) : poll;
            await st.finish.run({
                key, at: finishedAt, state: lastState, failures: newFailures,
                success_at: anySuccess ? finishedAt : null, next_due: finishedAt + backoff, not_before: notBefore,
            });
            if (outbox) outbox.kick().catch(() => {});
            return { runs };
        } finally {
            inflight.delete(key);
        }
    }

    /** Status of a crawl source's frontier (GET /api/v1/sources/:key/crawl). */
    async function crawlStatus(key) {
        const row = await registry.get(key);
        if (!row) return null;
        const source = registry.fromRow(row);
        return source.type === 'crawl' ? await crawler.status(source) : { not_crawl: true };
    }

    /** Shutting down: a crawl ends after the page in flight instead of working through its budget. */
    function stop() { stopping = true; }

    return { run, crawlStatus, stop, inflight: () => [...inflight], github, secSubmissions };
}

module.exports = { createIngest, FAILURE_STATES, retryAfterMs };
