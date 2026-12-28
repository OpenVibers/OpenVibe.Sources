'use strict';
/**
 * sec-submissions (server/sec-submissions.js): the watched companies' SEC submissions, round after round, through the one
 * shared SEC limit (server/spacer.js). Recorded answers only (test/fixtures/sec/submissions-*.json, data.sec.gov on
 * 2026-12-28, trimmed to three filings each; xbrlrss.all.xml from sec-filings-poll); nothing here calls the SEC.
 */
const assert = require('assert');
const { boot, request, site, serviceToken, fixture, suite } = require('./helpers');
const { createSpacer } = require('../server/spacer');
const { createItems } = require('../server/items');
const { createSecSubmissions, filingItems } = require('../server/sec-submissions');
const { validateSource } = require('../server/registry');

const t = suite('sec-watched-companies');
const seeds = require('../seeds/sources.json').sources;
const seed = seeds.find((s) => s.key === 'sec-submissions');
const feedSeed = seeds.find((s) => s.key === 'sec-xbrl-filings');
const list = require('../seeds/sec-watch.json');
const APPLE = '0000320193';
const CITI = '0000831001';
const OTHER = '0000789019';
const record = (cik) => JSON.parse(fixture(`sec/submissions-CIK${cik}.json`));
// A company's answer before its newest filing: the recorded record without its first row.
const before = (doc) => ({ ...doc, filings: { ...doc.filings, recent: Object.fromEntries(Object.entries(doc.filings.recent).map(([k, v]) => [k, v.slice(1)])) } });
const FEED_PATH = '/Archives/edgar/xbrlrss.all.xml';
const CITI_ZIP = 'https://www.sec.gov/Archives/edgar/data/831001/000095010326019775/0000950103-26-019775-xbrl.zip';

t('the seed: an api source, off, and a list of 100 US companies from company_tickers.json with its date', () => {
    const rec = validateSource(seed);
    assert.strictEqual(rec.enabled, false);
    assert.strictEqual(rec.endpoints[0].url, 'https://data.sec.gov/submissions/');
    assert.strictEqual(rec.endpoints[0].resolver, 'sec-submissions');
    assert.strictEqual(list.source_url, 'https://www.sec.gov/files/company_tickers.json');
    assert.match(list.as_of, /^\d{4}-\d{2}-\d{2}$/);
    const ciks = list.companies.map((c) => c.cik);
    assert.strictEqual(new Set(ciks).size, 100);
    assert.ok(ciks.every((c) => /^\d{10}$/.test(c)));
    assert.ok(!/@/.test(JSON.stringify(list)) && !/@/.test(JSON.stringify(seed)), 'no one\'s address');
});

t('the limiter under a list of 500: SEC hosts together at most 4 a second, a round in about 125 s, other hosts as before', async () => {
    const testdb = await require('./db').testDb();
    try {
        let clock = Date.parse('2026-12-28T15:00:00Z');
        const now = () => clock;
        // A sleep moves the clock on the next turn of the event loop, after the caller that got its slot has noted the time.
        const spacer = createSpacer({ hostMinIntervalMs: 1000, shared: { 'sec.gov': 250 }, now, wait: (ms) => new Promise((r) => setImmediate(() => { clock += ms; r(); })) });
        const asked = [];
        const fetcher = { fetchUrl: async (url) => {
            asked.push(clock);
            const cik = /CIK(\d{10})/.exec(url)[1];
            return { status: 200, headers: { 'content-type': 'application/json' }, bytes: 10, body: Buffer.from(JSON.stringify({ cik, name: 'X', filings: { recent: { accessionNumber: [] } } })) };
        } };
        const items = createItems({ db: testdb.db, emitEvent: async () => {}, now });
        const sec = createSecSubmissions({ db: testdb.db, items, fetcher, robots: { check: async () => ({ allowed: true }) }, spacer, now, log: { warn() {} } });
        const ciks = Array.from({ length: 500 }, (_, i) => String(1000 + i).padStart(10, '0'));
        await assert.rejects(sec.putList('sec-submissions', { ciks: [...ciks, '0000000999'] }), /at most 500/);
        await sec.putList('sec-submissions', { ciks });
        // The XBRL feed and robots.txt on www.sec.gov ask at the same time: they take turns in the same slot.
        const others = [];
        const feed = (async () => { for (let i = 0; i < 20; i++) { await spacer.space('www.sec.gov', 0); others.push(clock); } })();
        const t0 = clock;
        const out = await sec.round({ key: 'sec-submissions' }, { url: 'https://data.sec.gov/submissions/' }, { runId: 'frn_test' });
        await feed;
        assert.strictEqual(out.state, 'ok');
        assert.strictEqual(asked.length, 500);
        const all = [...asked, ...others].sort((a, b) => a - b);
        for (let i = 4; i < all.length; i++) assert.ok(all[i] - all[i - 4] >= 1000, `5 SEC requests within a second at ${i}`);
        const took = asked.at(-1) - t0;
        assert.ok(took >= 129_000 && took <= 131_000, `the round took ${took} ms (500 + 20 requests at 250 ms)`);
        // Not an SEC host: the 1 s host minimum still holds.
        const a = clock; await spacer.space('example.org'); await spacer.space('example.org');
        assert.strictEqual(clock - a, 1000);
    } finally {
        await testdb.close();
    }
});

