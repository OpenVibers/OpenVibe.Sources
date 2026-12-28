'use strict';
/**
 * Per-host request spacing shared by robots.txt fetches and ingestion: before any request to a
 * host, wait until max(SOURCES_HOST_MIN_INTERVAL_MS, the source's min interval, the host's robots
 * Crawl-delay) has passed since the previous request to it. Requests to one host are serialized.
 *
 * `shared` ({ domain: gapMs }) is one limit over several hosts: every request to `domain` or a host under it also waits its
 * turn in that domain's single queue, at most one per gapMs across all of them. SEC's fair-access rule (10 requests a
 * second) counts a requester over www.sec.gov and data.sec.gov together, so every SEC request of this service (feeds,
 * robots.txt, sec-submissions' rounds) goes through one slot. Such a host is not held to hostMinIntervalMs (the shared gap
 * replaces it); a source's own minimum and a Crawl-delay still apply to the host itself.
 */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function createSpacer({ hostMinIntervalMs = 1000, now = () => Date.now(), shared = {}, wait = sleep } = {}) {
    const hosts = new Map();        // host → { last, crawlDelayMs, chain }
    const domains = new Map();      // shared domain → { last, chain }

    function state(host) {
        let h = hosts.get(host);
        if (!h) { h = { last: 0, crawlDelayMs: 0, chain: Promise.resolve() }; hosts.set(host, h); }
        return h;
    }

    function sharedOf(host) {
        const name = String(host).replace(/:\d+$/, '').toLowerCase();
        return Object.keys(shared).find((d) => name === d || name.endsWith(`.${d}`)) || null;
    }

    function turn(q, gap) {
        const t = q.chain.then(async () => {
            const ms = q.last + gap() - now();
            if (ms > 0) await wait(ms);
            q.last = now();
        });
        q.chain = t.catch(() => {});
        return t;
    }

    async function space(host, minMs = 0) {
        const h = state(host);
        const domain = sharedOf(host);
        await turn(h, () => Math.max(domain ? 0 : hostMinIntervalMs, minMs || 0, h.crawlDelayMs));
        if (!domain) return;
        if (!domains.has(domain)) domains.set(domain, { last: 0, chain: Promise.resolve() });
        await turn(domains.get(domain), () => shared[domain]);
    }

    function setCrawlDelay(host, sec) {
        if (sec == null) return;
        state(host).crawlDelayMs = Math.min(sec * 1000, 3600 * 1000);
    }

    return { space, setCrawlDelay };
}

module.exports = { createSpacer };
