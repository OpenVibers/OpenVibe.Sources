'use strict';
/**
 * Ingestion against stub sites: explicit run states, conditional GET, failure never fabricates or
 * modifies items, staleness, rate limits, one run in flight, credentials by variable name.
 */
const assert = require('assert');
const { boot, site, sourceDef, rss, fixture, sleep, suite } = require('./helpers');

const t = suite('ingest');
let svc;
let web;
let feedBody;
let feedStatus;
let feedEtag;

const FEED_V1 = rss([
    { guid: 'a-1', title: 'Alpha', link: 'https://news.example.org/a', date: 'Mon, 21 Sep 2026 10:00:00 +0000', description: 'first' },
    { guid: 'b-1', title: 'Beta', link: 'https://news.example.org/b' },
]);

async function create(def) {
    await svc.registry.create(def, 'test');
    return def.key;
}
const run = async (key, trigger = 'manual') => await svc.ingest.run(key, { trigger });
const itemsOf = async (key) => await svc.db.prepare('SELECT * FROM items WHERE source_key = ? ORDER BY identity').all(key);
const runsOf = async (key) => await svc.db.prepare('SELECT * FROM fetch_runs WHERE source_key = ? ORDER BY rid').all(key);
const allEvents = async (service = svc) => (await service.db.prepare('SELECT envelope FROM service_outbox ORDER BY id').all()).map(r => r.envelope);
const events = async (type) => (await allEvents()).filter(e => e.event_type === type);
const reset = async (key) => await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);

