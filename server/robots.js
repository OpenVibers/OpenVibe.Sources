'use strict';
/**
 * robots.txt (RFC 9309), checked before every request an ingestion run makes, including each
 * redirect hop to a new origin.
 *
 *   - the groups whose User-agent names one of our product tokens (a comma list, case-insensitive:
 *     `OpenVibeBot,OpenVibeSources`) apply, else `*`; several matching groups are merged
 *   - Allow/Disallow with `*` and `$`; the longest matching rule wins, Allow wins a tie
 *   - 2xx: parsed; 4xx (e.g. 404) except 429: no restrictions; 429, 5xx, network error or timeout:
 *     complete disallow ("unreachable") — never guessed as allowed
 *   - cached per origin for SOURCES_ROBOTS_TTL_MS (24 h); Crawl-delay is honoured as a minimum
 *     gap between requests (non-standard, but a clear wish of the site)
 *   - Sitemap lines (RFC 9309 §2.3.5, outside any group) are kept with the rules: a crawl source
 *     starts from the sitemaps the site names (server/crawl.js)
 * A source-adapter name is never permission to fetch (roadmap anti-goal 26): if robots says no,
 * the fetch run is `robots_denied` and nothing is requested.
 *
 * Every answer says which policy it rests on (`policy`): 'parsed' (a robots.txt was read and its rules
 * decided), 'unavailable' (4xx: there is no robots.txt; RFC 9309 lets an ordinary fetch go on, and a
 * caller that needs a robots.txt to say yes, like the terms watch, refuses it) or 'unreachable'. A
 * stored row that is not a verified policy (unknown outcome, rules that do not read back as rules) is
 * never taken as "no rules": robots.txt is read again, and if that still gives no verified policy the
 * answer is a disallow ('unverified').
 */

// 'OpenVibeBot,OpenVibeSources' → ['openvibebot', 'openvibesources']
function agentTokens(agent) {
    return String(agent).toLowerCase().split(',').map(t => t.trim()).filter(Boolean);
}

