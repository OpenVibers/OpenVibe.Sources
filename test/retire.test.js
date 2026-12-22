'use strict';
/**
 * retire_after_sec (sources.source@1, openvibe-contracts 0.211.0; plan 2026-10-22, track F2): a source of jobs or
 * listings retires what its feed stopped showing, so a consumer following the change feed learns the job is gone.
 *   - the registry takes an hour to a year, or null, and keeps it across a patch;
 *   - after a good run, an item not seen for that long is removed as gone_from_source (a change, an event);
 *   - an item seen within the window stays; a 304 counts as seeing again what the last good parse saw;
 *   - a failed run retires nothing, and a source without the setting keeps every item;
 *   - like any removal it is sticky: the item showing up again does not bring it back;
 *   - switched on for a source that had it off (whose unchanged items were stamped at most once an hour), it retires
 *     nothing until every endpoint has been parsed again in full: not on a 304, not after a partial or failed pass.
 */
const assert = require('assert');
const { boot, site, sourceDef, rss, suite } = require('./helpers');

const t = suite('retire');
const HOUR = 3600 * 1000;
let clock = Date.parse('2026-10-23T00:00:00Z');
let svc;
let web;
let listed;
let status;
let etag;
let more = { status: 200, listed: ['m'], etag: '"m1"' };

const feed = () => rss(listed.map((g) => ({ guid: g, title: `Job ${g}`, link: `https://jobs.example.org/${g}` })));
const run = async (key) => await svc.ingest.run(key, { trigger: 'manual' });
const itemsOf = async (key) => await svc.db.prepare('SELECT * FROM items WHERE source_key = ? ORDER BY identity').all(key);
const live = async (key) => (await itemsOf(key)).filter((i) => !i.removed_at).map((i) => i.identity);
const removedEvents = async (key) => (await svc.db.prepare('SELECT envelope FROM service_outbox ORDER BY id').all())
    .map((r) => r.envelope).filter((e) => e.event_type === 'sources.item.removed' && e.payload.source_key === key);
const show = (guids, tag) => { listed = guids; etag = tag; status = 200; };

t('boot', async () => {
    svc = await boot({ now: () => clock });
    web = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/jobs.xml': (req) => {
            if (status !== 200) return { status, body: 'down' };
            if (etag && req.headers['if-none-match'] === etag) return { status: 304 };
            return { headers: { 'Content-Type': 'application/rss+xml', ETag: etag }, body: feed() };
        },
        '/more.xml': (req) => {
            if (more.status !== 200) return { status: more.status, body: 'down' };
            if (req.headers['if-none-match'] === more.etag) return { status: 304 };
            const body = rss(more.listed.map((g) => ({ guid: g, title: `Job ${g}`, link: `https://jobs.example.org/${g}` })));
            return { headers: { 'Content-Type': 'application/rss+xml', ETag: more.etag }, body };
        },
    });
});

t('the registry takes an hour to a year or null, and a patch keeps it', async () => {
    for (const bad of [3599, 365 * 86400 + 1, 1.5, '3600']) {
        await assert.rejects(svc.registry.create(sourceDef({ endpoints: [`${web.origin}/jobs.xml`], retire_after_sec: bad }), 'test'), /retire_after_sec/);
    }
    const plain = await svc.registry.create(sourceDef({ endpoints: [`${web.origin}/jobs.xml`] }), 'test');
    assert.strictEqual(svc.registry.view(plain).retire_after_sec, null);
    const row = await svc.registry.create(sourceDef({ key: 'jobs-a', category: 'jobs', endpoints: [`${web.origin}/jobs.xml`], retire_after_sec: 3600 }), 'test');
    assert.strictEqual(svc.registry.view(row).retire_after_sec, 3600);
    const patched = await svc.registry.patch('jobs-a', { name: 'Jobs A' }, 'test');
    assert.strictEqual(svc.registry.view(patched).retire_after_sec, 3600, 'a patch that does not name it keeps it');
});

t('an item the feed stopped showing is retired once unseen for the window, as gone_from_source', async () => {
    show(['a', 'b', 'c'], '"1"');
    assert.deepStrictEqual((await run('jobs-a')).runs.map((r) => r.state), ['ok']);
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'b', 'c']);

    clock += 0.5 * HOUR;
    show(['a', 'c'], '"2"');
    await run('jobs-a');
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'b', 'c'], 'b was seen half an hour ago: it stays');

    clock += 0.6 * HOUR;
    show(['a', 'c'], '"3"');
    await run('jobs-a');
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'c']);
    const b = (await itemsOf('jobs-a')).find((i) => i.identity === 'b');
    assert.strictEqual(b.removed_reason, 'gone_from_source');
    const events = await removedEvents('jobs-a');
    assert.deepStrictEqual(events.map((e) => [e.payload.item_id, e.payload.reason]), [[b.id, 'gone_from_source']]);

    // The change feed carries it after everything before it, so a consumer following it removes the job.
    const page = await svc.items.list({ source: 'jobs-a', includeRemoved: true });
    const last = page.items[page.items.length - 1];
    assert.deepStrictEqual([last.id, last.removed && last.removed.reason], [b.id, 'gone_from_source']);
});

