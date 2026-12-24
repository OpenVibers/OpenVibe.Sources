'use strict';
/**
 * DealNews renamed its editors' pick element: <dealnews:staffPick> until about 2026-12-09, <dealnews:curatorPick>
 * since. Both are fields.staff_pick, so OpenVibe.Deals' "Editors' picks" keeps getting new deals, and an item stored
 * without the pick gets it on its next fetch (a new revision).
 */
const assert = require('assert');
const feed = require('../server/adapters/feed');
const { boot, sourceDef, suite } = require('./helpers');

const t = suite('dealnews-curator-pick');

// The shape of the live feed on 2026-12-23 (one item trimmed to the elements that matter).
const item = (guid, extra) => `<item><title>Deal ${guid}</title><link>https://www.dealnews.com/p/${guid}.html?iref=rss</link>`
    + `<guid>https://www.dealnews.com/${guid}.html</guid><dealnews:retailer>Amazon</dealnews:retailer>`
    + `<dealnews:price currency="USD">19.99</dealnews:price><dealnews:category>Tools</dealnews:category>`
    + `<dealnews:dealType>deal</dealnews:dealType>${extra}</item>`;
const xmlOf = (...items) => `<?xml version="1.0"?><rss version="2.0" xmlns:dealnews="https://www.dealnews.com/ns/rss/1.0.htm">`
    + `<channel><title>DealNews</title>${items.join('')}</channel></rss>`;
const parse = (...items) => feed.parse(xmlOf(...items), { url: 'https://www.dealnews.com/?rss=1' }).items;

t('<dealnews:curatorPick> is the editors\' pick, true or false as stated', () => {
    const [a, b, c] = parse(
        item(1, '<dealnews:curatorPick>true</dealnews:curatorPick>'),
        item(2, '<dealnews:curatorPick>false</dealnews:curatorPick>'),
        item(3, '<dealnews:curatorPick>maybe</dealnews:curatorPick>'),
    );
    assert.strictEqual(a.fields.staff_pick, true);
    assert.strictEqual(b.fields.staff_pick, false);
    assert.ok(!('staff_pick' in c.fields), 'a value that is not true or false is not a pick, nor a "no"');
});

t('the old <dealnews:staffPick> still counts; the new name wins when both are there', () => {
    const [a, b, c] = parse(
        item(1, '<dealnews:staffPick>true</dealnews:staffPick>'),
        item(2, '<dealnews:curatorPick>false</dealnews:curatorPick><dealnews:staffPick>true</dealnews:staffPick>'),
        item(3, '<dealnews:curatorPick>True</dealnews:curatorPick>'),
    );
    assert.deepStrictEqual([a.fields.staff_pick, b.fields.staff_pick, c.fields.staff_pick], [true, false, true]);
});

t('an item stored without its pick gets it on the next fetch, as a new revision', async () => {
    const svc = await boot();
    try {
        const key = 'dealnews-pick-test';
        await svc.registry.create(sourceDef({ key, category: 'deals', endpoints: ['https://www.dealnews.com/?rss=1'] }), 'test');
        const source = { key, category: 'deals' };
        const [now] = parse(item(7, '<dealnews:curatorPick>true</dealnews:curatorPick>'));
        const before = { ...now, fields: { ...now.fields } };
        delete before.fields.staff_pick;   // what the parser made of this item before the rename was read
        const at = Date.parse('2026-12-20T10:00:00Z');
        const ingest = (parsed, runId, retrievedAt) => svc.db.tx(() => svc.items.ingest(source, [parsed], { runId, rawBodyHash: null, parserVersion: feed.PARSER_VERSION, retrievedAt }));
        await ingest(before, 'run-old', at);
        await ingest(now, 'run-new', at + 3600 * 1000);
        const [row] = await svc.db.prepare('SELECT revision, fields FROM items WHERE source_key = ?').all(key);
        const fields = typeof row.fields === 'string' ? JSON.parse(row.fields) : row.fields;
        assert.deepStrictEqual([Number(row.revision), fields.staff_pick], [2, true]);
    } finally { await svc.stop(); }
});

t.run();
