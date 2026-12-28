'use strict';
/**
 * sec-xbrl-filings (seeds/sources.json): SEC rebuilds its XBRL RSS feed every ten minutes on business days; polled
 * every 900 s our first_seen_at was 15-16 min after acceptance (median, 12-27). Now:
 *   - the seed polls every 120 s, and no other seed got faster;
 *   - the poll is conditional, and an unchanged feed stores nothing again (SEC.gov ignores If-None-Match but answers
 *     If-Modified-Since with 304: the stub does the same with the recorded validators);
 *   - a 429 or a 403 (SEC's fair-access refusal) holds the source back 10 minutes, not one poll;
 *   - GET /api/v1/sources carries each source's 7-day lag (first seen minus published): median and 90th percentile.
 * The feed is a recorded answer (test/fixtures/sec/xbrlrss.all.xml, three items of the real feed, 2026-12-28); nothing
 * here calls the SEC.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, request, site, serviceToken, fixture, suite } = require('./helpers');
const { createLagJob } = require('../server/lag');

const t = suite('sec-filings-poll');
const seeds = require('../seeds/sources.json').sources;
const seed = seeds.find((s) => s.key === 'sec-xbrl-filings');
const FEED = fixture('sec/xbrlrss.all.xml');
const FEED_PATH = '/Archives/edgar/xbrlrss.all.xml';
// The validators SEC.gov sent with the recorded feed (2026-12-28).
const ETAG = '"499c405714f7ab61f4595563a08d5ae7"';
const LAST_MODIFIED = 'Sat, 26 Dec 2026 02:52:14 GMT';

let svc;
let web;
let answer = 'feed';
const admin = () => serviceToken('trade', ['sources.source.read', 'sources.source.manage']);
const row = async (key) => await svc.db.prepare('SELECT * FROM sources WHERE key = ?').get(key);
const reset = async (key) => await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);

t('boot: the seed, its endpoint on a stub answering like SEC.gov', async () => {
    web = await site({
        [FEED_PATH]: (req) => {
            if (answer === '429') return { status: 429 };
            if (answer === '403') return { status: 403, body: 'Request Rate Threshold Exceeded' };
            // SEC.gov answers If-Modified-Since, not If-None-Match (checked 2026-12-28)
            if (req.headers['if-modified-since'] === LAST_MODIFIED) return { status: 304 };
            return { headers: { 'Content-Type': 'text/xml', ETag: ETAG, 'Last-Modified': LAST_MODIFIED }, body: FEED };
        },
    });
    svc = await boot();
    // The seed as it is, but at the stub and without its 10 s spacing (the test would wait it out between requests).
    const def = { ...seed, endpoints: [web.origin + FEED_PATH], min_interval_ms: 0, enabled: true };
    const res = await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: def });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
});

t('the SEC feed is polled every 120 s; the other seeds keep their intervals', async () => {
    assert.strictEqual(seed.poll_interval_sec, 120);
    // Only the GitHub search (its own rate-limited client) was already this fast, and sec-submissions (its rounds share one
    // SEC limit, test/sec-watched-companies.test.js); everything else stays at 15 min or more.
    assert.deepStrictEqual(seeds.filter((s) => (s.poll_interval_sec ?? 3600) < 900).map((s) => s.key).sort(), ['github', 'sec-submissions', 'sec-xbrl-filings']);
    const out = await svc.ingest.run(seed.key);
    assert.deepStrictEqual(out.runs.map((r) => r.state), ['ok']);
    assert.strictEqual(out.runs[0].items_created, 3);
    const r = await row(seed.key);
    assert.strictEqual(Number(r.next_due_at) - Number(r.last_run_at), 120 * 1000, 'due again in 120 s');
});

t('the next poll is conditional and an unchanged feed stores nothing again', async () => {
    const before = await svc.db.prepare('SELECT id, revision, retrieved_at FROM items WHERE source_key = ? ORDER BY id').all(seed.key);
    const revisions = Number((await svc.db.prepare('SELECT COUNT(*) AS n FROM item_revisions').get()).n);
    await reset(seed.key);
    const out = await svc.ingest.run(seed.key);
    const sent = web.hits(FEED_PATH).at(-1).headers;
    assert.strictEqual(sent['if-modified-since'], LAST_MODIFIED);
    assert.strictEqual(sent['if-none-match'], ETAG);
    assert.deepStrictEqual(out.runs.map((r) => [r.state, r.http_status]), [['not_modified', 304]]);
    assert.deepStrictEqual(await svc.db.prepare('SELECT id, revision, retrieved_at FROM items WHERE source_key = ? ORDER BY id').all(seed.key), before);
    assert.strictEqual(Number((await svc.db.prepare('SELECT COUNT(*) AS n FROM item_revisions').get()).n), revisions);
    const r = await row(seed.key);
    assert.strictEqual(Number(r.next_due_at) - Number(r.last_run_at), 120 * 1000);
});

for (const status of ['429', '403']) {
    t(`a ${status} holds the source back 10 minutes, and nothing is asked before then`, async () => {
        await reset(seed.key);
        answer = status;
        const asked = web.hits(FEED_PATH).length;
        const t0 = Date.now();
        const out = await svc.ingest.run(seed.key);
        assert.deepStrictEqual(out.runs.map((r) => r.error_code), [`${status === '429' ? 'upstream' : 'http'}_${status}`]);
        const r = await row(seed.key);
        assert.ok(Number(r.not_before) >= t0 + 10 * 60 * 1000, `not before ${new Date(Number(r.not_before)).toISOString()}`);
        // The scheduler's next pick, at the 120 s poll, is refused here without a request.
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL WHERE key = ?').run(seed.key);
        const again = await svc.ingest.run(seed.key);
        assert.deepStrictEqual(again.runs.map((x) => x.error_code), ['local_rate_limit']);
        assert.strictEqual(web.hits(FEED_PATH).length, asked + 1, 'one request, then none');
        answer = 'feed';
    });
}

t('GET /api/v1/sources: each source has its lag, and the answer keeps the released contract', async () => {
    await svc.jobs.lag.runOnce();
    const res = await request(svc.base, 'GET', '/api/v1/sources', { token: admin() });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.lag.window_days, 7);
    assert.ok(res.body.lag.computed_at);
    // The recorded items were accepted on 12-23: three of them, too few for a number.
    assert.deepStrictEqual(res.body.lag.sources[seed.key], { lag_seconds_p50: null, lag_seconds_p90: null, samples: 3 });
    const v = contracts.validate('sources.source-read-result@1', res.body);
    assert.ok(v.valid, JSON.stringify(v.errors));
    const one = await request(svc.base, 'GET', `/api/v1/sources/${seed.key}`, { token: admin() });
    assert.deepStrictEqual(one.body.lag, res.body.lag.sources[seed.key]);
});

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 86400_000;

/** A fresh database and `put(source, firstSeen, published)`, which inserts in call order (rid follows the calls). */
async function withItems(fn) {
    const testdb = await require('./db').testDb();
    try {
        const db = testdb.db;
        let n = 0;
        const put = (source, firstSeen, published) => db.prepare(`INSERT INTO items (id, source_key, category, identity, kind,
            published_at, content_hash, parser_version, first_seen_at, retrieved_at, change_seq)
            VALUES (@id, @s, 'trade', @id, 'article', @p, 'h', 'v1', @f, @f, @seq)`).run({ id: `itm_${++n}`, s: source, p: published, f: firstSeen, seq: n });
        await fn(db, put);
    } finally {
        await testdb.close();
    }
}

