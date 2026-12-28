'use strict';
/**
 * sources.watchlist.write (openvibe-contracts 0.518.0): a first-party service may replace a sec-submissions source's
 * companies with PUT /api/v1/sources/:key/watchlist and do nothing else; an app, module, link, agent or person cannot use
 * it, and a service cannot use it for a person. The limit and the log line name the calling service.
 */
const assert = require('assert');
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { boot, request, serviceToken, userToken, privateKey, ISSUER, sourceDef, suite } = require('./helpers');

const t = suite('watchlist-write');
const seed = require('../seeds/sources.json').sources.find((s) => s.key === 'sec-submissions');
const APPLE = '0000320193';
const CITI = '0000831001';
const LIST = '/api/v1/sources/sec-submissions/watchlist';
const ULID = '01JH0000000000000000000000';

const writer = (slug = 'trade') => serviceToken(slug, ['sources.watchlist.write']);
const admin = () => serviceToken('network', ['sources.source.read', 'sources.source.manage']);
const reader = () => serviceToken('news', ['sources.source.read']);
/** A Network client-credentials token for a principal that is not a service, holding only sources.watchlist.write. */
function principalToken(actorType, sub) {
    const now = Math.floor(Date.now() / 1000);
    return contracts.serviceAuth.signServiceToken({
        iss: ISSUER, sub, actor_type: actorType, aud: ['openvibe.sources'], cap: ['sources.watchlist.write'], ns: [], iat: now, exp: now + 300,
        jti: `tok_${crypto.randomBytes(8).toString('hex')}`,
        ...(actorType === 'app' || actorType === 'agent' ? { project_id: `prj_${ULID}`, env: 'production' } : {}),
        ...(actorType === 'agent' ? { on_behalf_of: `usr_${ULID}` } : {}),
    }, privateKey);
}

let svc;
let clock = Date.parse('2026-12-28T16:00:00Z');
const lines = [];
const log = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error() {} };
const stored = async () => (await request(svc.base, 'GET', LIST, { token: reader() })).body.watchlist;

t('boot: the sec-submissions source and a plain feed', async () => {
    svc = await boot({ log, limitsNow: () => clock });
    for (const def of [{ ...seed, endpoints: [{ ...seed.endpoints[0], url: 'https://data.sec.gov/submissions/' }] }, sourceDef({ key: 'plain-feed', enabled: false, endpoints: ['https://example.org/feed'] })]) {
        const res = await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: def });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
});

t('a service with only sources.watchlist.write replaces the list; the answer is sources.watchlist-write-result@1 and the log names it', async () => {
    const put = await request(svc.base, 'PUT', LIST, { token: writer(), body: { ciks: [320193, `CIK${CITI}`] } });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    assert.deepStrictEqual([put.body.watchlist.origin, put.body.watchlist.set_by, put.body.watchlist.ciks], ['service', 'svc:trade', [APPLE, CITI]]);
    const v = contracts.validate('sources.watchlist-write-result@1', put.body);
    assert.ok(v.valid, JSON.stringify(v.errors));
    assert.deepStrictEqual((await stored()).ciks, [APPLE, CITI]);
    assert.ok(lines.some((l) => l.includes('watchlist sec-submissions: 2 companies set by svc:trade (sources.watchlist.write)')), lines.join('\n'));
    assert.strictEqual((await request(svc.base, 'PUT', LIST, { token: writer(), body: { ciks: ['NVDA'] } })).status, 422);
});

t('it opens nothing else: every other write, the settings and the list read are 403', async () => {
    const token = writer();
    const tries = [
        ['POST', '/api/v1/sources', sourceDef({ key: 'not-made' })],
        ['PATCH', '/api/v1/sources/sec-submissions', { enabled: true }],
        ['DELETE', '/api/v1/sources/plain-feed'],
        ['POST', '/api/v1/sources/sec-submissions/fetch'],
        ['POST', '/api/v1/sources/plain-feed/items', { title: 'x' }],
        ['DELETE', '/api/v1/items/itm_none', { reason: 'error' }],
        ['POST', '/api/v1/merchant/sources', { domain: 'example.org' }],
        ['POST', '/api/v1/merchant/sources/msrc_none/verify'],
        ['POST', '/api/v1/merchant/sources/msrc_none/withdraw'],
        ['POST', '/internal/config/sources.data_sources/test/github_token'],
        ['GET', '/api/v1/sources/sec-submissions'],
        ['GET', '/api/v1/sources'],
        ['GET', LIST],
        ['GET', '/api/v1/sources/sec-submissions/runs'],
        ['GET', '/api/v1/items'],
    ];
    for (const [method, path, body] of tries) {
        const res = await request(svc.base, method, path, { token, body });
        assert.strictEqual(res.status, 403, `${method} ${path}: ${res.status} ${res.text}`);
    }
    assert.ok(await request(svc.base, 'GET', '/api/v1/sources/plain-feed', { token: reader() }).then((r) => r.status === 200), 'the feed is still there');
});

t('only a sec-submissions source: any other key is 403 for it (404 stays the manager\'s answer)', async () => {
    for (const key of ['plain-feed', 'no-such-source']) {
        const res = await request(svc.base, 'PUT', `/api/v1/sources/${key}/watchlist`, { token: writer(), body: { ciks: [APPLE] } });
        assert.strictEqual(res.status, 403, `${key}: ${res.text}`);
        assert.strictEqual((await request(svc.base, 'PUT', `/api/v1/sources/${key}/watchlist`, { token: admin(), body: { ciks: [APPLE] } })).status, 404);
    }
});

t('apps, modules, links, agents and people cannot use it, nor a service acting for a person', async () => {
    for (const [type, sub] of [['app', `app:app_${ULID}`], ['mod', `mod:mod_${ULID}`], ['link', `link:lnk_${ULID}`], ['agent', `agent:agt_${ULID}`]]) {
        const res = await request(svc.base, 'PUT', LIST, { token: principalToken(type, sub), body: { ciks: [APPLE] } });
        assert.deepStrictEqual([res.status, res.body && res.body.code], [403, 'capability.service_only'], `${type}: ${res.text}`);
    }
    const acting = await request(svc.base, 'PUT', LIST, { token: writer(), body: { ciks: [APPLE] }, headers: { 'X-OV-Subject': `usr_${ULID}` } });
    assert.deepStrictEqual([acting.status, acting.body.code], [403, 'capability.service_only']);
    const person = await request(svc.base, 'PUT', LIST, { token: userToken(`usr_${ULID}`, { extra: { cap: ['sources.watchlist.write'] } }), body: { ciks: [APPLE] } });
    assert.strictEqual(person.status, 401);
    assert.deepStrictEqual((await stored()).ciks, [APPLE, CITI], 'the list is the service\'s, unchanged');
});

t('the per-caller limit counts each service on its own and its refusal names the service', async () => {
    clock += 3600_000;
    for (let i = 0; i < 30; i++) assert.strictEqual((await request(svc.base, 'PUT', LIST, { token: writer(), body: { ciks: [APPLE] } })).status, 200);
    const over = await request(svc.base, 'PUT', LIST, { token: writer(), body: { ciks: [CITI] } });
    assert.strictEqual(over.status, 429);
    assert.ok(lines.some((l) => l.includes('sources.watchlist.write: svc:trade refused')), lines.join('\n'));
    assert.strictEqual((await request(svc.base, 'PUT', LIST, { token: writer('portfolio'), body: { ciks: [CITI] } })).status, 200, 'another service has its own budget');
    assert.strictEqual((await stored()).set_by, 'svc:portfolio');
});

t('stop', async () => { await svc.stop(); });

t.run();