t('new against the mark: a filing accepted in the same second is still new; one without XBRL is keyed by its index page', () => {
    const citi = record(CITI);
    const r = citi.filings.recent;
    r.acceptanceDateTime[1] = r.acceptanceDateTime[0];            // two 424B2s accepted in one second, seen one at a time
    const mark = [Date.parse(r.acceptanceDateTime[0]), [r.accessionNumber[1]]];
    const out = filingItems(citi, mark);
    assert.deepStrictEqual(out.items.map((i) => i.fields.accession), [r.accessionNumber[0]]);
    assert.deepStrictEqual(out.mark, [mark[0], [r.accessionNumber[1], r.accessionNumber[0]]]);
    assert.deepStrictEqual(filingItems(citi, out.mark).items, [], 'nothing new the next time');
    const apple = record(APPLE);
    const a = apple.filings.recent;
    const made = filingItems(apple, [Date.parse(a.acceptanceDateTime[2]), [a.accessionNumber[2]]]).items;
    assert.deepStrictEqual(made.map((i) => [i.summary, i.published_at]), [['8-K', '2026-11-02T21:30:23.000Z'], ['4', '2026-10-29T22:30:14.000Z']]);
    assert.strictEqual(made[1].identity, `https://www.sec.gov/Archives/edgar/data/320193/${a.accessionNumber[1].replace(/-/g, '')}/${a.accessionNumber[1]}-index.htm`);
    assert.strictEqual(made[1].fields.items, undefined, 'item numbers are an 8-K\'s');
    assert.strictEqual(filingItems(apple, null).items.length, 0, 'a first answer makes nothing');
});

