'use strict';
// A page that redirects into a path robots.txt keeps us out of answers the same way every time: each refusal doubles
// its wait, from the robots TTL up to 30 days (12-05: Humble Bundle's 543 redirecting pages were asked again daily,
// 3,784 refusals in a week).
const assert = require('assert');
const { boot, site, sourceDef, suite } = require('./helpers');

const t = suite('crawl-refused-redirect');
const clock = { offset: 0 };
const DAY = 86400 * 1000;
let svc;
let web;

const rowOf = async (key, path) => (await svc.db.prepare('SELECT * FROM crawl_frontier WHERE source_key = ? AND url = ?').get(key, `${web.origin}${path}`));

t('boot', async () => {
    svc = await boot({ now: () => Date.now() + clock.offset });
    web = await site({
        '/robots.txt': () => ({ body: `User-agent: *\nDisallow: /private/\nSitemap: ${web.origin}/sitemap.xml\n` }),
        '/sitemap.xml': () => ({ headers: { 'Content-Type': 'application/xml' }, body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${web.origin}/products/moved</loc></url></urlset>` }),
        '/': () => ({ headers: { 'Content-Type': 'text/html' }, body: '<!doctype html><title>Shop</title>' }),
        '/products/moved': () => ({ status: 302, headers: { Location: `${web.origin}/private/moved` } }),
        '/private/moved': () => ({ headers: { 'Content-Type': 'text/html' }, body: '<!doctype html><title>Private</title>' }),
    });
});

t('each refusal of a redirect doubles the wait, up to 30 days', async () => {
    await svc.registry.create(sourceDef({ key: 'redir', type: 'crawl', category: 'deals', endpoints: [`${web.origin}/`], min_interval_ms: 0,
        crawl: { include: ['^/products/'] } }), 'test');
    const waits = [];
    for (let i = 0; i < 8; i++) {
        await svc.ingest.run('redir', { trigger: 'manual' });
        const row = await rowOf('redir', '/products/moved');
        assert.ok(row, 'the page is in the frontier');
        if (row.state !== 'denied') continue;
        const now = Date.now() + clock.offset;
        waits.push(Math.round((Number(row.next_fetch_at) - now) / DAY));
        clock.offset += Number(row.next_fetch_at) - now + 1000;   // until it is due again
    }
    assert.ok(waits.length >= 4, `refused several times (${waits})`);
    for (let i = 1; i < waits.length; i++) assert.ok(waits[i] >= waits[i - 1], `the wait never shrinks (${waits})`);
    assert.ok(waits[waits.length - 1] > waits[0], `it grows (${waits})`);
    assert.ok(waits.every((w) => w <= 30), `at most 30 days (${waits})`);
});

t('close', async () => { if (svc) await svc.stop(); if (web) await web.close(); });
t.run();
