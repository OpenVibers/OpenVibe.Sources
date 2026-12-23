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
 *     nothing until every endpoint has been parsed again in full: not on a 304, not after a partial or failed pass;
 *   - then it keeps that hour on top of the window until the switch is a window and an hour old, so an item seen
 *     unchanged just before the switch is not retired before its window has passed;
 *   - a GitHub search counts as parsed in full only once every query of its plan has been answered in full (an answer
 *     marked incomplete_results is not), a run GitHub cut short or answered incompletely retires nothing, and nothing is
 *     retired until every query has been answered again within the window;
 *   - a 304 refreshes what that endpoint listed, so a job two feeds list is still seen through one feed's 304 after the
 *     other dropped it; a 304 after a parse with no listing retires nothing and the next pass parses in full;
 *   - a parse that max_items cut short (and the 304s after it) retires nothing: the jobs past the cap were not seen;
 *     such a 304 still refreshes the jobs that parse listed, so a later complete parse that drops one keeps its window;
 *   - the hold stays until a retirement past the allowance has run, so a failed pass does not drop it and a window
 *     widened afterwards still allows for a stamp sampled before the switch.
 */
const assert = require('assert');
const { boot, site, sourceDef, rss, suite } = require('./helpers');
const github = require('../server/adapters/github');
const feedAdapter = require('../server/adapters/feed');
const sitemapAdapter = require('../server/adapters/sitemap');
const jsonldAdapter = require('../server/adapters/jsonld');
const apiAdapter = require('../server/adapters/api');
const { createGithub } = require('../server/github');

const t = suite('retire');
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
let clock = Date.parse('2026-10-23T00:00:00Z');
let svc;
let web;
let listed;
let status;
let etag;
let more = { status: 200, listed: ['m'], etag: '"m1"' };
let late = [];
// More stub feeds, by name: { status, listed, etag } (no etag: always a full answer).
const feeds = {};
const job = (g) => ({ guid: g, title: `Job ${g}`, link: `https://jobs.example.org/${g}` });
const served = (name) => (req) => {
    const f = feeds[name];
    if (f.status !== 200) return { status: f.status, body: 'down' };
    if (f.etag && req.headers['if-none-match'] === f.etag) return { status: 304 };
    return { headers: { 'Content-Type': 'application/rss+xml', ...(f.etag ? { ETag: f.etag } : {}) }, body: rss(f.listed.map(job)) };
};
const FEEDS = ['two-a', 'two-b', 'capped', 'capped-known', 'widen'];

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
        '/late.xml': () => ({
            headers: { 'Content-Type': 'application/rss+xml' },
            body: rss(late.map((g) => ({ guid: g, title: `Job ${g}`, link: `https://jobs.example.org/${g}` }))),
        }),
        ...Object.fromEntries(FEEDS.map((n) => [`/${n}.xml`, served(n)])),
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
    assert.deepStrictEqual(JSON.parse((await hold()).value).endpoints, urls, 'every endpoint parsed; the switch is still recent');
    assert.deepStrictEqual(await live(key), ['m', 'p', 'q']);
    assert.strictEqual((await removedEvents(key)).length, 0);

    // Retirement works as before once the switch is a window and an hour old: the row is gone.
    clock += 2 * HOUR;
    show(['p'], '"p3"');
    assert.deepStrictEqual(await again(), ['ok', 'not_modified']);
    assert.strictEqual(await hold(), null);
    assert.deepStrictEqual(await live(key), ['m', 'p']);
});