t('an acceptanceDateTime that names no real moment is left out and moves no mark; 28 February is kept to the second', () => {
    const apple = record(APPLE);
    const a = apple.filings.recent;
    const mark = [Date.parse('2024-01-01T00:00:00.000Z'), []];   // all three filings, and each February one below, are newer
    const dated = (when) => { const doc = record(APPLE); doc.filings.recent.acceptanceDateTime[0] = when; return filingItems(doc, mark); };
    // Date.parse makes 3 March of 31 February; SEC never accepted a filing then.
    for (const bad of ['2026-02-31T21:30:23.000Z', '2026-02-29T21:30:23.000Z', '2026-04-31T21:30:23.000Z', '2026-02-28T24:00:00.000Z',
        '2026-02-28T21:60:23.000Z', '2026-13-01T21:30:23.000Z', '2026-02-28', 'Sat, 28 Feb 2026 21:30:23 GMT', '', null, 1772314223000]) {
        const out = dated(bad);
        assert.deepStrictEqual(out.items.map((i) => i.fields.accession), a.accessionNumber.slice(1), `${JSON.stringify(bad)} is not a filing time`);
        assert.deepStrictEqual(out.mark, [Date.parse(a.acceptanceDateTime[1]), [a.accessionNumber[1]]], `${JSON.stringify(bad)} moves no mark`);
        assert.strictEqual(out.rejected, 1, `${JSON.stringify(bad)} is counted, not taken as nothing new`);
    }
    for (const [good, iso] of [['2026-02-28T21:30:23.000Z', '2026-02-28T21:30:23.000Z'], ['2024-02-29T21:30:23.000Z', '2024-02-29T21:30:23.000Z'],
        ['2026-02-28T23:59:59Z', '2026-02-28T23:59:59.000Z']]) {
        const out = dated(good);
        assert.deepStrictEqual(out.items.map((i) => [i.fields.accession, i.published_at]), [[a.accessionNumber[0], iso], [a.accessionNumber[1], a.acceptanceDateTime[1]], [a.accessionNumber[2], a.acceptanceDateTime[2]]], good);
        assert.deepStrictEqual(out.mark, [Date.parse(a.acceptanceDateTime[1]), [a.accessionNumber[1]]]);
        assert.strictEqual(out.rejected, 0);
    }
    // Its filingDate is the same kind of day: one that does not exist is null, never a rolled-over or raw string.
    const doc = record(APPLE);
    doc.filings.recent.filingDate[0] = '2026-02-31';
    doc.filings.recent.filingDate[1] = '2026-02-28';
    doc.filings.recent.filingDate[2] = '2026-1-22';
    assert.deepStrictEqual(filingItems(doc, mark).items.map((i) => i.fields.filing_date), [null, '2026-02-28', null]);
});

t('a round counts and logs a filing left out for its acceptance time, and makes no item of it', async () => {
    const testdb = await require('./db').testDb();
    try {
        const now = () => Date.parse('2026-12-28T15:00:00Z');
        const doc = record(APPLE);
        const answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: 10, body: Buffer.from(JSON.stringify(doc)) });
        const warned = [];
        const sec = createSecSubmissions({ db: testdb.db, items: createItems({ db: testdb.db, emitEvent: async () => {}, now }), fetcher: { fetchUrl: async () => answer() },
            robots: { check: async () => ({ allowed: true }) }, spacer: { space: async () => {} }, now, log: { warn: (m) => warned.push(m) } });
        await sec.putList('sec-submissions', { ciks: [APPLE] });
        const go = () => sec.round({ key: 'sec-submissions', category: seed.category }, { url: 'https://data.sec.gov/submissions/' }, { runId: 'frn_test' });
        const r = doc.filings.recent;
        const keep = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.slice()]));
        for (const k of Object.keys(r)) r[k] = r[k].slice(1);       // the first answer marks 2026-10-29
        assert.strictEqual((await go()).counts.skipped, 0);
        for (const k of Object.keys(r)) r[k] = keep[k];
        r.acceptanceDateTime[0] = '2026-02-31T21:30:23.000Z';        // newer than nothing: Date.parse would say 3 March
        r.acceptanceDateTime[1] = '2026-12-01T10:00:00.000Z';        // a real new one beside it
        const out = await go();
        assert.strictEqual(out.state, 'ok');
        assert.deepStrictEqual([out.counts.seen, out.counts.created, out.counts.skipped], [1, 1, 1]);
        assert.deepStrictEqual(warned, [`[sec-submissions] ${APPLE}: 1 filing(s) without a valid accession or acceptance time left out`]);
        const rows = await testdb.db.prepare(`SELECT published_at FROM items WHERE source_key = 'sec-submissions'`).all();
        assert.deepStrictEqual(rows.map((x) => x.published_at), ['2026-12-01T10:00:00.000Z'], 'no item dated 3 March');
    } finally {
        await testdb.close();
    }
});

let svc;
let web;
const answers = { [APPLE]: before(record(APPLE)), [CITI]: before(record(CITI)), [OTHER]: null };
const refusals = {};
const admin = () => serviceToken('trade', ['sources.source.read', 'sources.source.manage']);
const reader = () => serviceToken('news', ['sources.source.read']);
const reset = async (key) => await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
const items = async () => await svc.db.prepare(`SELECT id, source_key, identity, published_at, fields, first_seen_at FROM items
    WHERE source_key IN ('sec-submissions', 'sec-xbrl-filings') ORDER BY id`).all();