t('boot', async () => {
    svc = await boot();
    feedBody = FEED_V1;
    feedStatus = 200;
    feedEtag = '"v1"';
    web = await site({
        '/robots.txt': () => ({ body: 'User-agent: *\nDisallow: /private/\n\nUser-agent: OpenVibeSources\nDisallow: /blocked-for-us\nAllow: /\n' }),
        '/feed.xml': (req) => {
            if (feedStatus !== 200) return { status: feedStatus, body: 'nope' };
            if (feedEtag && req.headers['if-none-match'] === feedEtag) return { status: 304 };
            return { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', ETag: feedEtag }, body: feedBody };
        },
    });
});

t('a good fetch creates items with full provenance and an ok run', async () => {
    const key = await create(sourceDef({ key: 'news-a', endpoints: [`${web.origin}/feed.xml`], license_note: 'headlines only', terms_note: 'fixture terms' }));
    const out = await run(key);
    assert.deepStrictEqual(out.runs.map(r => r.state), ['ok']);
    const items = await itemsOf(key);
    assert.strictEqual(items.length, 2);
    const a = items[0];
    assert.strictEqual(a.identity, 'a-1');
    assert.strictEqual(a.canonical_url, 'https://news.example.org/a');
    assert.strictEqual(a.revision, 1);
    assert.match(a.content_hash, /^[0-9a-f]{64}$/);
    assert.match(a.raw_body_hash, /^[0-9a-f]{64}$/);
    assert.strictEqual(a.parser_version, 'feed@3');
    assert.strictEqual(a.license_note, 'headlines only');
    assert.strictEqual(a.terms_note, 'fixture terms');
    assert.ok(a.retrieved_at > 0 && a.first_seen_at === a.retrieved_at);
    assert.strictEqual(a.published_at, '2026-09-21T10:00:00.000Z');
    assert.strictEqual(items[1].published_at, null);
    const [r] = await runsOf(key);
    assert.deepStrictEqual([r.state, r.http_status, r.items_created, r.items_seen], ['ok', 200, 2, 2]);
    assert.strictEqual(r.raw_body_hash, a.raw_body_hash);
    assert.strictEqual((await events('sources.item.created')).filter(e => e.payload.source_key === key).length, 2);
    // the fetcher identified itself and asked robots.txt first
    const feedReq = web.hits('/feed.xml')[0];
    assert.strictEqual(feedReq.headers['user-agent'], 'Mozilla/5.0 (compatible; OpenVibeBot/1.0; +https://openvibe.network/bot)');
    assert.ok(web.hits('/robots.txt')[0].at <= feedReq.at);
});

t('an unchanged item is stamped at most once an hour; a source that retires, and a crawled one, keep the exact run', async () => {
    const parsed = { identity: 'seen-1', kind: 'article', title: 'Seen', canonical_url: 'https://news.example.org/seen' };
    const at = Date.parse('2026-12-21T10:00:00Z'), minute = 60 * 1000;
    const plain = { key: 'seen-plain', category: 'news' };
    const see = async (source, runId, after) => {
        const counts = await svc.db.tx(() => svc.items.ingest(source, [parsed], { runId, rawBodyHash: null, parserVersion: 'feed@3', retrievedAt: at + after * minute }));
        const [row] = await itemsOf(source.key);
        return [counts.unchanged, (Number(row.retrieved_at) - at) / minute, row.last_fetch_run_id, Number(row.revision)];
    };
    for (const key of ['seen-plain', 'seen-retires', 'seen-crawl']) await create(sourceDef({ key, endpoints: [`${web.origin}/feed.xml?${key}`] }));
    await see(plain, 'run-0', 0);
    assert.deepStrictEqual(await see(plain, 'run-1', 5), [1, 0, 'run-0', 1], 'five minutes later: counted, not written');
    assert.deepStrictEqual(await see(plain, 'run-2', 59), [1, 0, 'run-0', 1]);
    assert.deepStrictEqual(await see(plain, 'run-3', 60), [1, 60, 'run-3', 1], 'an hour later: stamp and run move together');
    for (const source of [{ key: 'seen-retires', category: 'news', retire_after_sec: 86400 }, { key: 'seen-crawl', category: 'news', crawl: { sitemaps: true } }]) {
        await see(source, 'run-0', 0);
        assert.deepStrictEqual(await see(source, 'run-1', 5), [1, 5, 'run-1', 1], source.key);
    }
});

t('a stamp and its run never move backwards: a late run, a late 304, a late changed body', async () => {
    const at = Date.parse('2026-12-21T10:00:00Z'), minute = 60 * 1000;
    const parsed = (title = 'Late') => ({ identity: 'late-1', kind: 'article', title, canonical_url: 'https://news.example.org/late' });
    const stamp = async (key) => {
        const [row] = await itemsOf(key);
        return [(Number(row.retrieved_at) - at) / minute, row.last_fetch_run_id, Number(row.revision)];
    };
    const see = async (source, runId, after, title) => {
        await svc.db.tx(() => svc.items.ingest(source, [parsed(title)], { runId, rawBodyHash: null, parserVersion: 'feed@3', retrievedAt: at + after * minute }));
        return await stamp(source.key);
    };
    for (const key of ['late-plain', 'late-retires']) await create(sourceDef({ key, endpoints: [`${web.origin}/feed.xml?${key}`] }));
    const plain = { key: 'late-plain', category: 'news' };
    await see(plain, 'run-0', 0);
    assert.deepStrictEqual(await see(plain, 'run-1', 90), [90, 'run-1', 1]);
    assert.deepStrictEqual(await see(plain, 'run-old', 10), [90, 'run-1', 1], 'a run an hour older than the stamp does not take it back');
    const retires = { key: 'late-retires', category: 'news', retire_after_sec: 86400 };
    await see(retires, 'run-0', 0);
    assert.deepStrictEqual(await see(retires, 'run-1', 30), [30, 'run-1', 1]);
    assert.deepStrictEqual(await see(retires, 'run-old', 20), [30, 'run-1', 1], 'an exact source keeps its latest run too');
    await svc.items.seenAgain(retires, 'run-1', at + 25 * minute);
    assert.deepStrictEqual(await stamp('late-retires'), [30, 'run-1', 1], 'a late 304 does not take the stamp back');
    assert.deepStrictEqual(await see(retires, 'run-older', 15, 'Late, edited'), [30, 'run-1', 1], 'a changed body from an older run does not replace the newer one');
});

t('a changed body and its evidence are one write: a late body never shows under a newer run, nor a newer body under a late run', async () => {
    const at = Date.parse('2026-12-21T10:00:00Z'), minute = 60 * 1000;
    const parsed = (title) => ({ identity: 'pair-1', kind: 'article', title, canonical_url: 'https://news.example.org/pair' });
    const row = async (key) => {
        const [r] = await itemsOf(key);
        return { title: r.title, at: (Number(r.retrieved_at) - at) / minute, run: r.last_fetch_run_id, raw: r.raw_body_hash, revision: Number(r.revision) };
    };
    const see = (items, source, title, runId, after) => svc.db.tx(() => items.ingest(source, [parsed(title)], {
        runId, rawBodyHash: `body-of-${runId}`, parserVersion: 'feed@3', retrievedAt: at + after * minute,
    }));
    const revisions = async (key) => (await svc.db.prepare('SELECT r.revision, r.fetch_run_id, r.snapshot FROM item_revisions r JOIN items i ON i.id = r.item_id WHERE i.source_key = ? ORDER BY r.revision').all(key))
        .map((r) => [Number(r.revision), r.fetch_run_id, JSON.parse(r.snapshot).title]);

    for (const key of ['pair-plain', 'pair-retires', 'pair-race']) await create(sourceDef({ key, endpoints: [`${web.origin}/feed.xml?${key}`] }));
    for (const source of [{ key: 'pair-plain', category: 'news' }, { key: 'pair-retires', category: 'news', retire_after_sec: 86400 }]) {
        await see(svc.items, source, 'First', 'run-0', 0);
        await see(svc.items, source, 'Newer', 'run-new', 30);
        const counts = await see(svc.items, source, 'Older', 'run-late', 15);
        assert.deepStrictEqual([counts.updated, counts.skipped], [0, 1], source.key);
        assert.deepStrictEqual(await row(source.key), { title: 'Newer', at: 30, run: 'run-new', raw: 'body-of-run-new', revision: 2 }, `${source.key}: the newer body keeps its own evidence`);
        assert.deepStrictEqual(await revisions(source.key), [[1, 'run-0', 'First'], [2, 'run-new', 'Newer']], `${source.key}: no revision pairs a late body with anything`);
        await see(svc.items, source, 'Newest', 'run-next', 31);
        assert.deepStrictEqual(await row(source.key), { title: 'Newest', at: 31, run: 'run-next', raw: 'body-of-run-next', revision: 3 }, `${source.key}: a newer body still moves forward`);
    }

    // The write decides, not the read: run Y writes a newer body (+80) between run X's read and X's write of its body (+70).
    const source = { key: 'pair-race', category: 'news' };
    await see(svc.items, source, 'First', 'run-0', 0);
    const real = svc.db;
    const racing = new Proxy(real, {
        get(target, prop) {
            if (prop !== 'prepare') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
            return (sql) => {
                const stmt = target.prepare(sql);
                if (!/^SELECT \* FROM items WHERE source_key = \? AND identity = \?$/.test(sql)) return stmt;
                return {
                    get: async (...args) => {
                        const r = await stmt.get(...args);
                        await target.prepare(`UPDATE items SET title = 'Y', raw_body_hash = 'body-of-run-Y', retrieved_at = ?, last_fetch_run_id = 'run-Y',
                            revision = revision + 1 WHERE id = ?`).run(at + 80 * minute, r.id);
                        return r;
                    },
                };
            };
        },
    });
    const x = require('../server/items').createItems({ db: racing, emitEvent: async () => {} });
    const counts = await see(x, source, 'X', 'run-X', 70);
    assert.deepStrictEqual([counts.updated, counts.skipped], [0, 1]);
    assert.deepStrictEqual(await row('pair-race'), { title: 'Y', at: 80, run: 'run-Y', raw: 'body-of-run-Y', revision: 2 });
});

t('the throttle is decided by the write: a row stamped after it was read is not overwritten with an older pair', async () => {
    const at = Date.parse('2026-12-21T10:00:00Z'), minute = 60 * 1000;
    const parsed = { identity: 'race-1', kind: 'article', title: 'Race', canonical_url: 'https://news.example.org/race' };
    await create(sourceDef({ key: 'race-plain', endpoints: [`${web.origin}/feed.xml?race-plain`] }));
    const source = { key: 'race-plain', category: 'news' };
    await svc.db.tx(() => svc.items.ingest(source, [parsed], { runId: 'run-0', rawBodyHash: null, parserVersion: 'feed@3', retrievedAt: at }));
    // Run X reads the row (stamped at 0) and is due to stamp it at +70; run Y stamps it at +80 between X's read and X's write.
    const real = svc.db;
    const racing = new Proxy(real, {
        get(target, prop) {
            if (prop !== 'prepare') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
            return (sql) => {
                const stmt = target.prepare(sql);
                if (!/^SELECT \* FROM items WHERE source_key = \? AND identity = \?$/.test(sql)) return stmt;
                return {
                    get: async (...args) => {
                        const row = await stmt.get(...args);
                        await target.prepare("UPDATE items SET retrieved_at = ?, last_fetch_run_id = 'run-Y' WHERE id = ?").run(at + 80 * minute, row.id);
                        return row;
                    },
                };
            };
        },
    });
    const x = require('../server/items').createItems({ db: racing, emitEvent: async () => {} });
    await real.tx(() => x.ingest(source, [parsed], { runId: 'run-X', rawBodyHash: null, parserVersion: 'feed@3', retrievedAt: at + 70 * minute }));
    const [row] = await itemsOf('race-plain');
    assert.deepStrictEqual([(Number(row.retrieved_at) - at) / minute, row.last_fetch_run_id], [80, 'run-Y']);
});

t('conditional GET: the stored ETag is sent and a 304 is not_modified with nothing changed', async () => {
    await reset('news-a');
    const before = await itemsOf('news-a');
    const out = await run('news-a');
    assert.deepStrictEqual(out.runs.map(r => r.state), ['not_modified']);
    const last = web.hits('/feed.xml').at(-1);
    assert.strictEqual(last.headers['if-none-match'], '"v1"');
    assert.deepStrictEqual((await itemsOf('news-a')).map(i => [i.revision, i.content_hash, i.retrieved_at]), before.map(i => [i.revision, i.content_hash, i.retrieved_at]));
});

t('Last-Modified is used when there is no ETag', async () => {
    const lm = 'Mon, 21 Sep 2026 10:00:00 GMT';
    const s = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/f': (req) => (req.headers['if-modified-since'] === lm ? { status: 304 } : { headers: { 'Last-Modified': lm }, body: FEED_V1 }),
    });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/f`] }));
        assert.strictEqual((await run(key)).runs[0].state, 'ok');
        await reset(key);
        assert.strictEqual((await run(key)).runs[0].state, 'not_modified');
    } finally { await s.close(); }
});

t('a changed item is a new revision; the old one stays in item_revisions', async () => {
    await reset('news-a');
    feedEtag = '"v2"';
    feedBody = rss([
        { guid: 'a-1', title: 'Alpha (corrected)', link: 'https://news.example.org/a', date: 'Mon, 21 Sep 2026 10:00:00 +0000', description: 'first, corrected' },
        { guid: 'b-1', title: 'Beta', link: 'https://news.example.org/b' },
    ]);
    const out = await run('news-a');
    assert.strictEqual(out.runs[0].state, 'ok');
    assert.deepStrictEqual([out.runs[0].items_updated, out.runs[0].items_unchanged], [1, 1]);
    const a = (await itemsOf('news-a'))[0];
    assert.strictEqual(a.revision, 2);
    assert.strictEqual(a.title, 'Alpha (corrected)');
    const revs = await svc.db.prepare('SELECT revision, snapshot FROM item_revisions WHERE item_id = ? ORDER BY revision').all(a.id);
    assert.deepStrictEqual(revs.map(r => [r.revision, JSON.parse(r.snapshot).title]), [[1, 'Alpha'], [2, 'Alpha (corrected)']]);
    const upd = (await events('sources.item.updated')).find(e => e.payload.item_id === a.id);
    assert.ok(upd && upd.payload.previous_content_hash && upd.payload.revision === 2);
});

t('failure never fabricates: http errors, timeouts, parse errors and oversize bodies leave items exactly as they were', async () => {
    const snapshot = async () => JSON.stringify(await itemsOf('news-a'));
    const before = await snapshot();
    const count = (await svc.db.prepare('SELECT COUNT(*) AS n FROM items').get()).n;

    feedStatus = 500;
    await reset('news-a');
    let out = await run('news-a');
    assert.deepStrictEqual([out.runs[0].state, out.runs[0].http_status, out.runs[0].error_code], ['http_error', 500, 'http_500']);

    feedStatus = 200;
    feedEtag = '"v3"';
    feedBody = '<rss><channel><item><title>Broken';
    await reset('news-a');
    out = await run('news-a');
    assert.strictEqual(out.runs[0].state, 'parse_error');
    assert.match(out.runs[0].raw_body_hash, /^[0-9a-f]{64}$/, 'the unreadable body is identified by its hash');

    feedBody = '<html><body>Service temporarily replaced by a login page</body></html>';
    await reset('news-a');
    out = await run('news-a');
    assert.strictEqual(out.runs[0].state, 'parse_error');

    assert.strictEqual(await snapshot(), before, 'no item created, changed, re-dated or re-hashed');
    assert.strictEqual((await svc.db.prepare('SELECT COUNT(*) AS n FROM items').get()).n, count);

    // after a failed parse the validator was not stored: the next good body is fetched in full
    feedBody = FEED_V1;
    await reset('news-a');
    out = await run('news-a');
    assert.strictEqual(out.runs[0].state, 'ok');
    assert.notStrictEqual(web.hits('/feed.xml').at(-1).headers['if-none-match'], '"v3"');

    const failed = (await events('sources.fetch.failed')).filter(e => e.payload.source_key === 'news-a');
    assert.deepStrictEqual(failed.map(e => e.payload.state), ['http_error', 'parse_error', 'parse_error']);
    assert.deepStrictEqual(failed.map(e => e.payload.consecutive_failures), [1, 2, 3]);
    assert.strictEqual((await svc.registry.get('news-a')).consecutive_failures, 0, 'reset by the good run');
});

t('timeouts and oversize bodies are explicit states', async () => {
    const s = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/slow': () => ({ delayMs: 3000, body: FEED_V1 }),
        '/huge': () => ({ body: 'x'.repeat(4096) }),
        '/huge.json': () => ({ body: JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, pad: 'x'.repeat(50) }))) }),
        '/slow.json': () => ({ delayMs: 3000, body: JSON.stringify([{ id: 'b1' }, { id: 'b2' }]) }),
    });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/slow`] }));
        const out = await run(key);
        assert.deepStrictEqual([out.runs[0].state, out.runs[0].error_code], ['timeout', 'timeout']);
        assert.strictEqual((await itemsOf(key)).length, 0);

        const small = await boot({ env: { SOURCES_MAX_BYTES: '1024' } });
        try {
            await small.registry.create(sourceDef({ key: 'huge', endpoints: [`${s.origin}/huge`] }), 'test');
            const r = await small.ingest.run('huge', { trigger: 'manual' });
            assert.deepStrictEqual([r.runs[0].state, r.runs[0].error_code], ['http_error', 'too_large']);
            // An api endpoint's own max_bytes lifts the cap for that endpoint only.
            const api = (key, extra) => sourceDef({ key, type: 'api', category: 'hosting', endpoints: [{ url: `${s.origin}/huge.json`, items_path: '', fields: { identity: 'id' }, ...extra }] });
            await small.registry.create(api('capped', {}), 'test');
            await small.registry.create(api('lifted', { max_bytes: 8192 }), 'test');
            const capped = await small.ingest.run('capped', { trigger: 'manual' });
            assert.deepStrictEqual([capped.runs[0].state, capped.runs[0].error_code], ['http_error', 'too_large']);
            const lifted = await small.ingest.run('lifted', { trigger: 'manual' });
            assert.deepStrictEqual([lifted.runs[0].state, lifted.runs[0].items_seen], ['ok', 60]);
            // And its own timeout_ms gives a slow aggregate (NYC's HPD tally) longer than everyone else.
            const slow = (key, extra) => sourceDef({ key, type: 'api', category: 'reviews', endpoints: [{ url: `${s.origin}/slow.json`, items_path: '', fields: { identity: 'id' }, ...extra }] });
            await small.registry.create(slow('hurried', {}), 'test');
            await small.registry.create(slow('patient', { timeout_ms: 10000 }), 'test');
            const hurried = await small.ingest.run('hurried', { trigger: 'manual' });
            assert.deepStrictEqual([hurried.runs[0].state, hurried.runs[0].error_code], ['timeout', 'timeout']);
            const patient = await small.ingest.run('patient', { trigger: 'manual' });
            assert.deepStrictEqual([patient.runs[0].state, patient.runs[0].items_seen], ['ok', 2]);
        } finally { await small.stop(); }
    } finally { await s.close(); }
});