t('switched on a minute after a sampled sighting: the item is not retired before an hour has passed since that sighting', async () => {
    // The review's arithmetic, in minutes: stamped at 0, seen unchanged at 55 (the stamp stays at 0), switched on at 56 with
    // an hour's window, a full baseline at 65 that no longer lists the job. A cutoff of 65 - 60 = 5 would retire it ten
    // minutes after it was last seen.
    const key = 'jobs-sampled';
    const hold = async () => (await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key)) || null;
    const again = async () => {
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
        return (await run(key)).runs.map((r) => r.state);
    };
    const m0 = clock;
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [`${web.origin}/late.xml`] }), 'test');
    late = ['j', 'k'];
    assert.deepStrictEqual(await again(), ['ok']);
    clock = m0 + 55 * MIN;
    assert.deepStrictEqual(await again(), ['ok']);
    assert.ok((await itemsOf(key)).every((i) => Number(i.retrieved_at) === m0), 'seen unchanged at 55: the stamps stay at 0');
    clock = m0 + 56 * MIN;
    await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');

    clock = m0 + 65 * MIN;
    late = ['k'];
    assert.deepStrictEqual(await again(), ['ok']);
    assert.deepStrictEqual(await live(key), ['j', 'k'], 'j was seen ten minutes ago');
    assert.ok(await hold(), 'the baseline is complete, the allowance stays');

    clock = m0 + 115 * MIN;
    assert.deepStrictEqual(await again(), ['ok']);
    assert.deepStrictEqual(await live(key), ['j', 'k'], 'j was seen an hour ago at most');
    assert.strictEqual((await removedEvents(key)).length, 0);

    clock = m0 + 121 * MIN;
    assert.deepStrictEqual(await again(), ['ok']);
    assert.deepStrictEqual(await live(key), ['k'], 'past even the latest sighting the stamp allows: retired');
    assert.strictEqual((await itemsOf(key)).find((i) => i.identity === 'j').removed_reason, 'gone_from_source');

    clock = m0 + 175 * MIN;
    assert.deepStrictEqual(await again(), ['ok']);
    assert.ok(await hold(), 'the cutoff (115) is not yet an hour past the switch (56)');
    clock = m0 + 176 * MIN;
    assert.deepStrictEqual(await again(), ['ok']);
    assert.strictEqual(await hold(), null, 'every stamp from before the switch is now below the earlier cutoff: the row goes');
});

t('a GitHub search: the baseline needs every query of the plan, and a run GitHub cut short retires nothing', async () => {
    const key = 'github-retire';
    const url = 'https://api.github.com/search/repositories?q=stars:%3E10000&sort=stars&order=desc&per_page=100';
    const hold = async () => {
        const row = await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key);
        return row ? JSON.parse(row.value) : null;
    };
    const again = async () => {
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
        return (await run(key)).runs.map((r) => r.state);
    };
    const repo = (full) => github.repoItem({
        full_name: full, html_url: `https://github.com/${full}`, description: full, language: 'Go', stargazers_count: 5,
        created_at: '2026-10-01T00:00:00Z', pushed_at: '2026-10-20T00:00:00Z', owner: { login: full.split('/')[0] },
    }, 1000);
    const keys = github.plan(clock).map((q) => q.key);
    // A stub of the search client (nothing here reaches GitHub): `answered` are the plan's queries this run had answered,
    // and the repositories it lists are those queries' (a: trending, b: top).
    const answer = (answered, limited, gone = []) => async () => {
        const list = [];
        if (answered.includes('trending')) list.push(repo('acme/a'));
        if (answered.includes('top') && !gone.includes('acme/b')) list.push(repo('acme/b'));
        return {
            items: list, stars: [], next: 0, queries: answered.length, lastStatus: 200, bytes: 1, rawBodyHash: 'h',
            notBefore: limited ? clock + MIN : 0, limited, answered, plan: keys,
        };
    };
    const original = svc.ingest.github.fetchQueries;
    try {
        await svc.registry.create(sourceDef({
            key, type: 'api', category: 'code',
            endpoints: [{ url, format: 'json', resolver: 'github', item_kind: 'repository' }],
        }), 'test');
        svc.ingest.github.fetchQueries = answer(keys, false);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);
        await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');

        // The first query is answered, the next is refused: the run is ok with a's query only. b is still listed by the
        // top query, which this run never asked, so the endpoint is not parsed in full and b stays.
        clock += 70 * MIN;
        svc.ingest.github.fetchQueries = answer(['trending'], true);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);
        assert.deepStrictEqual(await hold(), { since: clock - 70 * MIN, endpoints: [], queries: { [url]: ['trending'] } });

        // The rest of the plan, answered on the next run: now every query has been, and the baseline is complete.
        clock += 10 * MIN;
        svc.ingest.github.fetchQueries = answer(keys.filter((k) => k !== 'trending'), false);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual((await hold()).endpoints, [url]);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);

        // Hours later, with the switch long past: a run cut short after the trending query retires nothing, b included...
        clock += 3 * HOUR;
        svc.ingest.github.fetchQueries = answer(['trending'], true);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual((await hold()).endpoints, [url], 'no retirement ran: the hold stays until one does');
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b'], 'a run GitHub cut short did not see the top query');
        // ...and so does a run that asked its share without a refusal: the top query was last answered three hours ago,
        // before the cutoff, so it cannot say whether b is still listed.
        svc.ingest.github.fetchQueries = answer(['trending'], false);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b'], 'b was not looked for within the window');
        // Once every query has been answered again within the window, what none of them lists is retired.
        clock += MIN;
        svc.ingest.github.fetchQueries = answer(keys, false, ['acme/b']);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a']);
        assert.strictEqual(await hold(), null, 'a retirement past the allowance ran to the end: the hold goes');
    } finally {
        svc.ingest.github.fetchQueries = original;
    }
});