/** Filing i (1-based) of the window: published a second past the hour (none at midnight), seen i minutes later. */
const filing = (i) => {
    const published = NOW - DAY + i * 3600_000 + 1000;
    return [published + i * 60_000, new Date(published).toISOString()];
};

t('the lag numbers from known times: timed items in the window only, null with too few', async () => {
    await withItems(async (db, put) => {
        // Older than the window first (lower rids, as insertion gives them): never counted, whatever their lag.
        for (let i = 0; i < 40; i++) await put('feed-a', NOW - 9 * DAY + i * 60_000, new Date(NOW - 10 * DAY).toISOString());
        // In the window: 20 filings seen 60, 120, … 1200 s after they were published.
        for (let i = 1; i <= 20; i++) await put('feed-a', ...filing(i));
        // Not counted: no time (a date only is stored as midnight UTC), no date at all.
        await put('feed-a', NOW - 3600_000, '2026-12-27T00:00:00.000Z');
        await put('feed-a', NOW - 3600_000, '2026-12-27');
        await put('feed-a', NOW - 3600_000, null);
        // Another source with 19 timed items: too few.
        for (let i = 1; i <= 19; i++) await put('feed-b', NOW - 7200_000 + i, new Date(NOW - 7200_000 - 30_000).toISOString());

        const lag = createLagJob({ db, now: () => NOW });
        assert.deepStrictEqual(lag.of('feed-a'), { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 }, 'nothing before the first pass');
        await lag.runOnce();
        // percentile_cont over 60…1200: the median between the 10th and 11th (600, 660), p90 a tenth past the 18th (1080).
        assert.deepStrictEqual(lag.of('feed-a'), { lag_seconds_p50: 630, lag_seconds_p90: 1086, samples: 20 });
        assert.deepStrictEqual(lag.of('feed-b'), { lag_seconds_p50: null, lag_seconds_p90: null, samples: 19 });
        assert.deepStrictEqual(lag.view(['feed-a', 'feed-c']).sources['feed-c'], { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 });
    });
});

t('lag-out-of-order-records: the window is the rows first seen in it, whatever order they were committed in', async () => {
    await withItems(async (db, put) => {
        // first_seen_at is stamped when a fetch finishes, before parse and commit, and sources run concurrently: filing 1
        // commits first (the lowest rid), then a slow run's 40 rows stamped two hours before the window began, then the rest.
        await put('feed-a', ...filing(1));
        for (let i = 0; i < 40; i++) await put('feed-b', NOW - 7 * DAY - 2 * 3600_000 + i, new Date(NOW - 8 * DAY).toISOString());
        for (let i = 2; i <= 20; i++) await put('feed-a', ...filing(i));
        const lag = createLagJob({ db, now: () => NOW });
        await lag.runOnce();
        assert.deepStrictEqual(lag.of('feed-a'), { lag_seconds_p50: 630, lag_seconds_p90: 1086, samples: 20 });
        assert.deepStrictEqual(lag.of('feed-b'), { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 }, 'outside the window');
    });
});

t('lag-excludes-after-compute-clock: a row first seen after the pass\'s clock is not in the result dated by it', async () => {
    await withItems(async (db, put) => {
        for (let i = 1; i <= 20; i++) await put('feed-a', ...filing(i));
        // Stamped a second after the pass's clock (a fetch that finished while the pass ran), a day late.
        await put('feed-a', NOW + 1000, new Date(NOW + 1000 - DAY).toISOString());
        const lag = createLagJob({ db, now: () => NOW });
        await lag.runOnce();
        assert.strictEqual(lag.view(['feed-a']).computed_at, new Date(NOW).toISOString());
        assert.deepStrictEqual(lag.of('feed-a'), { lag_seconds_p50: 630, lag_seconds_p90: 1086, samples: 20 });
    });
});

t('done', async () => { await web.close(); await svc.stop(); });

t.run();