t('staleness is computed from the last success and exposed in health', async () => {
    const key = await create(sourceDef({ endpoints: [`${web.origin}/feed.xml`], stale_after_sec: 1 }));
    let h = svc.registry.health(await svc.registry.get(key));
    assert.deepStrictEqual([h.status, h.stale], ['never_fetched', true]);
    feedEtag = null;
    await run(key);
    h = svc.registry.health(await svc.registry.get(key));
    assert.deepStrictEqual([h.status, h.stale], ['healthy', false]);
    await sleep(1100);
    h = svc.registry.health(await svc.registry.get(key));
    assert.deepStrictEqual([h.status, h.stale], ['stale', true]);
    feedStatus = 503;
    await reset(key);
    await run(key);
    h = svc.registry.health(await svc.registry.get(key));
    assert.deepStrictEqual([h.status, h.stale, h.consecutive_failures], ['failing', true, 1]);
    feedStatus = 200;
});

t('rate limit: requests to a source are spaced by min_interval_ms; an early trigger is rate_limited without a request', async () => {
    const s = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/one': () => ({ body: FEED_V1 }),
        '/two': () => ({ body: FEED_V1 }),
    });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/one`, `${s.origin}/two`], min_interval_ms: 400 }));
        const out = await run(key);
        assert.deepStrictEqual(out.runs.map(r => r.state), ['ok', 'ok']);
        const gap = s.hits('/two')[0].at - s.hits('/one')[0].at;
        assert.ok(gap >= 380, `requests ${gap} ms apart`);
        const again = await run(key);
        assert.deepStrictEqual([again.runs[0].state, again.runs[0].error_code], ['rate_limited', 'local_rate_limit']);
        assert.strictEqual(s.hits('/one').length, 1, 'nothing was requested');
        assert.ok(!(await events('sources.fetch.failed')).some(e => e.payload.source_key === key), 'our own limiter is not a source failure');
    } finally { await s.close(); }
});

t('a 429 is rate_limited, stops the run and honours Retry-After', async () => {
    const s = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/a': () => ({ status: 429, headers: { 'Retry-After': '120' } }),
        '/b': () => ({ body: FEED_V1 }),
    });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/a`, `${s.origin}/b`] }));
        const out = await run(key);
        assert.deepStrictEqual(out.runs.map(r => [r.state, r.error_code]), [['rate_limited', 'upstream_429']]);
        assert.strictEqual(s.hits('/b').length, 0);
        const row = await svc.registry.get(key);
        assert.ok(row.not_before - Date.now() > 100 * 1000, 'Retry-After respected');
        const early = await run(key);
        assert.strictEqual(early.runs[0].state, 'rate_limited');
        assert.strictEqual(s.hits('/a').length, 1);
    } finally { await s.close(); }
});

