'use strict';
// A sitemap that moves every page's lastmod daily (Shopify's do) must not make a dead page due daily: a page that
// answered gone comes back for a newer lastmod at most weekly (12-05: Anker's 628 dead pages were asked 4,281 times in a
// week despite the 30-day recheck).
const assert = require('assert');
const { boot, site, sourceDef, suite } = require('./helpers');

const t = suite('crawl-gone-lastmod');
const clock = { offset: 0 };
const DAY = 86400 * 1000;
let svc;
let web;
let deadHits = 0;

t('boot', async () => {
    svc = await boot({ now: () => Date.now() + clock.offset });
    web = await site({
        '/robots.txt': () => ({ body: `User-agent: *\nAllow: /\nSitemap: ${web.origin}/sitemap.xml\n` }),
        '/sitemap.xml': () => {
            const today = new Date(Date.now() + clock.offset - 60 * 1000).toISOString();
            return { headers: { 'Content-Type': 'application/xml' }, body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${web.origin}/products/dead</loc><lastmod>${today}</lastmod></url></urlset>` };
        },
        '/': () => ({ headers: { 'Content-Type': 'text/html' }, body: '<!doctype html><title>Shop</title>' }),
        '/products/dead': () => { deadHits++; return { status: 404, body: 'gone' }; },
    });
});

t('a dead page is asked again at most weekly when the sitemap moves its lastmod every day', async () => {
    await svc.registry.create(sourceDef({ key: 'dead', type: 'crawl', category: 'deals', endpoints: [`${web.origin}/`], min_interval_ms: 0,
        crawl: { include: ['^/products/'], require_structured: false } }), 'test');
    for (let day = 0; day < 14; day++) {
        await svc.ingest.run('dead', { trigger: 'manual' });
        await svc.ingest.run('dead', { trigger: 'manual' });   // the sitemap read first, the page in the same day
        clock.offset += DAY;
    }
    const row = await svc.db.prepare('SELECT * FROM crawl_frontier WHERE source_key = ? AND url = ?').get('dead', `${web.origin}/products/dead`);
    assert.strictEqual(row.state, 'gone');
    assert.ok(deadHits >= 2, `asked twice to call it gone (${deadHits})`);
    assert.ok(deadHits <= 4, `then at most weekly over two weeks, not daily (${deadHits})`);
});

t('close', async () => { if (svc) await svc.stop(); if (web) await web.close(); });
t.run();
