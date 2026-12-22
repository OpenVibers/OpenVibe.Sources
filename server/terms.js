'use strict';
/**
 * The terms watch: the pages that say what we may do with other people's data (openvibe-sdk/data-rights), read again every week.
 *
 * An entry there is somebody's reading on one day. Terms change, and nobody looks again (2026-12-07: Trade had shown stock prices for days
 * against terms nobody had read at all). So Sources reads each terms page once a week and compares what it says about using the data.
 *
 * What is compared is not the page but its sentences about licences, sharing, showing, storing, credits and commercial use, as a set: a new menu, a
 * moved paragraph or a rotating banner is not a change of terms. When that set changes, or the page cannot be read for a month, or the reading in
 * the registry is half a year old, the source needs attention. It stops needing it when somebody reads the page and moves the date in the SDK's
 * entry (`checked`) to that day or later. Nothing is switched off here: what may be shown is decided in the entry, by a person or an agent who read.
 *
 * The first reading of a page is the baseline. robots.txt is asked as for every other fetch.
 *
 * The reads stay on the pages the registry names, and fail closed: only an https terms page is read; without a robots.txt answer that says yes
 * from a policy that was read (no checker, no answer, an answer that does not say which policy it rests on, an unreachable robots.txt, or no
 * robots.txt at all, which RFC 9309 lets an ordinary fetch treat as no rules but which says no yes) nothing is asked; a redirect may only go on to an https page of the same site (the page's
 * host without "www.", or a name under it), and its own robots.txt is asked first. Anything else is a page that could not be read, with the
 * reason, and the address it pointed to is never asked. A fetch that does not say where it ended is not taken as the terms either. Once
 * robots.txt says yes again, the next week's read goes on as before.
 */
const crypto = require('crypto');
const rights = require('openvibe-sdk/data-rights');

const DAY = 86_400_000;
const EVERY_MS = 7 * DAY;
const UNREADABLE_MS = 30 * DAY;
const PER_RUN = 4;
const MATTERS = /licen[cs]|redistribut|sublicen|syndicat|resell|\bsell\b|commercial|personal use|non-?business|third part|publicly|\bdisplay|attribut|\bcredit\b|\bcach|\bstor(e|age|ing)\b|retain|permission|prohibit|may not|must not|not allowed|not permitted|public domain/i;

