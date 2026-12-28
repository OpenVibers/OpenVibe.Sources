'use strict';
/**
 * The official clock of US economic releases (OpenVibe.Trade reads it: docs/releases-clock.md there). One endpoint per
 * series, its URL the agency's own schedule page; the resolver decides, from what it read before, what to ask now:
 *
 *   - the schedule page once a day (and again in the run that found a new release): one `release_schedule` item per
 *     series, its extracted text in fields.release_clock { series, text, complete: true } (DOL also { from, to });
 *   - a BLS release only from its planned minute on, never before: the current release page every STEP_MS until its
 *     header carries the planned day, for at most WINDOW_MS; then nothing until the next planned time. The new release
 *     is one `release` item: canonical_url its dated archive address (the one Trade accepts), text the archive copy
 *     when BLS already serves it, else the current page's, published_at the planned time.
 *
 * DOL publishes each weekly claims release only as a PDF (oui.doleta.gov/press/<year>/<mmddyy>.pdf) and Sources reads
 * no PDF, so the claims series delivers its schedule only: its figures stay null in Trade.
 * Nothing here reaches the network: `getPage` (server/ingest.js) does, through robots, the host limiter and conditional GET.
 */
const { ParseError, decodeEntities } = require('./util');

const PARSER_VERSION = 'release-clock@1';
const STEP_MS = 20_000;
const WINDOW_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

// Schedule page path → series. BLS `code` names the release pages; DOL's archive page states its own schedule.
const SERIES = {
    '/schedule/news_release/empsit.htm': { series: 'jobs', code: 'empsit', title: 'THE EMPLOYMENT SITUATION' },
    '/schedule/news_release/cpi.htm': { series: 'cpi', code: 'cpi', title: 'CONSUMER PRICE INDEX' },
    '/schedule/news_release/jolts.htm': { series: 'jolts', code: 'jolts', title: 'JOB OPENINGS AND LABOR TURNOVER' },
    '/unemploy/archive.asp': { series: 'claims' },
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const M = '[A-Za-z]{3,9}\\.?';

const seriesOf = (url) => SERIES[new URL(url).pathname] || null;

/** A page's HTML → its text: table cells end in " | ", rows and blocks in a line break, <pre> keeps its lines. */
function htmlText(html) {
    const s = String(html).replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
    const text = s.split(/(<pre\b[^>]*>[\s\S]*?<\/pre\s*>)/i).map((part, i) => (i % 2
        ? `\n${part.replace(/<[^>]*>/g, '')}\n`
        : part.replace(/\s+/g, ' ')
            .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi, (_, row) => `\n${row.replace(/<\/t[dh]\s*>|<t[dh]\b[^>]*\/>/gi, ' | ').replace(/<[^>]*>/g, ' ')}\n`)
            .replace(/<br\s*\/?>|<\/(?:p|h[1-6]|div|li|caption|table|thead|tbody)\s*>/gi, '\n').replace(/<[^>]*>/g, ' '))).join('');
    return decodeEntities(text).split('\n').map((l) => l.replace(/[ \t\r\f\v]+/g, ' ').trim()).filter(Boolean).join('\n');
}

const pad = (n) => String(n).padStart(2, '0');
function dayOf(year, month, day) {
    const i = MONTHS.indexOf(String(month).slice(0, 3).toLowerCase());
    const d = new Date(Date.UTC(Number(year), i, Number(day)));
    if (i < 0 || d.getUTCDate() !== Number(day)) throw new ParseError(`not a date: ${month} ${day}, ${year}`);
    return `${year}-${pad(i + 1)}-${pad(day)}`;
}

/** A wall-clock time in US Eastern (the agencies' zone, summer time included) → epoch ms. */
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
const parts = (t) => Object.fromEntries(eastern.formatToParts(t).map((x) => [x.type, Number(x.value)]));
function easternMs(date, hour, minute) {
    const wall = Date.parse(`${date}T${pad(hour)}:${pad(minute)}:00Z`);
    const shown = (t) => { const p = parts(t); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); };
    let t = wall + (wall - shown(wall));
    t += wall - shown(t);
    return t;
}
const easternDay = (t) => { const p = parts(t); return `${p.year}-${pad(p.month)}-${pad(p.day)}`; };
function clockMs(date, clock) {
    const m = /^(\d{1,2}):(\d{2})\s*([AP])M$/i.exec(clock.trim());
    if (!m) throw new ParseError(`not a release time: ${clock}`);
    return easternMs(date, (Number(m[1]) % 12) + (m[3].toUpperCase() === 'P' ? 12 : 0), Number(m[2]));
}