t('boot: the seed and the XBRL feed, both on a stub answering like SEC', async () => {
    const routes = { [FEED_PATH]: () => ({ headers: { 'Content-Type': 'text/xml' }, body: fixture('sec/xbrlrss.all.xml') }) };
    for (const cik of [APPLE, CITI, OTHER]) {
        routes[`/submissions/CIK${cik}.json`] = () => {
            if (refusals[cik]) return refusals[cik];
            if (!answers[cik]) return { status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' };
            return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answers[cik]) };
        };
    }
    web = await site(routes);
    svc = await boot();
    for (const def of [{ ...seed, endpoints: [{ ...seed.endpoints[0], url: `${web.origin}/submissions/` }] }, { ...feedSeed, endpoints: [web.origin + FEED_PATH] }]) {
        const res = await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: { ...def, min_interval_ms: 0, enabled: true } });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
});

t('the list: the seed with its date until a service sends one; PUT replaces it, at most 500, CIKs only', async () => {
    const path = '/api/v1/sources/sec-submissions/watchlist';
    const got = await request(svc.base, 'GET', path, { token: reader() });
    assert.strictEqual(got.status, 200);
    assert.deepStrictEqual([got.body.watchlist.origin, got.body.watchlist.as_of, got.body.watchlist.ciks.length], ['seed', list.as_of, 100]);
    assert.strictEqual((await request(svc.base, 'PUT', path, { token: reader(), body: { ciks: [APPLE] } })).status, 403);
    assert.strictEqual((await request(svc.base, 'PUT', path, { token: admin(), body: { ciks: ['NVDA'] } })).status, 422);
    assert.strictEqual((await request(svc.base, 'PUT', path, { token: admin(), body: { ciks: Array.from({ length: 501 }, (_, i) => i + 1) } })).status, 422);
    assert.strictEqual((await request(svc.base, 'GET', '/api/v1/sources/sec-xbrl-filings/watchlist', { token: reader() })).status, 404);
    const put = await request(svc.base, 'PUT', path, { token: admin(), body: { ciks: [320193, `CIK${CITI}`, OTHER, APPLE] } });
    assert.strictEqual(put.status, 200);
    assert.deepStrictEqual([put.body.watchlist.origin, put.body.watchlist.ciks], ['service', [APPLE, CITI, OTHER]]);
    assert.deepStrictEqual((await request(svc.base, 'GET', path, { token: reader() })).body.watchlist.ciks, [APPLE, CITI, OTHER]);
});

