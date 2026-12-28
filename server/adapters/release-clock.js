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
// Trade's parser (docs/releases-clock.md there) refuses a calendar with any row it cannot read; a schedule item is only
// `complete: true` when every row, clock and exception here passes the same checks, so Sources refuses the same pages.
function dayOf(year, month, day) {
    const i = MONTHS.indexOf(String(month).slice(0, 3).toLowerCase());
    const d = new Date(Date.UTC(Number(year), i, Number(day)));
    if (i < 0 || d.getUTCDate() !== Number(day) || Number(year) < 2000 || Number(year) > 2100) throw new ParseError(`not a date: ${month} ${day}, ${year}`);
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
const shownWall = (t) => { const p = parts(t); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); };
/** A 12-hour Eastern clock ("8:30 AM", "8:30 a.m.") on a day → epoch ms; 13:30 AM, 8:60 AM and a time summer time skips or repeats are no time. */
function clockMs(date, clock) {
    const m = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(String(clock).trim());
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) > 59) throw new ParseError(`not a release time: ${clock}`);
    const hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
    const t = easternMs(date, hour, Number(m[2]));
    const wall = Date.parse(`${date}T${pad(hour)}:${m[2]}:00Z`);
    if (shownWall(t) !== wall || shownWall(t - 3600_000) === wall || shownWall(t + 3600_000) === wall) throw new ParseError(`not one Eastern time: ${clock} on ${date}`);
    return t;
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_ROWS = 750;
const MAX_SPAN_MS = 2 * 366 * DAY_MS;      // the longest DOL coverage Trade takes

/** A schedule page's text → the planned release times (ms, ascending) and the item it becomes, or a ParseError. */
function readSchedule(spec, text, at) {
    const planned = [];
    const fields = { series: spec.series, text, complete: true };
    if (spec.series === 'claims') {
        if (!/each week on Thursday morning at 8:30\s*am\s*(?:EST|ET|Eastern)/i.test(text) || !/Exceptions to this schedule/i.test(text)) throw new ParseError('the DOL archive page no longer states its weekly schedule');
        // Every exception the page lists: each Wednesday it names (anywhere, as Trade reads them), and each row that opens
        // with a day. Each must be a real Wednesday at 8:30 AM Eastern, the only exception Trade reads: one without a stated
        // time (or on another day) would leave Trade its ordinary Thursday, so the page is refused instead of delivered.
        const day = `(${WEEKDAYS.join('|')}),\\s+(${M})\\s+(\\d{1,2})(?:st|nd|rd|th)?,\\s+(\\d{4})`;
        const listed = [...text.matchAll(new RegExp(`(^|\\b)${day}(\\s*\\|?\\s*8:30\\s*AM\\s*(?:EST|ET|Eastern)\\b)?`, 'gim'))]
            .filter((m) => /^wednesday$/i.test(m[2]) || m.index === 0 || text[m.index - 1] === '\n');
        const years = [];
        for (const m of listed) {
            const date = dayOf(m[5], m[3], m[4]);
            if (WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()].toLowerCase() !== m[2].toLowerCase()) throw new ParseError(`the DOL exception ${m[0].trim()} is not a ${m[2]}`);
            if (!/^wednesday$/i.test(m[2])) throw new ParseError(`the DOL exception ${m[0].trim()} is not on a Wednesday`);
            if (!m[6]) throw new ParseError(`the DOL exception ${m[0].trim()} has no stated release time`);
            years.push(Number(m[5]));
        }
        if (!years.length) throw new ParseError('the DOL archive page lists no exception dates');
        // The listed exceptions say how far the page vouches for its Thursdays: through the last year it names, and at most
        // the two years Trade takes (to the last year end within them).
        const from = easternDay(at);
        let last = Math.max(...years);
        while (last >= Number(from.slice(0, 4)) && Date.parse(`${last}-12-31`) - Date.parse(from) > MAX_SPAN_MS) last--;
        Object.assign(fields, { from, to: `${last}-12-31` });
        if (fields.to < fields.from) throw new ParseError('the DOL archive page lists no exception date for this year or later');
        return { planned, fields };
    }
    if (!/Reference Month \| Release Date \| Release Time/i.test(text)) throw new ParseError('the BLS schedule page has no release table');
    // Every line that opens with a reference month is a release row and must read in full: one Sources cannot read (a
    // time not yet set, a cell more) is not skipped into a shorter calendar called complete.
    const row = new RegExp(`^(${M}) (\\d{4}) \\| (${M}) (\\d{1,2}), (\\d{4}) \\| (\\d{1,2}:\\d{2} [AP]M) \\|$`, 'i');
    const opens = new RegExp(`^\\s*(?:${M})\\s+\\d{4}\\s*(?:\\||${M})`, 'i');
    const months = new Set();
    for (const line of text.split('\n').filter((l) => opens.test(l))) {
        const m = row.exec(line);
        if (!m) throw new ParseError(`a BLS release row Sources cannot read: ${line.slice(0, 120)}`);
        const month = dayOf(m[2], m[1], 1).slice(0, 7);
        if (months.has(month)) throw new ParseError(`the BLS schedule lists reference month ${month} twice`);
        months.add(month);
        planned.push(clockMs(dayOf(m[5], m[3], m[4]), m[6]));
    }
    if (!planned.length) throw new ParseError('the BLS schedule page lists no release');
    if (planned.length > MAX_ROWS) throw new ParseError(`the BLS schedule lists more than ${MAX_ROWS} releases`);
    return { planned: planned.sort((a, b) => a - b), fields };
}

/** The planned day (YYYY-MM-DD, Eastern) of the release a BLS page's header names, or null (none, or a day or clock Trade refuses). */
function headerDay(text) {
    const m = new RegExp(`(\\d{1,2}:\\d{2}\\s*[ap]\\.?m\\.?)\\s*\\((?:ET|Eastern)\\)\\s*(?:[A-Za-z]+,\\s*)?(${M})\\s+(\\d{1,2}),\\s+(\\d{4})`, 'i').exec(text.slice(0, 20000).replace(/\s+/g, ' '));
    if (!m) return null;
    try {
        const day = dayOf(m[4], m[2], m[3]);
        clockMs(day, m[1]);
        return day;
    } catch (err) {
        if (err instanceof ParseError) return null;
        throw err;
    }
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
    let refused = null;
    if (reread && !read) {
        try {
            await readScheduleNow();
        } catch (err) {
            // A calendar refused right after a release was found: the release is delivered all the same, the old plan
            // stays, and the schedule is read again in the next run, where its refusal is that run's recorded failure.
            if (!(err instanceof ParseError) || !items.length) throw err;
            state.schedule_at = 0;
            refused = `the schedule page was refused: ${err.message}`;
        }
    }
    return { items, skipped: 0, idle: !asked, state, nextDueAt: nextDue(state, at), meta: { series: spec.series, planned: state.planned.length, ...(refused ? { refused } : {}) } };
}

module.exports = { resolve, htmlText, readSchedule, headerDay, easternMs, nextDue, seriesOf, SERIES, PARSER_VERSION, STEP_MS, WINDOW_MS };
