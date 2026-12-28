'use strict';
/**
 * Watched companies' filings within about two minutes: source `sec-submissions` (an api source whose endpoint has
 * `resolver: "sec-submissions"`) reads SEC's submissions record of each watched company, <endpoint>CIK##########.json,
 * round after round. SEC updates it "in real time as filings are disseminated", with "a typical processing delay of less
 * than a second" (https://www.sec.gov/search-filings/edgar-application-programming-interfaces, read 2026-12-28).
 *
 * - The list: the one a service last PUT (at most 500 CIKs; a PUT replaces it), else seeds/sec-watch.json, the 100
 *   largest US companies in SEC's company_tickers.json, with that file's date. Kept in source_state `watch_list`.
 * - Pace: every request takes the spacer's shared sec.gov slot (server/spacer.js), 4 a second for everything of ours, so
 *   500 companies are one round of about 125 s. The next round starts at the source's next poll.
 * - Conditional: an ETag or Last-Modified an answer carries goes back with the next request for that company (data.sec.gov
 *   sent neither on 2026-12-28, and answered If-None-Match and If-Modified-Since with a full 200).
 * - A 403 or 429 ends the round. The source then waits Retry-After, else 10 minutes doubled for each refusal in a row, at
 *   most a day.
 * - New: a filing accepted after the newest one the company had at its last answer, or in that same second and not one
 *   of the filings it had then (source_state `seen_through`: per CIK, that time and those accessions); a company's first
 *   answer only sets that mark. Its item is the one the XBRL feed makes for it (the same identity, so a
 *   filing is one item, server/items.js SAME_IDENTITY), with the CIK, accession, form and an 8-K's item numbers. It is
 *   published at SEC's acceptanceDateTime, which is UTC (a filing whose acceptanceDateTime is not a moment that exists,
 *   such as 31 February, is left out and does not move the mark): Apple's 8-K 0000320193-26-000024 says 2026-11-02T21:30:23.000Z
 *   here and "Accepted 2026-11-02 16:30:23" (New York) on its filing page. A company's new filings are committed as soon
 *   as its answer is read, not at the end of the round.
 */
const { calendarDayExists, decodeBody, sha256, toText } = require('./adapters/util');
const SEED = require('../seeds/sec-watch.json');

const PARSER_VERSION = 'sec-submissions@1';
const LIST = 'watch_list';
const SEEN = 'seen_through';
const MAX_LIST = 500;
const REFUSED_WAIT_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 24 * 3600 * 1000;

class ListError extends Error {}

const cik10 = (v) => {
    const s = String(v ?? '').trim().replace(/^CIK/i, '');
    return /^\d{1,10}$/.test(s) && Number(s) > 0 ? s.padStart(10, '0') : null;
};

/**
 * SEC's acceptanceDateTime ("2026-11-02T21:30:23.000Z") → ms, or NaN. Only that form, with a day its month has and a time
 * of day that exists: Date.parse alone makes 3 March of "2026-02-31T…" and the next midnight of "T24:00:00".
 */
function acceptedMs(v) {
    const s = typeof v === 'string' ? v : '';
    const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(s);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 59 || !calendarDayExists(s)) return NaN;
    return Date.parse(s);
}

/** SEC's filingDate ("2026-11-02") as given, or null when it is not a day that exists. */
const filingDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && calendarDayExists(v) ? v : null);

/** A service's list, { ciks: [...] } → the CIKs as 10 digits, once each. Throws ListError. */
function parseList(body) {
    if (!body || !Array.isArray(body.ciks)) throw new ListError('ciks must be an array of CIKs');
    if (body.ciks.length > MAX_LIST) throw new ListError(`at most ${MAX_LIST} companies`);
    const out = new Set();
    for (const v of body.ciks) {
        const c = cik10(v);
        if (!c) throw new ListError(`not a CIK: ${String(v).slice(0, 20)}`);
        out.add(c);
    }
    return [...out];
}

/**
 * One submissions record and the company's mark ([acceptance ms, [accessions at that ms]], or null before its first answer)
 * → { items, mark, rejected }: the filings past the mark as items (none without a mark), the new mark, and the rows left
 * out because their accession or acceptance time is not one (counted, never taken as "nothing new").
 */