function parseRobots(text, agent) {
    const tokens = agentTokens(agent);
    const groups = [];
    const sitemaps = [];
    let current = null;
    let lastWasAgent = false;
    for (const rawLine of String(text).split(/\r\n|\r|\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const i = line.indexOf(':');
        if (i < 0) continue;
        const key = line.slice(0, i).trim().toLowerCase();
        const value = line.slice(i + 1).trim();
        if (key === 'user-agent') {
            if (!lastWasAgent || !current) {
                current = { agents: [], rules: [], crawlDelay: null };
                groups.push(current);
            }
            current.agents.push(value.toLowerCase());
            lastWasAgent = true;
            continue;
        }
        lastWasAgent = false;
        if (key === 'sitemap') {
            // Absolute http(s) URLs only, at most 50: a robots.txt cannot hand the crawler an unbounded list.
            if (/^https?:\/\//i.test(value) && value.length <= 2048 && sitemaps.length < 50 && !sitemaps.includes(value)) sitemaps.push(value);
            continue;
        }
        if (!current) continue;
        // Bounded: a hostile robots.txt cannot make matching expensive.
        if ((key === 'allow' || key === 'disallow') && value.length <= 512 && current.rules.length < 1000) {
            current.rules.push({ allow: key === 'allow', path: value.replace(/\*+/g, '*') });
        }
        else if (key === 'crawl-delay') {
            const n = Number(value);
            if (Number.isFinite(n) && n >= 0) current.crawlDelay = Math.min(n, 3600);
        }
    }
    // RFC 9309: the product token is matched case-insensitively against the User-agent value.
    let chosen = groups.filter(g => g.agents.some(a => tokens.includes(a.split('/')[0].trim())));
    if (!chosen.length) chosen = groups.filter(g => g.agents.includes('*'));
    const delays = chosen.map(g => g.crawlDelay).filter(d => d != null);
    return {
        // An empty Disallow (or Allow) path matches nothing: "allow everything".
        rules: chosen.flatMap(g => g.rules).filter(r => r.path !== ''),
        crawlDelaySec: delays.length ? Math.max(...delays) : null,
        sitemaps,
    };
}

function ruleRegex(path) {
    let p = path;
    const anchored = p.endsWith('$');
    if (anchored) p = p.slice(0, -1);
    const body = p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp('^' + body + (anchored ? '$' : ''));
}

function normalizePath(p) {
    // Compare percent-encoding consistently: decode what is safe to decode, re-encode the rest.
    try { return encodeURI(decodeURI(p)); } catch { return p; }
}

/** The parsed rules as one function, each rule's pattern compiled once: (pathWithQuery) → allowed. */
function compileRules(rules) {
    const compiled = rules.map(r => ({ re: ruleRegex(normalizePath(r.path)), len: r.path.length, allow: r.allow }));
    return (pathWithQuery) => {
        const target = normalizePath(pathWithQuery || '/');
        let best = null;
        for (const r of compiled) {
            if (!r.re.test(target)) continue;
            if (!best || r.len > best.len || (r.len === best.len && r.allow && !best.allow)) best = r;
        }
        return best ? best.allow : true;
    };
}

/** Is `pathWithQuery` allowed by the parsed rules? */
function isAllowed(parsed, pathWithQuery) {
    return compileRules(parsed.rules)(pathWithQuery);
}

/**
 * createRobots({ db, fetcher, agent, ttlMs, maxBytes, now, beforeRequest(host) })
 *   check(url) → { allowed, policy: 'parsed'|'unavailable'|'unreachable'|'unverified', reason, crawlDelaySec, source: 'cache'|'fetched' }
 *   matcher(url) → (pathWithQuery) → allowed, for the url's origin (a crawl filtering a sitemap's thousands of URLs)
 *   sitemaps(url) → the Sitemap URLs the origin's robots.txt names
 */
function createRobots({ db, fetcher, agent, ttlMs, maxBytes, now = () => Date.now(), beforeRequest = async () => {} }) {
    const get = db.prepare('SELECT * FROM robots_cache WHERE origin = ?');
    const put = db.prepare(`INSERT INTO robots_cache (origin, fetched_at, expires_at, status, outcome, rules, crawl_delay_sec, detail, sitemaps)
        VALUES (@origin, @fetched_at, @expires_at, @status, @outcome, @rules, @crawl_delay_sec, @detail, @sitemaps)
        ON CONFLICT(origin) DO UPDATE SET fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, status = excluded.status,
        outcome = excluded.outcome, rules = excluded.rules, crawl_delay_sec = excluded.crawl_delay_sec, detail = excluded.detail,
        sitemaps = excluded.sitemaps`);
    const inflight = new Map();
    const warned = new Set();

    async function load(origin) {
        await beforeRequest(new URL(origin).host);
        const t = now();
        let row;
        try {
            const r = await fetcher.fetchUrl(`${origin}/robots.txt`, { headers: { Accept: 'text/plain' }, capBytes: maxBytes });
            if (r.status >= 200 && r.status < 300) {
                const parsed = parseRobots(r.body.toString('utf8'), agent);
                row = { status: r.status, outcome: 'parsed', rules: JSON.stringify(parsed.rules), crawl_delay_sec: parsed.crawlDelaySec, detail: null, sitemaps: JSON.stringify(parsed.sitemaps) };
            } else if (r.status >= 400 && r.status < 500 && r.status !== 429) {
                row = { status: r.status, outcome: 'unavailable', rules: '[]', crawl_delay_sec: null, detail: `HTTP ${r.status}: no restrictions`, sitemaps: '[]' };
            } else {
                row = { status: r.status, outcome: 'unreachable', rules: '[]', crawl_delay_sec: null, detail: `HTTP ${r.status}: complete disallow`, sitemaps: '[]' };
            }
        } catch (err) {
            // Network error, timeout, refused address or an oversized file: refuse, never guess.
            row = { status: null, outcome: 'unreachable', rules: '[]', crawl_delay_sec: null, detail: `${err.code || 'error'}: ${err.message}`.slice(0, 300), sitemaps: '[]' };
        }
        // An unreachable robots.txt is retried sooner than a parsed one.
        const ttl = row.outcome === 'unreachable' ? Math.min(ttlMs, 15 * 60 * 1000) : ttlMs;
        const full = { origin, fetched_at: t, expires_at: t + ttl, ...row };
        await put.run(full);
        return full;
    }

    /** The verified policy of a stored row, or null: only an outcome we write, and for 'parsed' rules that read back as rules. */
    function policyOf(row) {
        if (!row) return null;
        if (row.outcome === 'unreachable' || row.outcome === 'unavailable') return { outcome: row.outcome, rules: [] };
        if (row.outcome !== 'parsed') return null;
        try {
            const rules = JSON.parse(row.rules);
            if (Array.isArray(rules) && rules.every(r => r && typeof r === 'object' && typeof r.allow === 'boolean' && typeof r.path === 'string')) return { outcome: 'parsed', rules };
        } catch { /* not rules: not a verified policy */ }
        return null;
    }

    async function entry(origin) {
        const cached = await get.get(origin);
        if (cached && cached.expires_at > now()) {
            const policy = policyOf(cached);
            if (policy) return { row: cached, policy, source: 'cache' };
            // A corrupt stored row must not throw and is not "no rules": warn once per origin and read robots.txt again.
            if (!warned.has(origin)) {
                warned.add(origin);
                console.warn(`[robots] unreadable stored rules for ${origin} (outcome ${cached.outcome}): reading robots.txt again`);
            }
        }
        if (!inflight.has(origin)) inflight.set(origin, load(origin).finally(() => inflight.delete(origin)));
        const row = await inflight.get(origin);
        return { row, policy: policyOf(row), source: 'fetched' };
    }

    async function matcher(input) {
        const { policy } = await entry(new URL(input).origin);
        if (!policy || policy.outcome === 'unreachable') return () => false;
        if (policy.outcome === 'unavailable') return () => true;
        return compileRules(policy.rules);
    }

    async function sitemaps(input) {
        const { row } = await entry(new URL(input).origin);
        try {
            const list = JSON.parse(row.sitemaps || '[]');
            return Array.isArray(list) ? list.filter(u => typeof u === 'string') : [];
        } catch { return []; }
    }

    async function check(input) {
        const url = new URL(input);
        const { row, policy, source } = await entry(url.origin);
        if (!policy) return { allowed: false, policy: 'unverified', reason: `robots.txt of ${url.origin} gave no verified policy`, crawlDelaySec: null, source };
        if (policy.outcome === 'unreachable') {
            // A refused address/port is a policy refusal of the host itself, not a robots answer.
            const code = row.status == null ? String(row.detail || '').split(':')[0] : null;
            return { allowed: false, policy: 'unreachable', reason: `robots.txt unreachable (${row.detail})`, crawlDelaySec: null, source, refusedCode: ['address_refused', 'port_refused', 'bad_url'].includes(code) ? code : null };
        }
        // No robots.txt (4xx): RFC 9309 places no restrictions, and the answer says so rather than passing for a robots.txt that said yes.
        if (policy.outcome === 'unavailable') return { allowed: true, policy: 'unavailable', reason: null, detail: row.detail || null, crawlDelaySec: null, source };
        const allowed = isAllowed({ rules: policy.rules }, url.pathname + url.search);
        return { allowed, policy: 'parsed', reason: allowed ? null : `disallowed by ${url.origin}/robots.txt`, crawlDelaySec: row.crawl_delay_sec, source };
    }

    return { check, matcher, sitemaps, forget: async (origin) => await db.prepare('DELETE FROM robots_cache WHERE origin = ?').run(origin) };
}

module.exports = { parseRobots, isAllowed, compileRules, createRobots, agentTokens };