// The search client itself (server/github.js) answers here, through a stub fetcher: nothing reaches GitHub. `answerOf(url)`
// gives each query's repositories and its incomplete_results flag.
function searchClient(answerOf) {
    const body = (url) => {
        const { items, incomplete } = answerOf(url);
        return JSON.stringify({ total_count: items.length, incomplete_results: incomplete, items: items.map((full) => ({
            full_name: full, html_url: `https://github.com/${full}`, description: full, language: 'Go', stargazers_count: 5,
            created_at: '2026-10-01T00:00:00Z', pushed_at: '2026-10-20T00:00:00Z', owner: { login: full.split('/')[0] },
        })) });
    };
    const client = createGithub({
        config: { fetch: { userAgent: 'OpenVibeBot/test' }, items: { summaryMax: 1000 }, secrets: {} },
        robots: { check: async () => ({ allowed: true, reason: null, crawlDelaySec: 0 }) },
        spacer: { space: async () => {}, setCrawlDelay() {} },
        now: () => clock, log: { log() {}, warn() {}, error() {} },
        fetcher: { fetchUrl: async (url) => ({ status: 200, body: Buffer.from(body(url)), headers: { 'content-type': 'application/json' }, bytes: 10, finalUrl: url }) },
    });
    // The whole plan in one run, as with a token (budget 20 of 18).
    return (args) => client.fetchQueries({ ...args, budget: github.plan(clock).length });
}

const githubSource = async (key) => {
    await svc.registry.create(sourceDef({
        key, type: 'api', category: 'code',
        endpoints: [{ url: `https://api.github.com/search/repositories?q=stars:%3E10000&k=${key}`, format: 'json', resolver: 'github', item_kind: 'repository' }],
    }), 'test');
    return async () => {
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
        return (await run(key)).runs.map((r) => r.state);
    };
};
const baselineOf = async (key) => {
    const row = await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key);
    return row ? JSON.parse(row.value) : null;
};

t('a GitHub answer marked incomplete_results is not a complete answer: no baseline credit, nothing retired that run', async () => {
    const key = 'github-incomplete';
    let topListsB = true;
    let incomplete = false;
    const original = svc.ingest.github.fetchQueries;
    svc.ingest.github.fetchQueries = searchClient((url) => {
        const top = new URL(url).searchParams.get('q') === 'stars:>10000';
        return { items: top && topListsB ? ['acme/a', 'acme/b'] : ['acme/a'], incomplete };
    });
    try {
        const again = await githubSource(key);
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);
        await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');
        const since = clock;

        // Two hours on, GitHub answers all 18 queries with HTTP 200 and incomplete_results: true, and the top answer happens
        // to leave b out. b may well still be listed: the baseline gets no credit for those answers, and nothing is retired.
        clock += 2 * HOUR;
        topListsB = false;
        incomplete = true;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b'], 'an incomplete answer does not show b is gone');
        assert.deepStrictEqual(await baselineOf(key), {
            since, endpoints: [], queries: { [`https://api.github.com/search/repositories?q=stars:%3E10000&k=${key}`]: [] },
        }, 'not one of the 18 answers counts');

        // Complete answers complete the baseline, still listing b...
        clock += MIN;
        topListsB = true;
        incomplete = false;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.strictEqual(await baselineOf(key), null, 'the switch is past its window and an hour');
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);

        // ...and with the baseline gone, an incomplete pass that leaves b out still retires nothing, even hours later.
        clock += 2 * HOUR;
        topListsB = false;
        incomplete = true;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b'], 'no baseline, still an incomplete answer');

        // A complete pass that leaves b out retires it.
        clock += MIN;
        incomplete = false;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a']);
    } finally {
        svc.ingest.github.fetchQueries = original;
    }
});

