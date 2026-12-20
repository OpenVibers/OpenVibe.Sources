'use strict';
/** The agent layer (plan-agent-web item 03): /.well-known/agent.json, and the Markdown twin of the one
 * public page this internal service serves (its home). Twin facts equal the HTML page's, an unknown twin
 * is 404, and the signed-in merchant pages are never twinned. */
const assert = require('assert');
const { boot, request, suite } = require('./helpers');

const t = suite('agent-twins');
let svc;
const get = (p, opts = {}) => request(svc.base, 'GET', p, opts);

t('boot', async () => { svc = await boot(); });

t('the manifest names only what this host really serves', async () => {
    const r = await get('/.well-known/agent.json');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.name, 'OpenVibe.Sources');
    assert.strictEqual(r.body.home, 'https://sources.openvibe.network');
    assert.strictEqual(r.body.openapi, 'https://sources.openvibe.network/openapi.json');
});

t('the home twin carries the HTML page\'s facts', async () => {
    const twin = await get('/index.md');
    assert.strictEqual(twin.status, 200, twin.text.slice(0, 200));
    assert.match(twin.headers.get('content-type'), /^text\/markdown/);
    assert.match(twin.text, /^---\ntitle:.*\ncanonical: "https:\/\/sources\.openvibe\.network\/"/);
    assert.ok(twin.text.includes('Where the network'), 'the twin has the home page\'s own words');
    const html = await get('/', { headers: { Accept: 'text/html' } });
    assert.strictEqual(html.status, 200);
    assert.ok(html.text.includes('Where the network'));
});

t('an unknown twin is 404 and the merchant pages are never twinned', async () => {
    assert.strictEqual((await get('/nope.md')).status, 404);
    const merchant = await get('/merchant.md', { redirect: 'manual' });
    assert.ok(merchant.status === 404 || merchant.status === 303, `merchant twin status ${merchant.status}`);
    assert.ok(!String(merchant.text).startsWith('---'), 'no twin frontmatter for a signed-in page');
});

t('done', async () => { await svc.stop(); });

t.run();