t('a first answer only marks where the company is; the next round makes an item of each newer filing', async () => {
    const first = await svc.ingest.run('sec-submissions');
    assert.deepStrictEqual(first.runs.map((r) => [r.state, r.items_created]), [['ok', 0]]);
    assert.match(first.runs[0].detail, /3 of 3 companies asked, 1 failed/);
    assert.deepStrictEqual(await items(), []);
    answers[APPLE] = record(APPLE);
    answers[CITI] = record(CITI);
    await reset('sec-submissions');
    const second = await svc.ingest.run('sec-submissions');
    assert.deepStrictEqual(second.runs.map((r) => [r.state, r.items_created]), [['ok', 2]]);
    const apple = (await items()).find((r) => JSON.parse(r.fields).cik === APPLE);
    // The filing page says "Accepted 2026-11-02 16:30:23", New York time (EST): 21:30:23 UTC, as SEC's acceptanceDateTime.
    assert.strictEqual(apple.published_at, '2026-11-02T21:30:23.000Z');
    assert.strictEqual(apple.identity, 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000024/0000320193-26-000024-xbrl.zip');
    const f = JSON.parse(apple.fields);
    assert.deepStrictEqual([f.form_type, f.accession, f.items], ['8-K', '0000320193-26-000024', ['2.02', '9.01']]);
});

t('no double item: the XBRL feed lists the 424B2 sec-submissions saw first, and it stays one item', async () => {
    const out = await svc.ingest.run('sec-xbrl-filings');
    assert.deepStrictEqual(out.runs.map((r) => [r.state, r.items_created, r.items_unchanged]), [['ok', 2, 1]]);
    const citi = (await items()).filter((r) => r.identity === CITI_ZIP);
    assert.deepStrictEqual(citi.map((r) => r.source_key), ['sec-submissions']);
    // The feed's own date for it (pubDate "Wed, 23 Dec 2026 17:30:55 EST") is the same moment.
    assert.strictEqual(citi[0].published_at, '2026-12-23T22:30:55.000Z');
});

t('no double item the other way round: the feed first, then sec-submissions finds its item', async () => {
    await svc.db.prepare(`DELETE FROM items WHERE identity = ?`).run(CITI_ZIP);
    await svc.db.prepare(`DELETE FROM source_state WHERE source_key = 'sec-submissions' AND name = 'seen_through'`).run();
    answers[CITI] = before(record(CITI));
    await reset('sec-submissions');
    await svc.ingest.run('sec-submissions');                      // marks
    await reset('sec-xbrl-filings');
    await svc.db.prepare(`DELETE FROM endpoint_state WHERE source_key = 'sec-xbrl-filings'`).run();
    assert.strictEqual((await svc.ingest.run('sec-xbrl-filings')).runs[0].items_created, 1);
    answers[CITI] = record(CITI);
    await reset('sec-submissions');
    const out = await svc.ingest.run('sec-submissions');
    assert.deepStrictEqual(out.runs.map((r) => [r.items_created, r.items_unchanged]), [[0, 1]]);
    assert.deepStrictEqual((await items()).filter((r) => r.identity === CITI_ZIP).map((r) => r.source_key), ['sec-xbrl-filings']);
});

t('the lag per source names sec-submissions', async () => {
    await svc.jobs.lag.runOnce();
    const res = await request(svc.base, 'GET', '/api/v1/sources', { token: admin() });
    assert.strictEqual(res.body.lag.sources['sec-submissions'].samples, 1);
});

t('a 429 ends the round and the wait grows with each refusal; Retry-After decides when sent', async () => {
    const row = async () => await svc.db.prepare(`SELECT * FROM sources WHERE key = 'sec-submissions'`).get();
    refusals[CITI] = { status: 429 };
    const waits = [];
    for (let i = 0; i < 2; i++) {
        await reset('sec-submissions');
        const asked = web.hits(`/submissions/CIK${OTHER}.json`).length;
        const t0 = Date.now();
        const out = await svc.ingest.run('sec-submissions');
        assert.deepStrictEqual(out.runs.map((r) => [r.state, r.error_code]), [['rate_limited', 'upstream_429']]);
        assert.strictEqual(web.hits(`/submissions/CIK${OTHER}.json`).length, asked, 'the round stopped at the 429');
        waits.push(Number((await row()).not_before) - t0);
    }
    assert.ok(waits[0] >= 10 * 60_000 && waits[0] < 11 * 60_000, `first wait ${waits[0]}`);
    assert.ok(waits[1] >= 20 * 60_000 && waits[1] < 21 * 60_000, `second wait ${waits[1]}`);
    // Asked again before then: refused here, without a request.
    await svc.db.prepare(`UPDATE sources SET last_request_at = NULL WHERE key = 'sec-submissions'`).run();
    assert.deepStrictEqual((await svc.ingest.run('sec-submissions')).runs.map((r) => r.error_code), ['local_rate_limit']);
    refusals[CITI] = { status: 403, headers: { 'Retry-After': '30' }, body: 'Request Rate Threshold Exceeded' };
    await reset('sec-submissions');
    const t0 = Date.now();
    assert.deepStrictEqual((await svc.ingest.run('sec-submissions')).runs.map((r) => r.error_code), ['http_403']);
    const w = Number((await row()).not_before) - t0;
    assert.ok(w >= 29_000 && w < 31_000, `Retry-After wait ${w}`);
    delete refusals[CITI];
});

t('done', async () => { await web.close(); await svc.stop(); });

t.run();
