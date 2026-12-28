'use strict';
/**
 * The terms watch (server/terms.js): a page's sentences about using its data, as a set, so a new menu or a moved paragraph is no change and a new
 * rule is; what was added and removed; a page that cannot be read; attention that ends when somebody reads the page again; a few pages at a time,
 * each once a week; the gauge and the API. A fake fetcher and made-up sources; no network.
 *
 *   node test/terms.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
const { createTermsWatch, sentencesOf, hashOf } = require('../server/terms');
const { createJobs } = require('../server/jobs');
const rights = require('openvibe-sdk/data-rights');

const DAY = 86_400_000;
const page = (body, menu = 'Home Pricing') => `<html><head><style>.store{}</style><script>var license = "commercial";</script></head><body><nav>${menu} Commercial license offers for you and everyone</nav><main>${body}</main><footer>Licensed to no one, all rights reserved ${Math.random()}</footer></body></html>`;
const RULE = '<p>You may display the data on your website with attribution.</p>';
const NO = '<li>You may not redistribute the data to third parties</li>';

(async () => {
    // ── what counts as the terms ──
    const a = sentencesOf(page(`<h1>Terms of the data</h1>${RULE}${NO}<p>Our office is in a nice city with many trees.</p>`));
    assert.deepStrictEqual(a, ['You may display the data on your website with attribution', 'You may not redistribute the data to third parties'], 'the sentences about using it, not the menu, the script, the footer or the trees');
    assert.strictEqual(hashOf(a), hashOf(sentencesOf(page(`${NO}<div>${RULE}</div>`, 'Blog Careers'))), 'another order, menu and markup: the same terms');
    assert.notStrictEqual(hashOf(a), hashOf(sentencesOf(page(RULE))), 'a rule gone: other terms');

    const testdb = await testDb();
    const said = [];
    const log = { log() {}, error() {}, warn: (...x) => said.push(x.join(' ')) };
    let clock = Date.parse('2026-12-08T12:00:00Z');
    const entry = (n, extra = {}) => ({ name: `Source ${n}`, hosts: [`${n}.example`], terms: `https://${n}.example/terms`, checked: '2026-12-07', uses: { store: true, show: true, pass_on: false, sell: false }, says: 'x'.repeat(30), ...extra });
    const sources = { one: entry('one'), two: entry('two'), shut: entry('shut') };
    const pages = { 'https://one.example/terms': page(RULE + NO), 'https://two.example/terms': page(`${RULE}<p>Store it for a day at most, then delete it.</p>`) };
    const asked = [];
    // the real fetcher's contract (server/net/fetcher.js): every response says where it ended
    const fetcher = { async fetchUrl(url) { asked.push(url); if (!pages[url]) return { status: 403, body: Buffer.from('no'), finalUrl: url }; return { status: 200, body: Buffer.from(pages[url]), finalUrl: url }; } };
    const due = ({ now }) => Object.entries(sources).filter(([, s]) => now - Date.parse(s.checked) > 180 * DAY).map(([id]) => ({ id }));
    const make = () => createTermsWatch({ db: testdb.db, fetcher, robots: { check: async () => ({ allowed: true, policy: 'parsed' }) }, now: () => clock, log, sources, due });
    const watch = make();
    const of = async (id) => (await watch.list()).find((x) => x.id === id);
    try {
        // ── a few at a time, each once a week ──
        assert.deepStrictEqual(await watch.run({ perRun: 2 }), { first: 2, same: 0, changed: 0, unreadable: 0 });
        assert.deepStrictEqual(await watch.run({ perRun: 2 }), { first: 0, same: 0, changed: 0, unreadable: 1 });
        assert.deepStrictEqual(await watch.run(), { first: 0, same: 0, changed: 0, unreadable: 0 }, 'nothing is due again');
        assert.strictEqual(asked.length, 3);
        assert.strictEqual(await watch.attention(), 0, 'a first reading is the baseline, and one refusal is not a month of them');
        clock += 7 * DAY;
        pages['https://two.example/terms'] = page(`<p>Store it for a day at most, then delete it.</p>${RULE}`, 'A new menu');
        assert.deepStrictEqual(await watch.run(), { first: 0, same: 2, changed: 0, unreadable: 1 });

        // ── a change: what is new and what is gone, until somebody reads it ──
        clock += 7 * DAY;
        pages['https://one.example/terms'] = page(`${RULE}<p>Commercial use needs a paid license.</p>`);
        assert.strictEqual((await watch.run()).changed, 1);
        assert.ok(said.some((x) => /Source one changed what it says about its data: 1 new, 1 gone/.test(x)), said.join('\n'));
        const one = await of('one');
        assert.deepStrictEqual([one.attention, one.change], [['changed'], { added: ['Commercial use needs a paid license'], removed: ['You may not redistribute the data to third parties'] }]);
        assert.strictEqual(await watch.attention(), 1);
        clock += 7 * DAY;
        await watch.run();
        assert.deepStrictEqual((await of('one')).attention, ['changed'], 'the same page a week later is still not read by anybody');
        sources.one = entry('one', { checked: new Date(clock).toISOString().slice(0, 10) });
        assert.deepStrictEqual([(await of('one')).attention, (await of('one')).change], [[], null], 'read again: the date in the registry moved');

        // ── a page that cannot be read for a month; a reading half a year old ──
        clock += 14 * DAY;
        assert.deepStrictEqual((await of('shut')).attention, ['unreadable']);
        assert.match((await of('shut')).error, /answered 403/);
        clock += 200 * DAY;
        assert.deepStrictEqual((await of('two')).attention, ['old']);

        // ── another terms page in the entry is a new baseline, not a change ──
        sources.two = entry('two', { terms: 'https://two.example/new-terms', checked: new Date(clock).toISOString().slice(0, 10) });
        pages['https://two.example/new-terms'] = page('<p>Commercial use is welcome with attribution.</p><p>You may not sell the data on its own.</p>');
        assert.strictEqual(await watch.check('two'), 'first');
        assert.deepStrictEqual((await of('two')).attention, []);

        // ── robots.txt is asked; a page without a word about data is not a reading ──
        const polite = createTermsWatch({ db: testdb.db, fetcher, robots: { check: async () => ({ allowed: false }) }, now: () => clock, log, sources, due });
        assert.strictEqual(await polite.check('one'), 'unreadable');
        pages['https://one.example/terms'] = page('<p>Please sign in.</p>');
        assert.strictEqual(await watch.check('one'), 'unreadable');

        // ── the real registry, and the job ──
        const real = createTermsWatch({ db: testdb.db, fetcher, now: () => clock, log });
        assert.deepStrictEqual((await real.list()).map((x) => x.id), Object.keys(rights.SOURCES));
        const jobs = createJobs({ db: testdb.db, now: () => clock, log, terms: { fetcher, sources, due } });
        assert.deepStrictEqual(Object.keys(jobs.all), ['retention', 'itemTotals', 'lag', 'terms']);
        assert.strictEqual(typeof (await jobs.runOnce('terms')).same, 'number');
        assert.deepStrictEqual(Object.keys(createJobs({ db: testdb.db, log }).all), ['retention', 'itemTotals', 'lag'], 'without a fetcher there is nothing to watch with');
        console.log('terms: ok');
    } finally { await testdb.close(); }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