function filingItems(doc, was) {
    const r = doc && doc.filings && doc.filings.recent;
    const cik = cik10(doc && doc.cik);
    if (!r || !cik || !Array.isArray(r.accessionNumber)) throw new Error('not a submissions record');
    const at = (k, i) => (Array.isArray(r[k]) ? r[k][i] : undefined);
    const name = toText(doc.name, 300) || 'CIK';
    const items = [];
    let rejected = 0;
    const [since, had] = Array.isArray(was) ? [was[0], new Set(was[1])] : [null, new Set()];
    let mark = was;
    for (let i = 0; i < r.accessionNumber.length; i++) {
        const acc = String(r.accessionNumber[i] || '');
        const accepted = acceptedMs(at('acceptanceDateTime', i));
        if (!/^\d{10}-\d{2}-\d{6}$/.test(acc) || !Number.isFinite(accepted)) { rejected++; continue; }
        if (!mark || accepted > mark[0]) mark = [accepted, [acc]];
        else if (accepted === mark[0] && !mark[1].includes(acc)) mark = [accepted, [...mark[1], acc]];
        if (since == null || accepted < since || (accepted === since && had.has(acc))) continue;
        const form = toText(at('form', i), 20);
        const dir = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${acc.replace(/-/g, '')}/`;
        const zip = Number(at('isXBRL', i)) === 1 ? `${dir}${acc}-xbrl.zip` : null;
        const numbers = form && /^8-K/.test(form)
            ? String(at('items', i) || '').split(',').map((s) => s.trim()).filter((s) => /^\d{1,2}\.\d{2}$/.test(s)) : null;
        items.push({
            identity: zip || `${dir}${acc}-index.htm`,
            kind: 'article',
            canonical_url: `${dir}${acc}-index.htm`,
            title: `${name} (${cik})`,
            summary: form,
            authors: [],
            published_at: new Date(accepted).toISOString(),
            updated_at: null,
            fields: {
                categories: [], enclosure: zip ? { url: zip, type: 'application/zip', length: null } : null, comments_url: null,
                cik, accession: acc, form_type: form, filing_date: filingDate(at('filingDate', i)), ...(numbers ? { items: numbers } : {}),
            },
        });
    }
    return { items, mark, rejected };
}

function retryAfterMs(value, t) {
    if (value == null) return null;
    const s = String(value).trim();
    if (/^\d{1,7}$/.test(s)) return Number(s) * 1000;
    const d = Date.parse(s);
    return Number.isFinite(d) ? Math.max(0, d - t) : null;
}

function createSecSubmissions({ db, items, fetcher, robots, spacer, now = () => Date.now(), log = console }) {
    const st = {
        get: db.prepare('SELECT value FROM source_state WHERE source_key = ? AND name = ?'),
        set: db.prepare(`INSERT INTO source_state (source_key, name, value, updated_at) VALUES (@k, @n, @v, @at)
            ON CONFLICT(source_key, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    };
    const validators = new Map();   // url → { etag, lastModified }
    const state = async (key, name) => { const row = await st.get.get(key, name); return row ? JSON.parse(row.value) : null; };

    /** The list in force: what a service sent, else the seed with its date. */
    async function list(key) {
        return await state(key, LIST)
            || { origin: 'seed', as_of: SEED.as_of, source_url: SEED.source_url, ciks: SEED.companies.map((c) => c.cik) };
    }

    async function putList(key, body, by) {
        const value = { origin: 'service', set_by: by || null, set_at: new Date(now()).toISOString(), ciks: parseList(body) };
        await st.set.run({ k: key, n: LIST, v: JSON.stringify(value), at: now() });
        return value;
    }

    /**
     * One round over the list. → { state, http_status, error_code, detail, bytes, raw_body_hash, counts, notBefore }
     * `failures`: the source's failed runs in a row before this one (the refusal wait doubles with them).
     */
    async function round(source, endpoint, { runId, failures = 0, beforeRequest = async () => {}, stopping = () => false }) {
        const base = new URL(endpoint.url);
        const verdict = await robots.check(new URL('CIK0000320193.json', base).toString());
        if (!verdict.allowed) return { state: 'robots_denied', error_code: 'robots', detail: verdict.reason, counts: {} };
        const { ciks } = await list(source.key);
        const was = (await state(source.key, SEEN)) || {};
        const seen = {};
        for (const cik of ciks) if (was[cik]) seen[cik] = was[cik];   // a company taken off the list loses its mark
        const counts = { seen: 0, created: 0, updated: 0, unchanged: 0, skipped: 0 };
        const out = { state: 'ok', http_status: null, bytes: 0, counts, errors: 0, asked: 0 };
        const hashes = [];
        let refused = null;
        await beforeRequest();
        for (const cik of ciks) {
            if (stopping()) break;
            const url = new URL(`CIK${cik}.json`, base).toString();
            await spacer.space(base.host, 0);
            out.asked++;
            let res;
            try {
                const v = validators.get(url) || {};
                res = await fetcher.fetchUrl(url, { headers: { Accept: 'application/json' }, etag: v.etag || null, lastModified: v.lastModified || null, capBytes: endpoint.max_bytes || undefined, beforeHop: async () => ({ refuse: 'SEC submissions do not redirect' }) });
            } catch (err) {
                out.errors++;
                log.warn(`[sec-submissions] ${cik}: ${err.message}`);
                continue;
            }
            out.http_status = res.status;
            out.bytes += res.bytes || 0;
            if (res.status === 429 || res.status === 403) {
                const wait = Math.min(retryAfterMs(res.headers['retry-after'], now()) ?? REFUSED_WAIT_MS * 2 ** Math.min(failures, 10), MAX_WAIT_MS);
                refused = { state: res.status === 429 ? 'rate_limited' : 'http_error', error_code: res.status === 429 ? 'upstream_429' : 'http_403',
                    detail: `SEC answered ${res.status} after ${out.asked - 1} of ${ciks.length} companies; waiting ${Math.round(wait / 1000)} s`, notBefore: now() + wait };
                break;
            }
            if (res.status === 304) { counts.unchanged++; continue; }
            if (res.status !== 200) { out.errors++; continue; }
            if (res.headers.etag || res.headers['last-modified']) validators.set(url, { etag: res.headers.etag || null, lastModified: res.headers['last-modified'] || null });
            let made;
            try {
                made = filingItems(JSON.parse(decodeBody(res.body, res.headers['content-type'])), seen[cik] ?? null);
            } catch (err) {
                out.errors++;
                log.warn(`[sec-submissions] ${cik}: ${err.message}`);
                continue;
            }
            if (made.rejected) {
                counts.skipped += made.rejected;
                log.warn(`[sec-submissions] ${cik}: ${made.rejected} filing(s) without a valid accession or acceptance time left out`);
            }
            if (made.items.length) {
                const hash = sha256(res.body);
                hashes.push(hash);
                const c = await db.tx(() => items.ingest(source, made.items, { runId, rawBodyHash: hash, parserVersion: PARSER_VERSION, retrievedAt: now() }));
                for (const k of ['created', 'updated', 'unchanged', 'skipped']) counts[k] += c[k];
                counts.seen += made.items.length;
            }
            if (made.mark) seen[cik] = made.mark;
        }
        await st.set.run({ k: source.key, n: SEEN, v: JSON.stringify(seen), at: now() });
        out.raw_body_hash = hashes.length ? sha256(hashes.join(',')) : null;
        out.detail = `${out.asked} of ${ciks.length} companies asked, ${out.errors} failed`;
        if (refused) return Object.assign(out, refused);
        if (out.errors && out.errors === out.asked) Object.assign(out, { state: 'http_error', error_code: out.http_status ? `http_${out.http_status}` : 'network' });
        return out;
    }

    return { list, putList, round };
}

module.exports = { createSecSubmissions, filingItems, parseList, ListError, PARSER_VERSION, MAX_LIST, REFUSED_WAIT_MS };
