'use strict';
/**
 * Overdue sources (12-23: 25 of 76 enabled sources had no success for more than three days, and nothing named them): every
 * enabled fetched source whose last success (or, never having one, its creation) is older than three of its own poll
 * intervals is named with its cause in GET /api/v1/sources, GET /api/v1/health and /api/ready (merchant sources only
 * counted there, as the answer is public), and counted on /metrics. The clock is moved on; the upstream is a stub.
 */
const assert = require('assert');
const nodeHttp = require('http');
const { boot, request, serviceToken, site, sourceDef, rss, suite } = require('./helpers');

const t = suite('overdue');
const ADMIN = serviceToken('network', ['sources.source.manage', 'sources.source.read']);
const HOUR = 3600 * 1000;
let clock = Date.now();
let svc;
let web;

const api = (method, p, opts = {}) => request(svc.base, method, p, { token: ADMIN, ...opts });
const keysOf = (list) => list.map((o) => `${o.key}:${o.cause}`);

t('boot with a clock we move, and five enabled hourly sources plus two that are never overdue', async () => {
    svc = await boot({ now: () => clock });
    await svc.keyLoaded;
    web = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/feed.xml': () => ({ body: rss([{ guid: 'g1', title: 'One', link: 'https://example.org/1' }]) }),
        '/broken.xml': () => ({ status: 500, body: 'no' }),
    });
    const make = async (def) => { const r = await api('POST', '/api/v1/sources', { body: sourceDef(def) }); assert.strictEqual(r.status, 201, r.text); };
    // Stale only after 30 days by its own setting, so its health stays "healthy" while it is overdue.
    await make({ key: 'quiet-feed', endpoints: [`${web.origin}/feed.xml`], stale_after_sec: 30 * 86400 });
    await make({ key: 'broken-feed', endpoints: [`${web.origin}/broken.xml`] });
    await make({ key: 'keyless-feed', endpoints: [`${web.origin}/feed.xml`], auth: { mode: 'bearer', env: 'SOURCES_CRED_NOT_SET_HERE' } });
    await make({ key: 'never-run', endpoints: [`${web.origin}/feed.xml`] });
    await make({ key: 'merchant-shop-example-com-abcd1234', endpoints: [`${web.origin}/broken.xml`] });
    await make({ key: 'fresh-feed', endpoints: [`${web.origin}/feed.xml`] });
    await make({ key: 'off-feed', endpoints: [`${web.origin}/broken.xml`], enabled: false });
    await make({ key: 'by-hand', type: 'manual', endpoints: [] });

    for (const key of ['quiet-feed', 'broken-feed', 'keyless-feed', 'merchant-shop-example-com-abcd1234', 'fresh-feed']) {
        assert.strictEqual((await api('POST', `/api/v1/sources/${key}/fetch`)).status, 200, key);
    }
    const runs = (await api('GET', '/api/v1/runs')).body.runs;
    assert.deepStrictEqual(runs.filter((r) => r.source_key === 'keyless-feed').map((r) => [r.state, r.error_code]), [['disabled', 'credential_missing']]);
    assert.deepStrictEqual((await api('GET', '/api/v1/health')).body.overdue, [], 'nothing is overdue at once');
});

t('three intervals exactly is not overdue yet; a moment more names every one with its cause', async () => {
    clock += 3 * HOUR;
    assert.deepStrictEqual((await api('GET', '/api/v1/health')).body.overdue, []);
    clock += 1000;
    assert.strictEqual((await api('POST', '/api/v1/sources/fresh-feed/fetch')).status, 200);

    const h = await api('GET', '/api/v1/health');
    assert.strictEqual(h.status, 200);
    // Never succeeded first (by key), then the oldest success.
    assert.deepStrictEqual(keysOf(h.body.overdue), [
        'broken-feed:failing', 'keyless-feed:credential_missing', 'merchant-shop-example-com-abcd1234:failing', 'never-run:never_fetched', 'quiet-feed:due',
    ]);
    const quiet = h.body.overdue.find((o) => o.key === 'quiet-feed');
    assert.strictEqual(quiet.last_state, 'ok');
    assert.strictEqual(quiet.poll_interval_sec, 3600);
    assert.strictEqual(Date.parse(quiet.last_success_at) <= clock - 3 * HOUR, true);
    // Its own stale_after_sec (30 days) keeps it "healthy" and out of attention: only overdue names it.
    assert.ok(!h.body.attention.some((a) => a.key === 'quiet-feed'));
    // The missing credential is no failure, so its health status says nothing is wrong beyond staleness.
    assert.strictEqual(h.body.attention.find((a) => a.key === 'keyless-feed').consecutive_failures, 0);

    const list = await api('GET', '/api/v1/sources');
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(list.body.overdue, h.body.overdue, 'the admin list names the same ones');
    for (const s of list.body.sources) assert.ok(!('overdue' in s.health), 'health keeps the sources.source@1 shape');
});

t('/api/ready names them with their cause and only counts the merchant one; /metrics counts them all', async () => {
    const r = await request(svc.base, 'GET', '/api/ready');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.overdue, {
        count: 5, merchant: 1,
        sources: ['broken-feed (failing)', 'keyless-feed (credential_missing)', 'never-run (never_fetched)', 'quiet-feed (due)'],
    });
    assert.ok(!r.text.includes('shop-example'), 'a merchant domain never reaches the public answer');

    const m = await new Promise((resolve, reject) => nodeHttp.get(`${svc.base}/metrics`, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
    }).on('error', reject));
    assert.match(m, /^sources_overdue 5$/m);
});

t('a success takes a source off the list; switching one off does too', async () => {
    web.routes['/broken.xml'] = () => ({ body: rss([{ guid: 'b1', title: 'Back', link: 'https://example.org/b' }]) });
    assert.strictEqual((await api('POST', '/api/v1/sources/broken-feed/fetch')).status, 200);
    assert.strictEqual((await api('PATCH', '/api/v1/sources/never-run', { body: { enabled: false } })).status, 200);
    assert.deepStrictEqual(keysOf((await api('GET', '/api/v1/health')).body.overdue), [
        'keyless-feed:credential_missing', 'merchant-shop-example-com-abcd1234:failing', 'quiet-feed:due',
    ]);
});

t('done', async () => { await web.close(); await svc.stop(); });

t.run();