t('a GitHub baseline completed after a long pause does not retire what an earlier query listed: it is asked again first', async () => {
    const key = 'github-pause';
    let asked = null;           // the query keys the next run answers (null: all of them)
    let topListsB = true;
    const keyOf = (url) => github.plan(clock).find((q) => github.queryUrl(q) === url).key;
    const client = searchClient((url) => ({ items: keyOf(url) === 'top' && topListsB ? ['acme/a', 'acme/b'] : ['acme/a'], incomplete: false }));
    const original = svc.ingest.github.fetchQueries;
    // A run that answers only `asked`, a share of the plan: the other answers are dropped, as if never asked.
    svc.ingest.github.fetchQueries = async (args) => {
        const out = await client(args);
        if (!asked) return out;
        const items = out.items.filter((i) => asked.includes('top') || i.identity !== 'acme/b');
        return { ...out, items, answered: out.answered.filter((k) => asked.includes(k)) };
    };
    try {
        const again = await githubSource(key);
        assert.deepStrictEqual(await again(), ['ok']);
        await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');
        const keys = github.plan(clock).map((q) => q.key);

        // Every query but trending is answered five minutes after the switch, b listed by top.
        clock += 5 * MIN;
        asked = keys.filter((k) => k !== 'trending');
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual((await baselineOf(key)).queries, { [`https://api.github.com/search/repositories?q=stars:%3E10000&k=${key}`]: asked });

        // Then nothing runs for five hours. The trending query completes the baseline; the top query, which lists b, was last
        // answered long before the cutoff, so b is not retired on its strength.
        clock += 5 * HOUR;
        asked = ['trending'];
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual((await baselineOf(key)).endpoints, [`https://api.github.com/search/repositories?q=stars:%3E10000&k=${key}`],
            'the baseline is complete; no retirement ran, so the hold stays');
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b'], 'b was last looked for five hours ago');

        // The top query asked again: b still listed, it stays (and the retirement that ran releases the hold); dropped from
        // it, it is retired.
        clock += MIN;
        asked = null;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a', 'acme/b']);
        assert.strictEqual(await baselineOf(key), null);
        clock += 2 * HOUR;
        topListsB = false;
        assert.deepStrictEqual(await again(), ['ok']);
        assert.deepStrictEqual(await live(key), ['acme/a']);
    } finally {
        svc.ingest.github.fetchQueries = original;
    }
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

const holdOf = async (key) => {
    const row = await svc.db.prepare("SELECT value FROM source_state WHERE source_key = ? AND name = 'retire_baseline'").get(key);
    return row ? JSON.parse(row.value) : null;
};
const runAgain = async (key) => {
    await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
    return (await run(key)).runs.map((r) => r.state);
};

t('two feeds list the same job: a 304 of one still sees it after the other dropped it', async () => {
    // The review's case: both feeds list j, so j's last run is B's. B drops j, A keeps answering 304. Going by the run, A's
    // 304 refreshed nothing of j, and j was retired while A still listed it.
    const key = 'jobs-two';
    const [a, b] = [`${web.origin}/two-a.xml`, `${web.origin}/two-b.xml`];
    feeds['two-a'] = { status: 200, listed: ['j', 'a'], etag: '"a1"' };
    feeds['two-b'] = { status: 200, listed: ['j', 'b'], etag: '"b1"' };
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [a, b], retire_after_sec: 3600 }), 'test');
    assert.deepStrictEqual(await runAgain(key), ['ok', 'ok']);
    const bRun = (await svc.db.prepare("SELECT id FROM fetch_runs WHERE source_key = ? AND endpoint_url = ? AND state = 'ok'").get(key, b)).id;
    assert.strictEqual((await itemsOf(key)).find((i) => i.identity === 'j').last_fetch_run_id, bRun, "j's last run is B's");

    clock += 30 * MIN;
    feeds['two-b'] = { status: 200, listed: ['b'], etag: '"b2"' };
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'ok']);
    clock += 45 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'not_modified']);
    assert.deepStrictEqual(await live(key), ['a', 'b', 'j'], 'A still lists j: its 304 saw it');
    assert.strictEqual(Number((await itemsOf(key)).find((i) => i.identity === 'j').retrieved_at), clock);

    // A drops j too: once unseen for the window, it is retired.
    feeds['two-a'] = { status: 200, listed: ['a'], etag: '"a2"' };
    assert.deepStrictEqual(await runAgain(key), ['ok', 'not_modified']);
    clock += 61 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'not_modified']);
    assert.deepStrictEqual(await live(key), ['a', 'b']);

    // A 304 after a parse that kept no listing (made before listings were kept) cannot say what it saw: nothing is retired,
    // and the next pass asks without validators and parses in full.
    await svc.db.prepare('UPDATE endpoint_state SET members_run_id = NULL WHERE source_key = ? AND url = ?').run(key, b);
    clock += 2 * HOUR;
    const before = web.hits('/two-b.xml').length;
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'not_modified']);
    assert.deepStrictEqual(await live(key), ['a', 'b'], 'a 304 with no listing retires nothing');
    clock += MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'ok']);
    assert.strictEqual(web.hits('/two-b.xml').slice(before)[1].headers['if-none-match'], undefined);
    assert.deepStrictEqual(await live(key), ['a', 'b']);
    assert.deepStrictEqual(await runAgain(key), ['not_modified', 'not_modified'], 'listed again: back to conditional requests');
});

