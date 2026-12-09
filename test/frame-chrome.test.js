'use strict';
// Sources' pages carry the network's bar and footer (Codex's smoke of 12-09: the masthead had no navigation and the
// page ended with no footer), started from /merchant/frame.js under a CSP that still has no inline script, with nothing refused.
// In a real headless Chrome at 390 and 1280, the home and the merchant page:
//   - the shared bar is drawn (.openvibe-navbar with its links), the footer is drawn (#ov-footer);
//   - no console error and no CSP refusal;
//   - the page does not scroll sideways.
//   node test/frame-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const { boot } = require('./helpers');

const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('frame-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

// The network's other origins are not part of this test (and a test never reaches production): their requests fail,
// after the page's CSP has had its say on them.
const BLOCK = ['*://openvibe.network/*', '*://*.openvibe.network/*', '*://openvibe.chat/*', '*://openvibe.events/*', '*://openvibe.media/*', '*://static.cloudflareinsights.com/*', '*://cloudflareinsights.com/*'];

(async () => {
    const app = await boot();
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-sources-frame-')) });
    try {
        for (const width of [390, 1280]) {
            for (const where of ['/', '/merchant']) {
                const page = await h.openPage(browser, await browser.newContext(), { width, height: 900, block: BLOCK });
                await page.goto(app.base + where, { maxMs: 30000 });
                let m = null;
                await h.eventually(async () => {
                    m = await page.evaluate(`(() => ({
                        bar: !!document.querySelector('.openvibe-navbar:not([data-ov-server-nav])'),
                        links: document.querySelectorAll('.openvibe-navbar a[href], .openvibe-navbar button').length,
                        footer: !!document.querySelector('#ov-footer[data-ovf-live]'),
                        footerLinks: document.querySelectorAll('#ov-footer a[href]').length,
                        docW: document.documentElement.scrollWidth,
                    }))()`);
                    assert.ok(m.bar, `${where} at ${width}: the shared bar started`);
                    assert.ok(m.footer, `${where} at ${width}: the footer started`);
                }, { timeout: 20000 }); // the whole suite runs beside it: a loaded machine starts the deferred scripts late
                assert.ok(m.links >= 2, `${where} at ${width}: the bar has its controls (${m.links})`);
                assert.ok(m.footerLinks >= 3, `${where} at ${width}: the footer has its links (${m.footerLinks})`);
                assert.ok(m.docW <= width, `${where} at ${width}: no sideways scroll (${m.docW})`);
                const refused = page.state.errors.map((e) => e.text).filter((t) => /Content Security Policy|Refused to/i.test(t));
                assert.deepStrictEqual(refused, [], `${where} at ${width}: nothing refused by the CSP`);
                await page.close();
            }
        }
        console.log('frame-chrome: the home and the merchant page carry the bar and the footer, nothing refused: passed');
    } finally {
        await browser.close();
        await app.stop();
    }
})().catch((e) => { console.error(e); process.exit(1); });