t('one run per source in flight', async () => {
    const s = await site({ '/robots.txt': () => ({ status: 404 }), '/slow': () => ({ delayMs: 300, body: FEED_V1 }) });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/slow`] }));
        const first = run(key);   // left running: the second call must find it in flight
        await sleep(50);
        const second = await run(key);
        assert.deepStrictEqual(second, { busy: true });
        assert.strictEqual((await first).runs[0].state, 'ok');
        assert.strictEqual(s.hits('/slow').length, 1);
    } finally { await s.close(); }
});

t('disabled sources and missing credentials are recorded as disabled, nothing is requested', async () => {
    const key = await create(sourceDef({ endpoints: [`${web.origin}/feed.xml`], enabled: false }));
    const n = web.requests.length;
    const out = await run(key);
    assert.deepStrictEqual([out.runs[0].state, out.runs[0].error_code], ['disabled', 'source_disabled']);
    const key2 = await create(sourceDef({ endpoints: [`${web.origin}/feed.xml`], auth: { mode: 'bearer', env: 'SOURCES_CRED_NOT_SET' } }));
    const out2 = await run(key2);
    assert.deepStrictEqual([out2.runs[0].state, out2.runs[0].error_code], ['disabled', 'credential_missing']);
    assert.match(out2.runs[0].detail, /SOURCES_CRED_NOT_SET/);
    assert.strictEqual(web.requests.length, n);
});

t('a credential is read by name, sent only to its origin, and never stored', async () => {
    const other = await site({ '/robots.txt': () => ({ status: 404 }), '/landing': () => ({ body: FEED_V1 }) });
    const s = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/api': () => ({ status: 302, headers: { Location: `${other.origin}/landing` } }),
    });
    const secret = 'sk_test_' + 'q'.repeat(24);
    const svc2 = await boot({ env: { SOURCES_CRED_EXAMPLE: secret } });
    try {
        await svc2.registry.create(sourceDef({ key: 'cred', endpoints: [`${s.origin}/api`], auth: { mode: 'header', env: 'SOURCES_CRED_EXAMPLE', header: 'X-Api-Key' } }), 'test');
        const out = await svc2.ingest.run('cred', { trigger: 'manual' });
        assert.strictEqual(out.runs[0].state, 'ok');
        assert.strictEqual(s.hits('/api')[0].headers['x-api-key'], secret);
        assert.strictEqual(other.hits('/landing')[0].headers['x-api-key'], undefined, 'not forwarded across origins');
        const dump = JSON.stringify(await svc2.db.prepare('SELECT * FROM sources').all()) + JSON.stringify(await svc2.db.prepare('SELECT * FROM fetch_runs').all())
            + JSON.stringify(await svc2.db.prepare('SELECT * FROM items').all()) + JSON.stringify(await allEvents(svc2));
        assert.ok(!dump.includes(secret), 'the secret value is nowhere in the database or events');
        assert.ok(dump.includes('SOURCES_CRED_EXAMPLE'), 'the variable name is recorded');
    } finally { await svc2.stop(); await s.close(); await other.close(); }
});

t('removal is explicit and sticky; the next fetch does not bring the item back', async () => {
    const key = 'news-a';
    const a = (await itemsOf(key)).find(i => i.identity === 'a-1');
    const source = svc.registry.fromRow(await svc.registry.get(key));
    const removed = await svc.items.remove(source, a.id, 'publisher takedown request', 'svc:network');
    assert.ok(removed.removed && /takedown/.test(removed.removed.reason));
    await reset(key);
    feedEtag = '"v9"';
    feedBody = FEED_V1;
    await run(key);
    const again = await svc.items.get(a.id);
    assert.ok(again.removed, 'still removed');
    assert.ok((await events('sources.item.removed')).some(e => e.payload.item_id === a.id));
});

t('JSON-LD and sitemap sources ingest end to end', async () => {
    const s = await site({
        '/robots.txt': () => ({ body: 'User-agent: *\nAllow: /\n' }),
        '/p/widget-pro': () => ({ headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: fixture('product.html') }),
        '/sitemap.xml': () => ({ headers: { 'Content-Type': 'application/xml' }, body: fixture('sitemap.xml') }),
    });
    try {
        const p = await create(sourceDef({ type: 'jsonld', category: 'deals', endpoints: [`${s.origin}/p/widget-pro`] }));
        assert.strictEqual((await run(p)).runs[0].state, 'ok');
        const [prod] = await itemsOf(p);
        assert.strictEqual(prod.kind, 'product');
        assert.strictEqual(JSON.parse(prod.fields).offers[0].price, '19.99');
        assert.strictEqual(prod.parser_version, 'jsonld@3');
        const sm = await create(sourceDef({ type: 'sitemap', category: 'deals', endpoints: [`${s.origin}/sitemap.xml`] }));
        const out = await run(sm);
        assert.deepStrictEqual([out.runs[0].state, out.runs[0].items_created, out.runs[0].items_skipped], ['ok', 2, 1]);
    } finally { await s.close(); }
});

t('sources with search_visibility send staff-only, noindex index documents through the outbox', async () => {
    const s = await site({ '/robots.txt': () => ({ status: 404 }), '/f': () => ({ body: FEED_V1 }) });
    try {
        const key = await create(sourceDef({ endpoints: [`${s.origin}/f`], search_visibility: 'members' }));
        await run(key);
        const docs = (await events('sources.index_document.upserted')).filter(e => e.payload.facets.source === key);
        assert.strictEqual(docs.length, 2);
        const d = docs[0].payload;
        assert.deepStrictEqual([d.owner, d.type, d.visibility, d.indexability.decision], ['sources', 'item', 'members', 'noindex']);
        assert.deepStrictEqual(d.acl.groups, ['role:admin', 'role:global_mod']);
        assert.deepStrictEqual(docs[0].subject, { type: 'item', id: d.id, revision: d.revision });
        assert.strictEqual(docs[0].visibility, 'internal');
        const item = (await itemsOf(key))[0];
        await svc.items.remove(svc.registry.fromRow(await svc.registry.get(key)), item.id, 'test', null);
        const del = (await events('sources.index_document.deleted')).find(e => e.payload.id === item.id);
        assert.deepStrictEqual(del.payload, { type: 'item', id: item.id, revision: 2 });
        // a source without search_visibility sends none
        assert.ok(!(await events('sources.index_document.upserted')).some(e => e.payload.facets.source === 'news-a'));
    } finally { await s.close(); }
});

t('done', async () => { await web.close(); await svc.stop(); });

t.run();