/** A schedule page's text → the planned release times (ms, ascending) and the item it becomes, or a ParseError. */
function readSchedule(spec, text, at) {
    const planned = [];
    const fields = { series: spec.series, text, complete: true };
    if (spec.series === 'claims') {
        if (!/each week on Thursday morning at 8:30\s*am\s*(?:EST|ET|Eastern)/i.test(text) || !/Exceptions to this schedule/i.test(text)) throw new ParseError('the DOL archive page no longer states its weekly schedule');
        const years = [...text.matchAll(new RegExp(`Wednesday,\\s+${M}\\s+\\d{1,2}(?:st|nd|rd|th)?,\\s+(\\d{4})`, 'gi'))].map((m) => Number(m[1]));
        if (!years.length) throw new ParseError('the DOL archive page lists no exception dates');
        // The listed exceptions say how far the page vouches for its Thursdays: through the last year it names.
        Object.assign(fields, { from: easternDay(at), to: `${Math.max(...years)}-12-31` });
        if (fields.to < fields.from) throw new ParseError('the DOL archive page lists no exception date for this year or later');
        return { planned, fields };
    }
    if (!/Reference Month \| Release Date \| Release Time/i.test(text)) throw new ParseError('the BLS schedule page has no release table');
    const row = new RegExp(`^(${M}) (\\d{4}) \\| (${M}) (\\d{1,2}), (\\d{4}) \\| (\\d{1,2}:\\d{2} [AP]M) \\|$`, 'gim');
    for (const m of text.matchAll(row)) planned.push(clockMs(dayOf(m[5], m[3], m[4]), m[6]));
    if (!planned.length) throw new ParseError('the BLS schedule page lists no release');
    return { planned: planned.sort((a, b) => a - b), fields };
}

/** The planned day (YYYY-MM-DD, Eastern) of the release a BLS page's header names, or null. */
function headerDay(text) {
    const m = new RegExp(`\\d{1,2}:\\d{2}\\s*[ap]\\.?m\\.?\\s*\\((?:ET|Eastern)\\)\\s*(?:[A-Za-z]+,\\s*)?(${M})\\s+(\\d{1,2}),\\s+(\\d{4})`, 'i').exec(text.slice(0, 20000).replace(/\s+/g, ' '));
    return m ? dayOf(m[3], m[1], m[2]) : null;
}

/** When this series wants its next run, from its state after a run at `at`. */
function nextDue(state, at) {
    const open = state.planned.find((p) => p <= at && at < p + WINDOW_MS && state.captured !== p);
    const later = state.planned.find((p) => p > at);
    // The next step inside the window, if one fits; after the window nothing until the next planned time (or the daily read).
    return Math.min(state.schedule_at + DAY_MS, open != null && at + STEP_MS < open + WINDOW_MS ? at + STEP_MS : Infinity, later ?? Infinity);
}

/**
 * One run for one series. getPage(url) → { status, text } (304 → { status: 304 }); a refusal (403, 429) throws and stops
 * the round. → { items, skipped, meta, state, nextDueAt, idle }.
 */
async function resolve({ endpoint, getPage, state: saved, now }) {
    const spec = seriesOf(endpoint.url);
    if (!spec) throw new ParseError(`no release series for ${endpoint.url}`);
    const state = { planned: [], schedule_at: 0, captured: null, ...saved };
    const items = [];
    let asked = false;
    let read = false;
    const at = now();
    const open = () => (spec.code ? state.planned.find((p) => p <= at && at < p + WINDOW_MS && state.captured !== p) : undefined);
    const readScheduleNow = async () => {
        asked = read = true;
        const r = await getPage(endpoint.url);
        if (r.status === 304) { state.schedule_at = at; return; }
        const text = htmlText(r.text);
        const { planned, fields } = readSchedule(spec, text, at);
        Object.assign(state, { planned: planned.filter((p) => p > at - WINDOW_MS), schedule_at: at });
        items.push({ identity: `schedule:${spec.series}`, kind: 'release_schedule', canonical_url: endpoint.url, title: `${spec.series} release schedule`, fields: { release_clock: fields } });
    };
    // The daily schedule read comes first, unless a release is due this minute: then the release page does.
    let reread = at - state.schedule_at >= DAY_MS;
    if (reread && open() == null) await readScheduleNow();
    const due = open();
    if (due != null) {
        asked = true;
        const day = easternDay(due);
        const current = new URL(`/news.release/${spec.code}.nr0.htm`, endpoint.url).toString();
        const archive = new URL(`/news.release/archives/${spec.code}_${day.slice(5, 7)}${day.slice(8)}${day.slice(0, 4)}.htm`, endpoint.url).toString();
        const r = await getPage(current);
        const text = r.status === 304 ? null : htmlText(r.text);
        if (text && headerDay(text) === day) {
            // The dated archive copy carries every table (JOLTS keeps its levels only there); the current page is used
            // when BLS does not serve it yet.
            const a = await getPage(archive, { missingOk: true });
            const full = a.status === 200 ? htmlText(a.text) : null;
            const archived = Boolean(full) && headerDay(full) === day;
            items.push({ identity: `release:${spec.series}:${day}`, kind: 'release', canonical_url: archive, title: `${spec.title} (${day})`,
                published_at: new Date(due).toISOString(), fields: { release_clock: { series: spec.series, text: archived ? full : text }, read_from: archived ? archive : current } });
            state.captured = due;
            reread = true;      // a new release often comes with a changed calendar
        }
    }
    if (reread && !read) await readScheduleNow();
    return { items, skipped: 0, idle: !asked, state, nextDueAt: nextDue(state, at), meta: { series: spec.series, planned: state.planned.length } };
}

module.exports = { resolve, htmlText, readSchedule, headerDay, easternMs, nextDue, seriesOf, SERIES, PARSER_VERSION, STEP_MS, WINDOW_MS };