t('a 304 counts as seeing again what the last good parse saw', async () => {
    clock += 5 * HOUR;
    const out = await run('jobs-a');
    assert.deepStrictEqual(out.runs.map((r) => r.state), ['not_modified']);
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'c'], 'the feed did not change: nothing is gone');
    for (const i of (await itemsOf('jobs-a')).filter((x) => !x.removed_at)) assert.strictEqual(Number(i.retrieved_at), clock);
});

t('a failed run retires nothing', async () => {
    clock += 5 * HOUR;
    status = 503;
    assert.deepStrictEqual((await run('jobs-a')).runs.map((r) => r.state), ['http_error']);
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'c']);
});

t('retirement is sticky: the item showing up again stays removed', async () => {
    await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run('jobs-a');
    show(['a', 'b', 'c'], '"4"');
    const [r] = (await run('jobs-a')).runs;
    assert.strictEqual(r.state, 'ok');
    assert.deepStrictEqual(await live('jobs-a'), ['a', 'c']);
    assert.strictEqual(r.items_skipped, 1);
});

t('a source without the setting keeps every item, however long ago it was seen', async () => {
    const row = await svc.registry.create(sourceDef({ key: 'news-keep', endpoints: [`${web.origin}/jobs.xml`] }), 'test');
    assert.strictEqual(svc.registry.view(row).retire_after_sec, null);
    show(['x', 'y'], '"5"');
    await run('news-keep');
    clock += 400 * 24 * HOUR;
    show(['x'], '"6"');
    await run('news-keep');
    assert.deepStrictEqual(await live('news-keep'), ['x', 'y']);
    assert.strictEqual((await removedEvents('news-keep')).length, 0);
});

t('switched on after sampled stamps: nothing still listed is retired, through a 304, a partial pass and a failure', async () => {
    const key = 'jobs-late';
    const urls = [`${web.origin}/jobs.xml?late`, `${web.origin}/more.xml`];
    const hold = async () => (await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key)) || null;
    const again = async () => {
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
        return (await run(key)).runs.map((r) => r.state);
    };
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: urls }), 'test');
    show(['p', 'q'], '"p1"');
    more = { status: 200, listed: ['m'], etag: '"m1"' };
    assert.deepStrictEqual(await again(), ['ok', 'ok']);
    const t0 = clock;

    // Twenty minutes later both feeds answer in full with the same items: unchanged, so not stamped (at most once an hour);
    // the items keep the first run while the endpoints' last good parse is the second.
    clock += 20 * 60 * 1000;
    show(['p', 'q'], '"p2"');
    more.etag = '"m2"';
    assert.deepStrictEqual(await again(), ['ok', 'ok']);
    assert.ok((await itemsOf(key)).every((i) => Number(i.retrieved_at) === t0), 'sampled: the stamps stayed at the first run');

    await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');
    assert.deepStrictEqual(JSON.parse((await hold()).value).endpoints, [], 'switching it on holds retirement');
    const before = web.hits('/jobs.xml').length;

    // A partial pass: the jobs feed is asked without its validators (a 304 would not say what it lists now) and parsed in
    // full; the other feed fails. Nothing is retired and the hold stays, with the feed that was parsed.
    clock += 70 * 60 * 1000;
    more.status = 503;
    assert.deepStrictEqual(await again(), ['ok', 'http_error']);
    assert.strictEqual(web.hits('/jobs.xml').slice(before)[0].headers['if-none-match'], undefined);
    assert.deepStrictEqual(JSON.parse((await hold()).value).endpoints, [urls[0]]);
    assert.deepStrictEqual(await live(key), ['m', 'p', 'q']);

    // The jobs feed answers 304 (its fresh parse saw p and q), the other is parsed in full: the baseline is complete and
    // retirement runs, more than an hour after p and q were last stamped before the switch. Nothing still listed goes.
    clock += 10 * 60 * 1000;
    more.status = 200;
    assert.deepStrictEqual(await again(), ['not_modified', 'ok']);
    assert.strictEqual(await hold(), null, 'every endpoint parsed: the hold is gone');
    assert.deepStrictEqual(await live(key), ['m', 'p', 'q']);
    assert.strictEqual((await removedEvents(key)).length, 0);

    // Retirement works as before once the hold is gone.
    clock += 2 * HOUR;
    show(['p'], '"p3"');
    assert.deepStrictEqual(await again(), ['ok', 'not_modified']);
    assert.deepStrictEqual(await live(key), ['m', 'p']);
});

t('a hold is written only when the setting is switched on, and a pass that fails everywhere keeps it', async () => {
    const key = 'jobs-switch';
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [`${web.origin}/more.xml?switch`], retire_after_sec: 3600 }), 'test');
    const hold = async () => (await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key)) || null;
    assert.strictEqual(await hold(), null, 'created with it on: every stamp is exact from the start');
    await svc.registry.patch(key, { retire_after_sec: 7200 }, 'test');
    assert.strictEqual(await hold(), null, 'a new window on a source that already retires');
    await svc.registry.patch(key, { retire_after_sec: null }, 'test');
    await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');
    assert.ok(await hold(), 'off, then on again');
    await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
    more.status = 503;
    assert.deepStrictEqual((await run(key)).runs.map((r) => r.state), ['http_error']);
    assert.deepStrictEqual(JSON.parse((await hold()).value).endpoints, []);
    more.status = 200;
});

t('close', async () => {
    await web.close();
    await svc.stop();
});

t.run();