t('a parse cut short by max_items retires nothing, nor do the 304s after it: a job past the cap was not seen', async () => {
    const key = 'jobs-capped';
    feeds.capped = { status: 200, listed: ['j'], etag: '"c1"' };
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [`${web.origin}/capped.xml`], retire_after_sec: 3600, max_items: 1 }), 'test');
    assert.deepStrictEqual(await runAgain(key), ['ok']);

    // A new job comes first and j moves to second place, past the cap: the parse does not see j, which is still listed.
    clock += 10 * MIN;
    feeds.capped = { status: 200, listed: ['n', 'j'], etag: '"c2"' };
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    clock += 55 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified']);
    clock += 2 * HOUR;
    assert.deepStrictEqual(await runAgain(key), ['not_modified']);
    assert.deepStrictEqual(await live(key), ['j', 'n'], 'j is past the cap, not gone');
    assert.strictEqual((await removedEvents(key)).length, 0);

    // The feed fits the cap again and no longer lists j: a complete parse, and j is retired.
    clock += MIN;
    feeds.capped = { status: 200, listed: ['n'], etag: '"c3"' };
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['n']);
});

t('a 304 after a capped parse still refreshes the jobs that parse listed', async () => {
    // The review's case, in minutes: a with an hour's window, recorded by a capped parse at 0, confirmed by a 304 at 120. Left at
    // 0, a complete feed that first drops a at 121 retired it one minute after the 304 had confirmed it.
    const key = 'jobs-capped-known';
    const m0 = clock;
    feeds['capped-known'] = { status: 200, listed: ['a', 'z'], etag: '"k1"' };
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [`${web.origin}/capped-known.xml`], retire_after_sec: 3600, max_items: 1 }), 'test');
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['a'], 'z is past the cap');

    clock = m0 + 120 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified']);
    assert.strictEqual(Number((await itemsOf(key)).find((i) => i.identity === 'a').retrieved_at), clock, 'the 304 saw a');
    assert.deepStrictEqual(await live(key), ['a'], 'a capped 304 retires nothing');

    clock = m0 + 121 * MIN;
    feeds['capped-known'] = { status: 200, listed: ['z'], etag: '"k2"' };
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['a', 'z'], 'a was seen a minute ago: within its window');
    assert.strictEqual((await removedEvents(key)).length, 0);

    // Unseen for the window since that 304, a is retired.
    clock = m0 + 181 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['not_modified']);
    assert.deepStrictEqual(await live(key), ['z']);
});

