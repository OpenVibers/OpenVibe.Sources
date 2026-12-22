'use strict';
/**
 * The terms watch's reads stay on the pages the registry names and fail closed (server/terms.js): only an https terms page is read; without a
 * robots.txt answer that says yes nothing is asked; a redirect may only go on to an https page of the same site, after that host's robots.txt.
 * A refusal is a page that could not be read, with its reason, and the address it pointed to is never asked.
 *
 * The fake fetcher keeps the real one's contract (server/net/fetcher.js): before a redirect hop it calls beforeHop(URL), and any answer but
 * null stops the fetch with a hop_refused error before the next page is asked; every response says where it ended (finalUrl).
 *
 * Policy provenance and unavailable recovery: only a yes from a robots.txt that was read (policy 'parsed') lets a page be read; no robots.txt
 * (4xx, 'unavailable') or an answer without its policy is a recorded refusal, and the read comes back once robots.txt says yes. The production
 * robots reader (server/robots.js) says which policy each answer rests on and reads robots.txt again rather than taking a corrupt stored row
 * as "no rules"; the real fetcher refuses a hop on a refusal without a reason. Loopback only, no network.
 *
 *   node test/terms-outbound.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
const { createTermsWatch } = require('../server/terms');
const { createRobots } = require('../server/robots');
const { createFetcher } = require('../server/net/fetcher');
const { createGuard } = require('../server/net/guard');
const { site } = require('./helpers');

const PAGE = '<html><body><p>You may display the data on your website with attribution.</p><li>You may not redistribute the data to third parties</li></body></html>';

(async () => {
    const testdb = await testDb();
    const log = { log() {}, error() {}, warn() {} };
    const entry = (terms) => ({ name: 'Source', hosts: ['one.example'], terms, checked: '2026-12-07', uses: { store: true, show: true, pass_on: false, sell: false }, says: 'x'.repeat(30) });
    // url → a page, or { to } for a redirect
    const web = {
        'https://one.example/terms': PAGE,
        'https://one.example/away': { to: 'https://elsewhere.example/terms' },
        'https://one.example/plain': { to: 'http://one.example/terms' },
        'https://one.example/moved': { to: 'https://www.one.example/legal/terms' },
        'https://www.one.example/legal/terms': PAGE,
        'https://one.example/sub': { to: 'https://legal.one.example/terms' },
        'https://legal.one.example/terms': PAGE,
        'https://one.example/lookalike': { to: 'https://notone.example/terms' },
        'https://elsewhere.example/terms': PAGE,
        'https://notone.example/terms': PAGE,
        'http://one.example/terms': PAGE,
    };
    const asked = [];
    const fetcher = {
        async fetchUrl(start, { beforeHop = null } = {}) {
            let url = start;
            for (;;) {
                asked.push(url);
                const at = web[url];
                if (!at) return { status: 404, body: Buffer.from('no'), finalUrl: url };
                if (typeof at === 'string') return { status: 200, body: Buffer.from(at), finalUrl: url };
                if (beforeHop) {
                    const verdict = await beforeHop(new URL(at.to));
                    if (verdict != null) throw Object.assign(new Error((verdict && verdict.refuse) || 'refused'), { code: 'hop_refused' });
                }
                url = at.to;
            }
        },
    };
    const robotsAsked = [];
    const yes = { check: async (u) => { robotsAsked.push(u); return { allowed: true, policy: 'parsed' }; } };
    const watchOf = (terms, robots = yes, f = fetcher) => createTermsWatch({ db: testdb.db, fetcher: f, robots, now: () => Date.parse('2026-12-22T12:00:00Z'), log, sources: { s: entry(terms) }, due: () => [] });
    const tried = async (terms, robots, f) => {
        asked.length = 0;
        robotsAsked.length = 0;
        const result = await watchOf(terms, robots, f).check('s');
        const row = await testdb.db.prepare('SELECT error FROM data_terms WHERE id = ?').get('s');
        return { result, error: row && row.error, asked: [...asked] };
    };
    try {
        // ── the page itself: https only, and robots.txt must say yes ──
        let t = await tried('http://one.example/terms');
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', []], 'a plain http terms page is never asked');
        assert.match(t.error, /not https/);

        t = await tried('https://one.example/terms', null);
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', []], 'no robots checker: nothing is asked');
        assert.match(t.error, /robots\.txt cannot be asked/);

        t = await tried('https://one.example/terms', { check: async () => undefined });
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', []], 'no robots answer is not a yes');

        t = await tried('https://one.example/terms', { check: async () => ({ allowed: false, reason: 'robots.txt unreachable (network)' }) });
        assert.deepStrictEqual([t.result, t.asked, t.error], ['unreadable', [], 'robots.txt unreachable (network)'], 'an unreachable robots.txt is a no, with its reason');

        t = await tried('https://one.example/terms');
        assert.deepStrictEqual([t.result, t.asked], ['first', ['https://one.example/terms']], 'the page the registry names is read');

        // ── a redirect stays on the page's own site, over https ──
        t = await tried('https://one.example/away');
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', ['https://one.example/away']], 'another site is never asked');
        assert.match(t.error, /elsewhere\.example, off the terms page's own site/);

        t = await tried('https://one.example/lookalike');
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', ['https://one.example/lookalike']], 'a name that only ends in the same letters is another site');

        t = await tried('https://one.example/plain');
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', ['https://one.example/plain']], 'a hop to plain http is never asked');
        assert.match(t.error, /plain http/);

        t = await tried('https://one.example/moved');
        assert.deepStrictEqual([t.result, t.asked], ['first', ['https://one.example/moved', 'https://www.one.example/legal/terms']], 'www. of the same site is the same site');
        assert.deepStrictEqual(robotsAsked, ['https://one.example/moved', 'https://www.one.example/legal/terms'], 'the hop asked its own robots.txt first');

        t = await tried('https://one.example/sub');
        assert.strictEqual(t.result, 'first', 'a name under the site is the site');

        // ── the hop's own robots.txt can say no ──
        const hopNo = { check: async (u) => (u.includes('legal.') ? { allowed: false, reason: 'disallowed by https://legal.one.example/robots.txt' } : { allowed: true, policy: 'parsed' }) };
        t = await tried('https://one.example/sub', hopNo);
        assert.deepStrictEqual([t.result, t.asked, t.error], ['unreadable', ['https://one.example/sub'], 'disallowed by https://legal.one.example/robots.txt']);

        // ── a fetcher that followed the hop on its own: where it ended still decides ──
        const careless = { async fetchUrl() { return { status: 200, body: Buffer.from(PAGE), finalUrl: 'https://elsewhere.example/terms' }; } };
        t = await tried('https://one.example/away', yes, careless);
        assert.strictEqual(t.result, 'unreadable', 'a page from another site is not the terms');
        assert.match(t.error, /ended on elsewhere\.example/);

        // ── policy provenance and unavailable recovery ──
        // an answer that says yes without saying which policy it rests on is not a yes
        t = await tried('https://one.example/terms', { check: async () => ({ allowed: true }) });
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', []], 'a yes without its policy is not a yes');
        assert.match(t.error, /no verified answer/);

        // no robots.txt at all: RFC 9309 lets an ordinary fetch go on, but nothing said yes to the terms watch
        const none = { check: async () => ({ allowed: true, policy: 'unavailable', detail: 'HTTP 404: no restrictions' }) };
        t = await tried('https://one.example/terms', none);
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', []], 'an unavailable robots.txt is a recorded refusal, not a yes');
        assert.match(t.error, /one\.example has no robots\.txt to say yes \(HTTP 404/);

        // a hop to a host without a robots.txt is refused before it is asked
        const hopNone = { check: async (u) => (u.includes('legal.') ? { allowed: true, policy: 'unavailable' } : { allowed: true, policy: 'parsed' }) };
        t = await tried('https://one.example/sub', hopNone);
        assert.deepStrictEqual([t.result, t.asked], ['unreadable', ['https://one.example/sub']], 'the hop without a robots.txt is never asked');
        assert.match(t.error, /legal\.one\.example has no robots\.txt/);

        // a fetch that does not say where it ended is not the terms
        const nowhere = { async fetchUrl() { return { status: 200, body: Buffer.from(PAGE) }; } };
        t = await tried('https://one.example/terms', yes, nowhere);
        assert.strictEqual(t.result, 'unreadable', 'no finalUrl: no provenance');
        assert.match(t.error, /did not say where it ended/);

        // the production robots reader: each answer names its policy, and an unavailable robots.txt recovers into a read
        let clock = Date.parse('2026-12-22T12:00:00Z');
        const robotsFile = { 'https://three.example': { status: 404, body: '' } };
        const robotsReads = [];
        const robotsFetcher = { async fetchUrl(u) { robotsReads.push(u); const r = robotsFile[new URL(u).origin]; return { status: r.status, body: Buffer.from(r.body), finalUrl: u }; } };
        const reader = createRobots({ db: testdb.db, fetcher: robotsFetcher, agent: 'OpenVibeSources', ttlMs: 3600_000, maxBytes: 65536, now: () => clock });
        web['https://three.example/terms'] = PAGE;
        const three = () => createTermsWatch({ db: testdb.db, fetcher, robots: reader, now: () => clock, log, sources: { three: entry('https://three.example/terms') }, due: () => [] });
        const v404 = await reader.check('https://three.example/terms');
        assert.deepStrictEqual([v404.allowed, v404.policy], [true, 'unavailable'], 'a 404 robots.txt is no restrictions for ingestion, and says so');
        asked.length = 0;
        assert.strictEqual(await three().check('three'), 'unreadable');
        assert.deepStrictEqual(asked, [], 'the terms page is not asked while there is no robots.txt');
        assert.match((await testdb.db.prepare('SELECT error FROM data_terms WHERE id = ?').get('three')).error, /three\.example has no robots\.txt to say yes \(HTTP 404: no restrictions\)/);
        robotsFile['https://three.example'] = { status: 200, body: 'User-agent: *\nDisallow: /private\n' };
        clock += 2 * 3600_000; // past the cached answer
        assert.strictEqual(await three().check('three'), 'first', 'robots.txt says yes now: the page is read again');
        assert.strictEqual((await testdb.db.prepare('SELECT error FROM data_terms WHERE id = ?').get('three')).error, null, 'the refusal is cleared');
        const vYes = await reader.check('https://three.example/terms');
        assert.deepStrictEqual([vYes.allowed, vYes.policy], [true, 'parsed']);

        // a corrupt stored row is not "no rules": robots.txt is read again and decides
        robotsFile['https://three.example'] = { status: 200, body: 'User-agent: *\nDisallow: /terms\n' };
        const warnings = [];
        const realWarn = console.warn;
        console.warn = (...a) => warnings.push(a.join(' '));
        try {
            for (const [outcome, rules] of [['parsed', '{not json'], ['parsed', '[{"allow":"yes","path":7}]'], ['someday', '[]']]) {
                await testdb.db.prepare('UPDATE robots_cache SET outcome = ?, rules = ?, expires_at = ? WHERE origin = ?').run(outcome, rules, clock + 3600_000, 'https://three.example');
                const reads = robotsReads.length;
                const v = await reader.check('https://three.example/terms');
                assert.deepStrictEqual([v.allowed, v.policy, v.reason], [false, 'parsed', 'disallowed by https://three.example/robots.txt'], `a ${outcome} row with ${rules} is read again, not taken as no rules`);
                assert.strictEqual(robotsReads.length, reads + 1, 'robots.txt was read again');
                await testdb.db.prepare('UPDATE robots_cache SET outcome = ?, rules = ? WHERE origin = ?').run(outcome, rules, 'https://three.example');
                assert.strictEqual((await reader.matcher('https://three.example/'))('/terms'), false, 'the matcher reads it again too');
            }
        } finally { console.warn = realWarn; }
        assert.strictEqual(warnings.filter((w) => w.includes('https://three.example')).length, 1, 'one warning for the origin');
        asked.length = 0;
        clock += 8 * 86_400_000;
        assert.strictEqual(await three().check('three'), 'unreadable', 'the re-read robots.txt says no to the terms watch');
        assert.deepStrictEqual(asked, []);

        // the real fetcher: a hop refusal without a reason, or of another shape, is still a refusal
        const loop = await site({ '/r': () => ({ status: 302, headers: { Location: '/next' } }), '/next': () => ({ body: 'here' }) });
        try {
            const real = createFetcher({ guard: createGuard({ allowPrivateHosts: ['127.0.0.1'] }), userAgent: 'OpenVibeSources-test', timeoutMs: 5000 });
            for (const answer of [{ refuse: null }, { refuse: '' }, {}, false]) {
                for (const via of ['fetchUrl', 'streamUrl']) {
                    await assert.rejects(via === 'fetchUrl' ? real.fetchUrl(`${loop.origin}/r`, { beforeHop: async () => answer }) : real.streamUrl(`${loop.origin}/r`, { beforeHop: async () => answer }, () => true),
                        (e) => e.code === 'hop_refused' && /redirect to 127\.0\.0\.1:\d+ was refused/.test(e.message), `${via} ${JSON.stringify(answer)}`);
                }
            }
            assert.strictEqual(loop.hits('/next').length, 0, 'no refused hop was asked');
            const went = await real.fetchUrl(`${loop.origin}/r`, { beforeHop: async () => null });
            assert.deepStrictEqual([went.status, went.finalUrl], [200, `${loop.origin}/next`], 'null goes on, and the response says where it ended');
        } finally { await loop.close(); }

        console.log('terms outbound: ok');
    } finally { await testdb.close(); }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
