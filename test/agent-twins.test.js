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
    assert.strictEqual(r.body.api, undefined, 'the loopback-only API is not advertised as a public endpoint');
    assert.strictEqual(r.headers.get('cache-control'), 'no-store', 'the manifest obeys the host no-store policy');
    // Every URL the manifest advertises answers (the llms/sitemap files are served, not invented).
    assert.strictEqual(r.body.llms, 'https://sources.openvibe.network/llms.txt');
    assert.strictEqual(r.body.llmsFull, 'https://sources.openvibe.network/llms-full.txt');
    assert.strictEqual(r.body.sitemap, 'https://sources.openvibe.network/sitemap.xml');
    const llms = await get('/llms.txt');
    assert.strictEqual(llms.status, 200, llms.text.slice(0, 200));
    assert.ok(llms.text.includes('# OpenVibe.Sources') && llms.text.includes('https://sources.openvibe.network/index.md'), llms.text);
    assert.ok(llms.text.includes('## Command line'), 'llms.txt has a Command line section');
    assert.ok(llms.text.includes(`curl -fsS "https://sources.openvibe.network/openapi.json" | jq '.paths | keys | length'`));
    assert.ok(llms.text.includes(`curl -fsS -H "Accept: text/markdown" "https://sources.openvibe.network/" | head -20`));
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms.text);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
    assert.strictEqual(commands.length, 2, 'two curl recipes');
    assert.deepStrictEqual(commands, [
        `curl -fsS "https://sources.openvibe.network/openapi.json" | jq '.paths | keys | length'`,
        `curl -fsS -H "Accept: text/markdown" "https://sources.openvibe.network/" | head -20`,
    ], 'both complete printed recipe commands match exactly');
    const noStoreAccept = (r, label) => {
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', `${label}: no-store`);
        assert.match(r.headers.get('vary') || '', /\bAccept\b/i, `${label}: Vary: Accept`);
    };
    // Execute the printed recipes with fixed Node HTTP requests (no shell tools required): the OpenAPI JSON
    // path-count pipeline and the Accept: text/markdown home recipe, in both warm cache orders.
    const openapiForRecipe = await get('/openapi.json');
    assert.strictEqual(openapiForRecipe.status, 200);
    const spec = JSON.parse(openapiForRecipe.text);
    assert.ok(spec.paths && Object.keys(spec.paths).length > 0, 'OpenAPI recipe path count is positive');
    const warmHtml = await get('/', { headers: { Accept: 'text/html' } });
    assert.strictEqual(warmHtml.status, 200);
    assert.match(warmHtml.headers.get('content-type'), /^text\/html/);
    noStoreAccept(warmHtml, 'HTML warmed first');
    const md = await get('/', { headers: { Accept: 'text/markdown' } });
    assert.strictEqual(md.status, 200);
    assert.match(md.headers.get('content-type'), /^text\/markdown/);
    noStoreAccept(md, 'Markdown after HTML');
    assert.match(md.text, /^---\ntitle:/, 'Markdown recipe returns front-matter Markdown after HTML was warmed');
    assert.ok(md.text.split('\n').slice(0, 20).join('\n').trim().length > 0, 'Markdown recipe output has content in the first 20 lines');
    assert.ok(!/<\/?(?:html|head|body)\b/i.test(md.text), 'Markdown recipe returns no HTML');
    const mdAgain = await get('/', { headers: { Accept: 'text/markdown' } });
    assert.match(mdAgain.text, /^---\n/, 'Markdown answer stays Markdown on a second read');
    noStoreAccept(mdAgain, 'Markdown first in second order');
    const htmlAgain = await get('/', { headers: { Accept: 'text/html' } });
    assert.match(htmlAgain.headers.get('content-type'), /^text\/html/, 'HTML home stays HTML after the Markdown answer');
    noStoreAccept(htmlAgain, 'HTML after Markdown');
    const twin = await get('/index.md');
    const full = await get('/llms-full.txt');
    assert.strictEqual(full.status, 200);
    assert.strictEqual(full.text, twin.text, 'llms-full.txt is the twin\u2019s own bytes');
    const sitemap = await get('/sitemap.xml');
    assert.strictEqual(sitemap.status, 200);
    assert.ok(sitemap.text.includes('<loc>https://sources.openvibe.network/</loc>'), sitemap.text);
    const openapi = await get('/openapi.json');
    assert.strictEqual(openapi.status, 200, openapi.text.slice(0, 200));
    assert.match(openapi.text, /"openapi"/);
    const openapiDoc = JSON.parse(openapi.text);
    assert.strictEqual(openapiDoc.servers[0].url, 'http://127.0.0.1:4720', 'the OpenAPI server is the loopback API, not the public host');
    assert.match(openapiDoc.info.description, /loopback-only/, 'the OpenAPI document identifies the API as loopback-only');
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
    assert.match(html.text, /<link rel="alternate" type="text\/markdown" href="\/index\.md">/, 'the HTML page carries its Markdown alternate');
    assert.match(html.text, /<link rel="describedby" href="https:\/\/sources\.openvibe\.network\/llms\.txt">/, 'and the describedby its llms index (which now answers)');
    assert.ok(html.headers.get('content-security-policy'), 'the home HTML keeps this host\u2019s CSP');
    assert.strictEqual(html.headers.get('cache-control'), 'no-store', 'Accept-negotiated answers obey no-store too');
    assert.strictEqual(twin.headers.get('cache-control'), 'no-store', 'named twins obey no-store');
    const queried = await get('/?format=markdown');
    assert.match(queried.headers.get('content-type'), /^text\/markdown/);
    assert.strictEqual(queried.headers.get('cache-control'), 'no-store', 'query-negotiated answers obey no-store');
});

t('an unknown twin is 404 and the merchant pages are never twinned', async () => {
    assert.strictEqual((await get('/nope.md')).status, 404);
    const merchant = await get('/merchant.md', { redirect: 'manual' });
    assert.ok(merchant.status === 404 || merchant.status === 303, `merchant twin status ${merchant.status}`);
    assert.ok(!String(merchant.text).startsWith('---'), 'no twin frontmatter for a signed-in page');
});

t('done', async () => { await svc.stop(); });

t.run();