t('every adapter that caps a parse says so', async () => {
    const two = rss([job('x'), job('y')]);
    assert.strictEqual(feedAdapter.parse(two, { url: 'https://jobs.example.org/', maxItems: 1 }).truncated, true);
    assert.strictEqual(feedAdapter.parse(two, { url: 'https://jobs.example.org/', maxItems: 2 }).truncated, undefined);
    const urlset = '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        + '<url><loc>https://jobs.example.org/x</loc></url><url><loc>https://jobs.example.org/y</loc></url></urlset>';
    assert.strictEqual(sitemapAdapter.parse(urlset, { url: 'https://jobs.example.org/s.xml', maxItems: 1 }).truncated, true);
    assert.strictEqual(sitemapAdapter.parse(urlset, { url: 'https://jobs.example.org/s.xml', maxItems: 2 }).truncated, undefined);
    const page = `<script type="application/ld+json">${JSON.stringify([
        { '@type': 'NewsArticle', '@id': 'https://jobs.example.org/x', headline: 'X', url: 'https://jobs.example.org/x' },
        { '@type': 'NewsArticle', '@id': 'https://jobs.example.org/y', headline: 'Y', url: 'https://jobs.example.org/y' },
    ])}</script>`;
    assert.strictEqual(jsonldAdapter.parse(page, { url: 'https://jobs.example.org/', maxItems: 2 }).items.length, 2);
    assert.strictEqual(jsonldAdapter.parse(page, { url: 'https://jobs.example.org/', maxItems: 1 }).truncated, true);
    assert.strictEqual(jsonldAdapter.parse(page, { url: 'https://jobs.example.org/', maxItems: 2 }).truncated, undefined);
    const endpoint = { url: 'https://jobs.example.org/api', format: 'json', items_path: 'jobs', item_kind: 'job', fields: { identity: 'id', title: 'title' } };
    const body = JSON.stringify({ jobs: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }] });
    assert.strictEqual(apiAdapter.parse(body, { url: endpoint.url, endpoint, maxItems: 2 }).items.length, 2);
    assert.strictEqual(apiAdapter.parse(body, { url: endpoint.url, endpoint, maxItems: 1 }).truncated, true);
    assert.strictEqual(apiAdapter.parse(body, { url: endpoint.url, endpoint, maxItems: 2 }).truncated, undefined);
});

t('a failed pass keeps the hold: a window widened afterwards still allows for a stamp sampled before the switch', async () => {
    // The review's arithmetic, in minutes: stamped at 0, seen unchanged at 55, switched on at 56 with an hour's window, a full
    // baseline at 65 without j, a 503 at 176, the window widened to 180 minutes, a good pass at 201. Dropping the hold at the
    // 503 removed j at 201, 146 minutes after it was last seen.
    const key = 'jobs-widen';
    const m0 = clock;
    feeds.widen = { status: 200, listed: ['j', 'k'], etag: null };
    await svc.registry.create(sourceDef({ key, category: 'jobs', endpoints: [`${web.origin}/widen.xml`] }), 'test');
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    clock = m0 + 55 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.ok((await itemsOf(key)).every((i) => Number(i.retrieved_at) === m0), 'seen unchanged at 55: the stamps stay at 0');
    clock = m0 + 56 * MIN;
    await svc.registry.patch(key, { retire_after_sec: 3600 }, 'test');
    clock = m0 + 65 * MIN;
    feeds.widen.listed = ['k'];
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.ok(await holdOf(key));

    clock = m0 + 176 * MIN;
    feeds.widen.status = 503;
    assert.deepStrictEqual(await runAgain(key), ['http_error']);
    assert.ok(await holdOf(key), 'a failed pass retired nothing: the hold stays');
    feeds.widen.status = 200;
    await svc.registry.patch(key, { retire_after_sec: 3 * 3600 }, 'test');

    clock = m0 + 201 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['j', 'k'], 'j was seen 146 minutes ago, inside the 180-minute window');
    clock = m0 + 236 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['j', 'k'], 'its stamp (0) allows a sighting as late as 60, 176 minutes ago');
    clock = m0 + 241 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.deepStrictEqual(await live(key), ['k'], 'past even the latest sighting the stamp allows: retired');
    assert.ok(await holdOf(key));

    // The cutoff a step past the switch (296 - 180 = 116 = 56 + 60), and the retirement there runs to the end: the row goes.
    clock = m0 + 296 * MIN;
    assert.deepStrictEqual(await runAgain(key), ['ok']);
    assert.strictEqual(await holdOf(key), null);
    assert.deepStrictEqual(await live(key), ['k']);
});

t('close', async () => {
    await web.close();
    await svc.stop();
});

t.run();