const decode = (s) => s.replace(/&(nbsp|amp|lt|gt|quot|#39|rsquo|lsquo|ldquo|rdquo|mdash|ndash|copy);/g, (m, n) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', mdash: '—', ndash: '–', copy: '©' }[n]));

/** The sentences of a page that say what may be done with its data: plain text, each once, in order of appearance. */
function sentencesOf(html) {
    const text = decode(String(html || '').replace(/<(script|style|svg|noscript|template|nav|footer)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|li|h[1-6]|div|td|tr|section|article|dd|dt)>|<br\s*\/?>/gi, '. ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
    const seen = new Set(), out = [];
    for (const raw of text.split(/(?<=[.;:!?])\s+/)) {
        const s = raw.replace(/^[\s.·•\-–—]+|[\s.;:]+$/g, '').slice(0, 600);
        const key = s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (key.length < 25 || !MATTERS.test(s) || seen.has(key)) continue;
        seen.add(key);
        out.push(s);
        if (out.length >= 400) break;
    }
    return out;
}
/** The terms page's own site: its host without a leading "www.". A redirect may stay on it or go to a name under it, nowhere else. */
const siteOf = (host) => String(host).toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
const onSite = (host, site) => { const h = siteOf(host); return h === site || h.endsWith(`.${site}`); };
/** null when robots.txt was read and says yes; otherwise why not. Only an answer resting on a read robots.txt ('parsed') is a yes. */
const robotsSay = (v, where) => {
    if (!v || typeof v !== 'object') return `robots.txt of ${where} gave no answer, so the page is not read`;
    if (v.allowed !== true) return v.reason || `robots.txt of ${where} asks us not to read it`;
    if (v.policy === 'parsed') return null;
    if (v.policy === 'unavailable') return `${where} has no robots.txt to say yes${v.detail ? ` (${v.detail})` : ''}, so the page is not read`;
    return `robots.txt of ${where} gave no verified answer, so the page is not read`;
};

const keyOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hashOf = (sentences) => crypto.createHash('sha256').update(sentences.map(keyOf).sort().join('\n')).digest('hex');

function createTermsWatch({ db, fetcher, robots = null, now = () => Date.now(), log = console, sources = rights.SOURCES, due = rights.due }) {
    const rows = async () => new Map((await db.prepare('SELECT * FROM data_terms').all()).map((r) => [r.id, r]));

    /** One page read and compared. → 'first' | 'same' | 'changed' | 'unreadable' */
    async function check(id) {
        const s = sources[id];
        if (!s) throw new Error(`no source ${id} in openvibe-sdk/data-rights`);
        const had = await db.prepare('SELECT * FROM data_terms WHERE id = ?').get(id);
        const at = now();
        const failed = async (why) => {
            await db.prepare(`INSERT INTO data_terms (id, url, tried_at, error) VALUES (?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, tried_at = EXCLUDED.tried_at, error = EXCLUDED.error`).run(id, s.terms, at, String(why).slice(0, 200));
            return 'unreadable';
        };
        let sentences, site;
        try { const u = new URL(s.terms); if (u.protocol !== 'https:') return failed('the terms page is not https, so it is not read'); site = siteOf(u.hostname); }
        catch { return failed('the terms address in the entry is not a URL'); }
        if (!robots) return failed('robots.txt cannot be asked here, so the page is not read');
        try {
            const no = robotsSay(await robots.check(s.terms), site);
            if (no) return failed(no);
            const r = await fetcher.fetchUrl(s.terms, {
                headers: { Accept: 'text/html' },
                // every hop stays on the page's own site, over https, and asks that host's robots.txt first
                beforeHop: async (next) => {
                    if (next.protocol !== 'https:') return { refuse: `it sent us on to a plain http page on ${next.hostname}` };
                    if (!onSite(next.hostname, site)) return { refuse: `it sent us on to ${next.hostname}, off the terms page's own site` };
                    const refuse = robotsSay(await robots.check(next.toString()), next.hostname);
                    return refuse ? { refuse } : null;
                },
            });
            if (!r || !r.finalUrl) return failed('the fetch did not say where it ended, so it is not taken as the terms');
            const landed = new URL(r.finalUrl);
            if (landed.protocol !== 'https:' || !onSite(landed.hostname, site)) return failed(`it ended on ${landed.hostname}, off the terms page's own site`);
            if (r.status !== 200) return failed(`it answered ${r.status}`);
            sentences = sentencesOf(r.body.toString('utf8'));
        } catch (err) { return failed(err.message || err); }
        if (sentences.length < 2) return failed('no sentence about using the data was found');
        const hash = hashOf(sentences);
        const other = had && had.url !== s.terms;   // the entry names another page now: a new baseline
        const changed = Boolean(had && had.hash && !other && had.hash !== hash);
        let change = other ? null : had && had.change ? had.change : null;
        if (changed) {
            const before = new Set((had.sentences || []).map(keyOf)), after = new Set(sentences.map(keyOf));
            change = { added: sentences.filter((x) => !before.has(keyOf(x))).slice(0, 12), removed: (had.sentences || []).filter((x) => !after.has(keyOf(x))).slice(0, 12) };
            log.warn(`[terms] ${s.name} changed what it says about its data: ${change.added.length} new, ${change.removed.length} gone. Read ${s.terms} again and move its date in openvibe-sdk/data-rights.`);
        }
        await db.prepare(`INSERT INTO data_terms (id, url, hash, sentences, first_at, read_at, tried_at, changed_at, change, error) VALUES (?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?::jsonb, NULL)
            ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, hash = EXCLUDED.hash, sentences = EXCLUDED.sentences, first_at = COALESCE(data_terms.first_at, EXCLUDED.first_at),
                read_at = EXCLUDED.read_at, tried_at = EXCLUDED.tried_at, changed_at = EXCLUDED.changed_at, change = EXCLUDED.change, error = NULL`)
            .run(id, s.terms, hash, JSON.stringify(sentences), at, at, at, changed ? at : other ? null : (had && had.changed_at) || null, change ? JSON.stringify(change) : null);
        return changed ? 'changed' : had && had.hash && !other ? 'same' : 'first';
    }

    /** The pages not tried for a week, the longest first, a few at a time. → { first, same, changed, unreadable } */
    async function run({ perRun = PER_RUN } = {}) {
        const have = await rows(), at = now();
        const tried = (id) => Number((have.get(id) || {}).tried_at || 0);
        const ids = Object.keys(sources).filter((id) => at - tried(id) >= EVERY_MS).sort((a, b) => tried(a) - tried(b)).slice(0, perRun);
        const out = { first: 0, same: 0, changed: 0, unreadable: 0 };
        for (const id of ids) out[await check(id)]++;
        return out;
    }

    /** Every source with what is allowed, when somebody read its terms, and whether it needs reading again and why. */
    async function list() {
        const have = await rows(), at = now(), old = new Set(due({ now: at }).map((x) => x.id));
        return Object.entries(sources).map(([id, s]) => {
            const r = have.get(id) || {}, read = Date.parse(`${s.checked}T23:59:59Z`);
            const why = [];
            if (r.changed_at && Number(r.changed_at) > read) why.push('changed');
            if (r.error && at - Number(r.read_at || read) > UNREADABLE_MS) why.push('unreadable');
            if (old.has(id)) why.push('old');
            return { id, name: s.name, terms: s.terms, uses: s.uses, keep_hours: s.keep_hours || null, credit: s.credit || null, says: s.says, checked: s.checked, attention: why,
                watched_at: r.read_at ? new Date(Number(r.read_at)).toISOString() : null, changed_at: r.changed_at ? new Date(Number(r.changed_at)).toISOString() : null,
                change: why.includes('changed') ? r.change : null, error: r.error || null };
        });
    }
    const attention = async () => (await list()).filter((x) => x.attention.length).length;

    return { check, run, list, attention };
}

/** Twice a day, a few pages each time: every page about once a week. */
function createTermsJob({ firstMs = 10 * 60_000, everyMs = 12 * 3600_000, log = console, ...options }) {
    const watch = createTermsWatch({ log, ...options });
    let first = null, every = null, running = null;
    const runOnce = () => { if (!running) running = watch.run().finally(() => { running = null; }); return running; };
    const tick = () => { runOnce().catch((err) => log.error(`[terms] ${err.stack || err}`)); };
    return {
        name: 'terms', watch, runOnce, run: runOnce, running: () => Boolean(running),
        start() { if (first || every) return false; first = setTimeout(tick, firstMs); every = setInterval(tick, everyMs); first.unref?.(); every.unref?.(); return true; },
        async stop() { if (first) clearTimeout(first); if (every) clearInterval(every); first = every = null; if (running) await running.catch(() => {}); },
    };
}

module.exports = { createTermsWatch, createTermsJob, sentencesOf, hashOf, EVERY_MS };
