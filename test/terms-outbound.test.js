'use strict';
/**
 * The terms watch's reads stay on the pages the registry names and fail closed (server/terms.js): only an https terms page is read; without a
 * robots.txt answer that says yes nothing is asked; a redirect may only go on to an https page of the same site, after that host's robots.txt.
 * A refusal is a page that could not be read, with its reason, and the address it pointed to is never asked.
 *
 * The fake fetcher keeps the real one's contract (server/net/fetcher.js): before a redirect hop it calls beforeHop(URL), and a { refuse } stops
 * the fetch with a hop_refused error before the next page is asked. No network.
 *
 *   node test/terms-outbound.test.js
 */
const assert = require('assert');
const { testDb } = require('./db');
const { createTermsWatch } = require('../server/terms');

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
                    if (verdict && verdict.refuse) throw Object.assign(new Error(verdict.refuse), { code: 'hop_refused' });
                }
                url = at.to;
            }
        },
    };
    const robotsAsked = [];
    const yes = { check: async (u) => { robotsAsked.push(u); return { allowed: true }; } };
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
        const hopNo = { check: async (u) => (u.includes('legal.') ? { allowed: false, reason: 'disallowed by https://legal.one.example/robots.txt' } : { allowed: true }) };
        t = await tried('https://one.example/sub', hopNo);
        assert.deepStrictEqual([t.result, t.asked, t.error], ['unreadable', ['https://one.example/sub'], 'disallowed by https://legal.one.example/robots.txt']);

        // ── a fetcher that followed the hop on its own: where it ended still decides ──
        const careless = { async fetchUrl() { return { status: 200, body: Buffer.from(PAGE), finalUrl: 'https://elsewhere.example/terms' }; } };
        t = await tried('https://one.example/away', yes, careless);
        assert.strictEqual(t.result, 'unreadable', 'a page from another site is not the terms');
        assert.match(t.error, /ended on elsewhere\.example/);

        console.log('terms outbound: ok');
    } finally { await testdb.close(); }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
