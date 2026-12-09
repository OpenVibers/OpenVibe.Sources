'use strict';
// Every script and stylesheet Sources' pages load is under a path the public vhost proxies (deploy/nginx): the vhost is
// an allow-list, and a /frame.js the app served answered nginx's 404 in production, so the network's bar never started
// (Codex's recheck of 12-09). The pages' own assets are under /merchant/ or /shared/.
//   node test/nginx-page-assets.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { homePage } = require('../server/views/home');

const conf = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'sources.openvibe.network.conf'), 'utf8');
const proxied = [...conf.matchAll(/location \^~ (\/[^\s{]+)\s*\{/g)].map((m) => m[1]);
assert.ok(proxied.includes('/merchant/') && proxied.includes('/shared/'), `the vhost proxies /merchant/ and /shared/ (${proxied.join(', ')})`);

const html = homePage();
const assets = [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)="(\/[^"]+)"/g)].map((m) => m[1]).filter((u) => /\.(?:js|css)(?:\?|$)/.test(u));
assert.ok(assets.length >= 4, `the page loads its scripts and styles (${assets.join(', ')})`);
for (const u of assets) assert.ok(proxied.some((p) => u.startsWith(p)), `${u} is under a path the public vhost proxies`);
assert.ok(assets.includes('/merchant/frame.js'), 'the bar and footer start from /merchant/frame.js');
console.log(`nginx-page-assets: ${assets.length} assets, every one under ${proxied.join(' or ')}: passed`);
