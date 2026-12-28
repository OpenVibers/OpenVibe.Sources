'use strict';
/**
 * bls-economic-releases and dol-weekly-claims (seeds/sources.json), the release-clock resolver
 * (server/adapters/release-clock.js) on a stub that answers like www.bls.gov and oui.doleta.gov, with the pages
 * OpenVibe.Trade #634 recorded (test/fixtures/release-clock/trade-634-pages.json, copied unchanged) in the HTML shape the
 * agencies served on 2026-12-28. Every item goes through Trade's own parser (fixtures/release-clock/trade-releases.js,
 * copied from #634) the way Trade's applyItem hands it over. Nothing here calls a real site.
 *
 *   - a schedule: read once a day, one complete schedule item, the next run at the planned minute;
 *   - a release: asked from its planned minute on and never before, one release item, then nothing until the next one;
 *   - a release that is late: every 20 s for at most 10 minutes, then nothing until the next planned time;
 *   - a refused fetch: a 403 or a 429 stops the round and holds the source back longer each time;
 *   - each source's lag in GET /api/v1/sources from its first release.
 */
const assert = require('assert');
const { boot, request, site, serviceToken, suite } = require('./helpers');
const trade = require('./fixtures/release-clock/trade-releases');
const pages = require('./fixtures/release-clock/trade-634-pages.json');

const t = suite('release-clock');
const seeds = require('../seeds/sources.json').sources;
const BLS = seeds.find((s) => s.key === 'bls-economic-releases');
const DOL = seeds.find((s) => s.key === 'dol-weekly-claims');
const OFFICIAL = { 'bls-economic-releases': 'https://www.bls.gov', 'dol-weekly-claims': 'https://oui.doleta.gov', 'bls-releases-b': 'https://www.bls.gov',
    'bls-calendar-checks': 'https://www.bls.gov', 'dol-calendar-checks': 'https://oui.doleta.gov' };
const at = (iso) => Date.parse(iso);

// The recorded text in the agencies' HTML: BLS schedules are a <table> of <td> cells, releases a <pre> block, the DOL
// exceptions a table of "Release Date | Release Time" rows under its schedule sentence.
const html = (body) => `<!DOCTYPE html><html><head><title>x</title><script>var x = "<td>no</td>";</script></head><body>${body}</body></html>`;
const blsSchedule = (text) => {
    const rows = text.split('\n').slice(1).map((l) => /^(\w+ \d{4}) (\w+\. \d{2}, \d{4}) (\d{2}:\d{2} [AP]M)$/.exec(l)).filter(Boolean);
    return html(`<table><thead><tr><th>Reference Month</th>\n<th>Release Date</th>\n<th>Release Time</th></tr></thead><tbody>${rows.map((m) => `<tr>\n<td>${m[1]}</td>\n<td>${m[2]}</td>\n<td>${m[3]}</td>\n</tr>`).join('')}</tbody></table>`);
};
const dolSchedule = (text) => {
    const [intro, , ...rows] = text.split('\n');
    return html(`<p>${intro}</p><table><tr><th>Release Date</th><th>Release Time</th></tr>${rows.map((r) => `<tr><td>${r.split(' | ')[0]}</td><td>${r.split(' | ')[1]}</td></tr>`).join('')}</table>`);
};
const release = (text) => html(`<pre>\n${text}\n</pre>`);

// The stub's answers, switched per test. Each hit records the test clock it came at.
let clock = at('2026-12-04T13:00:00Z');
const answer = { schedule: 'ok', current: 'old', archive: 'missing' };
const hits = [];
const route = (name, fn) => (req) => { hits.push({ name, at: clock }); return fn(req); };
let web;
let svc;
const admin = () => serviceToken('trade', ['sources.source.read', 'sources.source.manage', 'sources.item.read']);
const row = async (key) => await svc.db.prepare('SELECT * FROM sources WHERE key = ?').get(key);
const asked = (name, from = 0) => hits.filter((h) => h.name === name && h.at >= from);
const itemsOf = async (key) => (await request(svc.base, 'GET', `/api/v1/items?source=${key}&limit=50`, { token: admin() })).body.items;
const due = async (key) => Number((await row(key)).next_due_at);

/** What Trade's applyItem hands its parser, with the stub's origin put back to the agency's. */
function tradeRead(item) {
    const url = item.canonical_url.replace(/^http:\/\/127\.0\.0\.1:\d+/, OFFICIAL[item.source_key]);
    const f = item.fields.release_clock;
    const input = { ...f, source_url: url, retrieved_at: item.provenance.retrieved_at, first_seen_at: item.provenance.first_seen_at };
    if (url === trade.SERIES[f.series].schedule) { assert.strictEqual(f.complete, true); return trade.parseSchedule(input); }
    return trade.parseReleased(input);
}

t('boot: both seeds, disabled in the file, created on a stub that answers like the agencies', async () => {
    assert.strictEqual(BLS.enabled, false);
    assert.strictEqual(DOL.enabled, false);
    const refusal = { refused403: { status: 403, body: 'Access Denied' }, refused429: { status: 429 } };
    web = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/schedule/news_release/empsit.htm': route('schedule', () => refusal[answer.schedule] || { headers: { 'Content-Type': 'text/html' }, body: blsSchedule(pages.jobs_schedule) }),
        // CPI: its next release (Dec. 10, as #634's cpi_winter page dates it) lies past this test's days.
        '/schedule/news_release/cpi.htm': route('cpi-schedule', () => ({ body: blsSchedule('Reference Month Release Date Release Time\nNovember 2026 Dec. 10, 2026 08:30 AM') })),
        '/news.release/empsit.nr0.htm': route('current', () => ({ body: release(answer.current === 'new' ? pages.jobs_winter : pages.jobs_summer) })),
        '/news.release/archives/empsit_12042026.htm': route('archive', () => (answer.archive === 'there' ? { body: release(pages.jobs_winter) } : { status: 404 })),
        '/unemploy/archive.asp': route('dol', () => ({ headers: { ETag: '"dol-1"' }, body: dolSchedule(pages.claims_schedule) })),
    });
    svc = await boot({ now: () => clock });
    const local = (s, paths) => ({ ...s, endpoints: s.endpoints.filter((e) => paths.some((p) => e.url.endsWith(p))).map((e) => ({ ...e, url: e.url.replace(OFFICIAL[s.key], web.origin) })), min_interval_ms: 0, enabled: true });
    for (const def of [local(BLS, ['/empsit.htm', '/cpi.htm']), local(DOL, ['/archive.asp']), { ...local(BLS, ['/empsit.htm']), key: 'bls-releases-b' }]) {
        const res = await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: def });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
});

t('a schedule: one complete item Trade reads, and the next run is the planned minute, nothing asked before it', async () => {
    const out = await svc.ingest.run(BLS.key);
    assert.deepStrictEqual(out.runs.map((r) => [r.state, r.items_created]), [['ok', 1], ['ok', 1]]);
    assert.deepStrictEqual(asked('current'), [], 'no release page before its planned time');
    const item = (await itemsOf(BLS.key)).find((i) => i.canonical_url.endsWith('/empsit.htm'));
    assert.strictEqual(item.kind, 'release_schedule');
    assert.strictEqual(item.canonical_url, `${web.origin}/schedule/news_release/empsit.htm`);
    assert.deepStrictEqual(Object.keys(item.fields.release_clock).sort(), ['complete', 'series', 'text']);
    assert.doesNotMatch(item.fields.release_clock.text, /<td>no<\/td>|var x/, 'scripts are not page text');
    assert.match(item.provenance.retrieved_at, /^2026-12-04T13:00:00(\.\d+)?Z$/);
    assert.strictEqual(item.provenance.first_seen_at, item.provenance.retrieved_at);
    assert.deepStrictEqual(tradeRead(item).map((r) => r.scheduled_at), ['2026-12-04T13:30:00Z', '2027-01-08T13:30:00Z', '2027-03-05T13:30:00Z', '2027-04-02T12:30:00Z'], 'summer time from 2027-03-14');
    assert.strictEqual(await due(BLS.key), at('2026-12-04T13:30:00Z'));
    clock = at('2026-12-04T13:29:59Z');
    const early = await svc.ingest.run(BLS.key);
    assert.deepStrictEqual(early.runs, [], 'a run before the planned minute asks nothing and records nothing');
    assert.deepStrictEqual(asked('current'), []);
    assert.strictEqual(asked('schedule').length, 1, 'the schedule is read once a day');
});

t('the DOL schedule: one complete item with its covered days, which Trade reads to the listed holiday exceptions', async () => {
    clock = at('2026-12-28T15:00:00Z');
    const out = await svc.ingest.run(DOL.key);
    assert.deepStrictEqual(out.runs.map((r) => [r.state, r.items_created]), [['ok', 1]]);
    const [item] = await itemsOf(DOL.key);
    const f = item.fields.release_clock;
    assert.deepStrictEqual([f.series, f.complete, f.from, f.to], ['claims', true, '2026-12-28', '2027-12-31']);
    const rows = tradeRead(item);
    assert.deepStrictEqual(rows.slice(0, 2).map((r) => r.scheduled_at), ['2026-12-31T13:30:00Z', '2027-01-07T13:30:00Z']);
    assert.ok(rows.some((r) => r.scheduled_at === '2027-11-10T13:30:00Z'), 'Veterans Day 2027 moves to the Wednesday');
    // No release page is asked for: DOL publishes the figures only as a PDF, which Sources does not read.
    assert.strictEqual(await due(DOL.key), clock + 86_400_000);
    clock = at('2026-12-29T15:00:00Z');
    await svc.ingest.run(DOL.key);
    assert.strictEqual(web.hits('/unemploy/archive.asp').at(-1).headers['if-none-match'], '"dol-1"', 'the daily read is conditional');
    clock = at('2026-12-04T13:30:00Z');
});

t('a release that is late: every 20 s from the planned minute for 10 minutes, then nothing until the next planned time', async () => {
    answer.current = 'old';
    const from = clock;
    for (let n = 0; n < 40 && clock < at('2026-12-04T13:45:00Z'); n++) {
        await svc.ingest.run(BLS.key);
        clock = Math.max(clock, await due(BLS.key));
    }
    const polls = asked('current', from).map((h) => h.at);
    assert.strictEqual(polls.length, 30);
    assert.strictEqual(polls[0], at('2026-12-04T13:30:00Z'));
    assert.strictEqual(polls.at(-1), at('2026-12-04T13:39:40Z'));
    assert.ok(polls.every((p, i) => i === 0 || p - polls[i - 1] === 20_000), 'every 20 s');
    assert.strictEqual(asked('archive').length, 0, 'the old page is not a new release');
    assert.strictEqual(await due(BLS.key), at('2026-12-05T13:00:00Z'), 'next: the daily schedule read, not the release page');
    assert.deepStrictEqual((await itemsOf(BLS.key)).map((i) => i.kind), ['release_schedule', 'release_schedule']);
});

t('a release: from its planned minute, one item Trade reads with its figures, then no more until the next planned time', async () => {
    // The same minute once more, this time with the new page there (the clock goes back; the stored plan is the 13:00 one).
    clock = at('2026-12-04T13:30:00Z');
    await svc.db.prepare('UPDATE sources SET last_request_at = NULL WHERE key = ?').run(BLS.key);
    answer.current = 'new';
    answer.archive = 'there';
    const before = asked('schedule').length;
    const out = await svc.ingest.run(BLS.key);
    assert.deepStrictEqual(out.runs.map((r) => r.state), ['ok']);
    const item = (await itemsOf(BLS.key)).find((i) => i.kind === 'release');
    assert.ok(item, 'a release item');
    assert.strictEqual(item.canonical_url, `${web.origin}/news.release/archives/empsit_12042026.htm`);
    assert.strictEqual(item.fields.read_from, item.canonical_url, 'read from the dated archive copy');
    assert.strictEqual(item.published_at, '2026-12-04T13:30:00.000Z');
    const r = tradeRead(item);
    assert.deepStrictEqual([r.id, r.scheduled_at, r.first_seen_at, r.value, r.previous, r.revised], ['jobs:2026-11', '2026-12-04T13:30:00Z', '2026-12-04T13:30:00Z', -6000, 165000, 144000]);
    assert.strictEqual(asked('schedule').length, before + 1, 'and the schedule again, in the run that found a new release');
    const polls = asked('current').length;
    for (const s of ['13:30:20', '13:35:00', '13:39:59']) {
        clock = at(`2026-12-04T${s}Z`);
        assert.deepStrictEqual((await svc.ingest.run(BLS.key)).runs, []);
    }
    assert.strictEqual(asked('current').length, polls, 'no more after the release is there');
    const plan = async (url) => JSON.parse((await svc.db.prepare('SELECT value FROM source_state WHERE source_key = ? AND name = ?').get(BLS.key, `clock:${url}`)).value);
    assert.strictEqual((await plan(`${web.origin}/schedule/news_release/empsit.htm`)).schedule_at, at('2026-12-04T13:30:00Z'), 'its schedule read again now');
    assert.strictEqual(await due(BLS.key), at('2026-12-05T13:00:00Z'), 'next: the CPI page\'s daily read; no release page until Jan. 8');
});

t('without the archive copy yet, the release is read from the current page and still dated by its archive address', async () => {
    clock = at('2026-12-04T13:30:40Z');
    answer.archive = 'missing';
    const out = await svc.ingest.run('bls-releases-b');
    assert.deepStrictEqual(out.runs.map((r) => [r.state, r.items_created]), [['ok', 2]], 'its first run: the schedule, then the release');
    const item = (await itemsOf('bls-releases-b')).find((i) => i.kind === 'release');
    assert.strictEqual(item.fields.read_from, `${web.origin}/news.release/empsit.nr0.htm`);
    assert.deepStrictEqual([tradeRead(item).value, tradeRead(item).first_seen_at], [-6000, '2026-12-04T13:30:40Z']);
});

t('GET /api/v1/sources: a release clock shows its lag from its first release', async () => {
    await svc.jobs.lag.runOnce();
    const res = await request(svc.base, 'GET', '/api/v1/sources', { token: admin() });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.lag.sources[BLS.key], { lag_seconds_p50: 0, lag_seconds_p90: 0, samples: 1 });
    assert.deepStrictEqual(res.body.lag.sources['bls-releases-b'], { lag_seconds_p50: 40, lag_seconds_p90: 40, samples: 1 });
    assert.deepStrictEqual(res.body.lag.sources[DOL.key], { lag_seconds_p50: null, lag_seconds_p90: null, samples: 0 });
    const one = await request(svc.base, 'GET', `/api/v1/sources/${BLS.key}`, { token: admin() });
    assert.deepStrictEqual(one.body.lag, res.body.lag.sources[BLS.key]);
});

t('a refused fetch: a 403 stops the round and waits 10 minutes, the next refusal 20, then 40; no item changes', async () => {
    const itemsBefore = await itemsOf(BLS.key);
    clock = at('2026-12-05T13:30:00Z');     // the daily schedule read is due
    const cpi = asked('cpi-schedule').length;
    const waits = [];
    for (const refusal of ['refused403', 'refused403', 'refused429']) {
        answer.schedule = refusal;
        await svc.db.prepare('UPDATE sources SET not_before = 0, last_request_at = NULL WHERE key = ?').run(BLS.key);
        const out = await svc.ingest.run(BLS.key);
        assert.deepStrictEqual(out.runs.map((r) => r.error_code), [refusal === 'refused429' ? 'upstream_429' : 'http_403']);
        waits.push(Number((await row(BLS.key)).not_before) - clock);
        // Held back: the scheduler's next pick asks nothing.
        await svc.db.prepare('UPDATE sources SET last_request_at = NULL WHERE key = ?').run(BLS.key);
        clock += 60_000;
        assert.deepStrictEqual((await svc.ingest.run(BLS.key)).runs.map((r) => r.error_code), ['local_rate_limit']);
    }
    assert.deepStrictEqual(waits, [600_000, 1_200_000, 2_400_000]);
    assert.strictEqual(asked('cpi-schedule').length, cpi, 'the round stopped: the CPI page on the same host was not asked');
    assert.deepStrictEqual(await itemsOf(BLS.key), itemsBefore);
    answer.schedule = 'ok';
});

t('the registry takes release-clock only on a schedule page it knows', async () => {
    const bad = { ...BLS, key: 'release-clock-bad', endpoints: [{ ...BLS.endpoints[0], url: `${web.origin}/schedule/news_release/ppi.htm` }] };
    const res = await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: bad });
    assert.strictEqual(res.status, 422);
    assert.match(res.body.detail, /release-clock needs a schedule page it knows/);
});

// Pages the agencies could serve that Trade's parser refuses: each one Sources must refuse too, never a complete schedule.
const table = (rows) => html(`<table><tr><th>Reference Month</th><th>Release Date</th><th>Release Time</th></tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`);
const JOBS = [['November 2026', 'Dec. 11, 2026', '08:30 AM'], ['December 2026', 'Jan. 08, 2027', '08:30 AM'], ['February 2027', 'Mar. 05, 2027', '08:30 AM'], ['March 2027', 'Apr. 02, 2027', '08:30 AM']];
const DOL_INTRO = pages.claims_schedule.split('\n')[0];
const dolPage = (rows) => html(`<p>${DOL_INTRO}</p><table><tr><th>Release Date</th><th>Release Time</th></tr>${rows.map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>`);
const bad = { bls: table(JOBS), dol: '', current: '' };
let badWeb;
const BAD_JOBS = 'bls-calendar-checks';
const BAD_DOL = 'dol-calendar-checks';
const releaseClock = require('../server/adapters/release-clock');
const tradeSchedule = (series, page, extra = {}) => trade.parseSchedule({ series, source_url: trade.SERIES[series].schedule, text: releaseClock.htmlText(page), ...extra });
const runOf = async (key) => {
    await svc.db.prepare('UPDATE sources SET last_request_at = NULL, not_before = 0 WHERE key = ?').run(key);
    return (await svc.ingest.run(key)).runs;
};

t('reject-invalid-complete-calendar: a repeated month, a row with no time, 13:30 AM and an untimed DOL exception are refused, as Trade refuses them', async () => {
    badWeb = await site({
        '/robots.txt': () => ({ status: 404 }),
        '/schedule/news_release/empsit.htm': () => ({ body: bad.bls }),
        '/news.release/empsit.nr0.htm': () => ({ body: release(bad.current) }),
        '/unemploy/archive.asp': () => ({ body: bad.dol }),
    });
    const local = (s, key, path) => ({ ...s, key, endpoints: s.endpoints.filter((e) => e.url.endsWith(path)).map((e) => ({ ...e, url: e.url.replace(OFFICIAL[s.key], badWeb.origin) })), min_interval_ms: 0, enabled: true });
    for (const def of [local(BLS, BAD_JOBS, '/empsit.htm'), local(DOL, BAD_DOL, '/archive.asp')]) {
        assert.strictEqual((await request(svc.base, 'POST', '/api/v1/sources', { token: admin(), body: def })).status, 201);
    }
    clock = at('2026-12-10T13:00:00Z');
    const bls = {
        'a reference month twice': [table([...JOBS, ['March 2027', 'Apr. 09, 2027', '08:30 AM']]), /reference month 2027-03 twice/, /duplicate reference period/],
        'a row whose time is not set': [table([...JOBS, ['April 2027', 'May 07, 2027', '(1)']]), /a BLS release row Sources cannot read: April 2027/, /incomplete BLS schedule parse/],
        'a clock of 13:30 AM': [table([JOBS[0], ['December 2026', 'Jan. 08, 2027', '13:30 AM']]), /not a release time: 13:30 AM/, /invalid Eastern clock time/],
    };
    for (const [name, [page, ours, theirs]] of Object.entries(bls)) {
        assert.throws(() => tradeSchedule('jobs', page), theirs, `Trade refuses ${name}`);
        bad.bls = page;
        const runs = await runOf(BAD_JOBS);
        assert.deepStrictEqual(runs.map((r) => r.state), ['parse_error'], name);
        assert.match(runs[0].detail, ours, name);
    }
    // DOL: an exception Wednesday with no stated time would leave Trade the ordinary Thursday 8:30 (Veterans Day 2027).
    clock = at('2026-12-28T15:00:00Z');
    const rows = [['Wednesday, November 25, 2026', '8:30 AM EST'], ['Wednesday, November 10, 2027', 'TBD'], ['Wednesday, November 24, 2027', '8:30 AM EST']];
    const thursday = tradeSchedule('claims', dolPage(rows), { from: '2026-12-28', to: '2027-12-31' }).find((r) => r.id === 'claims:2027-11-06');
    assert.strictEqual(thursday.scheduled_at, '2027-11-11T13:30:00Z', 'what Trade would make of it: the holiday Thursday');
    const dol = {
        'an exception with no stated time': [dolPage(rows), /Wednesday, November 10, 2027 has no stated release time/],
        'an exception on a day that is not a Wednesday': [dolPage([rows[0], ['Wednesday, November 11, 2027', '8:30 AM EST']]), /is not a Wednesday/],
        'an exception on another weekday': [dolPage([rows[0], ['Friday, July 2, 2027', '8:30 AM EST']]), /is not on a Wednesday/],
    };
    for (const [name, [page, ours]] of Object.entries(dol)) {
        bad.dol = page;
        const runs = await runOf(BAD_DOL);
        assert.deepStrictEqual(runs.map((r) => r.state), ['parse_error'], name);
        assert.match(runs[0].detail, ours, name);
    }
    assert.deepStrictEqual(await itemsOf(BAD_JOBS), [], 'no schedule item from a refused page');
    assert.deepStrictEqual(await itemsOf(BAD_DOL), []);
    // Exceptions listed further ahead than Trade takes (two years): the covered days end at the last year end within them.
    bad.dol = dolPage([rows[0], rows[2], ['Wednesday, November 22, 2028', '8:30 AM EST'], ['Wednesday, November 21, 2029', '8:30 AM EST']]);
    assert.deepStrictEqual((await runOf(BAD_DOL)).map((r) => r.state), ['ok']);
    const [item] = await itemsOf(BAD_DOL);
    assert.deepStrictEqual([item.fields.release_clock.from, item.fields.release_clock.to], ['2026-12-28', '2027-12-31']);
    assert.ok(tradeRead(item).length > 50, 'and Trade reads it');
});

t('a release page whose header clock Trade refuses is not the release; a calendar refused after a release keeps the release and fails the next run', async () => {
    bad.bls = table(JOBS);
    clock = at('2026-12-11T13:00:00Z');
    assert.deepStrictEqual((await runOf(BAD_JOBS)).map((r) => [r.state, r.items_created]), [['ok', 1]]);
    assert.strictEqual(await due(BAD_JOBS), at('2026-12-11T13:30:00Z'));
    const header = '8:30 a.m. (ET) Friday, December 11, 2026';
    const page = pages.jobs_winter.replace('8:30 a.m. (ET) Friday, December 4, 2026', header);
    bad.current = page.replace('8:30 a.m.', '13:30 a.m.');
    assert.throws(() => trade.parseReleased({ series: 'jobs', source_url: 'https://www.bls.gov/news.release/archives/empsit_12112026.htm', text: releaseClock.htmlText(release(bad.current)), retrieved_at: '2026-12-11T13:30:00Z' }), /invalid Eastern clock time/);
    clock = at('2026-12-11T13:30:00Z');
    assert.deepStrictEqual((await runOf(BAD_JOBS)).map((r) => [r.state, r.items_created]), [['ok', 0]]);
    assert.deepStrictEqual((await itemsOf(BAD_JOBS)).map((i) => i.kind), ['release_schedule'], 'not taken as the release');
    // The release is there; the calendar read again in the same run now lists a month twice.
    bad.current = page;
    bad.bls = table([...JOBS, ['March 2027', 'Apr. 09, 2027', '08:30 AM']]);
    clock = at('2026-12-11T13:30:20Z');
    const found = await runOf(BAD_JOBS);
    assert.deepStrictEqual(found.map((r) => [r.state, r.items_created]), [['ok', 1]]);
    assert.match(found[0].detail, /the schedule page was refused: .*twice/);
    const item = (await itemsOf(BAD_JOBS)).find((i) => i.kind === 'release');
    assert.strictEqual(item.canonical_url, `${badWeb.origin}/news.release/archives/empsit_12112026.htm`);
    assert.strictEqual(tradeRead(item).scheduled_at, '2026-12-11T13:30:00Z');
    assert.ok(await due(BAD_JOBS) <= clock, 'the schedule is asked again at once');
    clock = at('2026-12-11T13:30:40Z');
    const next = await runOf(BAD_JOBS);
    assert.deepStrictEqual(next.map((r) => r.state), ['parse_error'], 'the refused calendar is a recorded failure');
    assert.strictEqual((await itemsOf(BAD_JOBS)).length, 2, 'and changes no item');
});

t('stop', async () => {
    await svc.stop();
    await web.close();
    if (badWeb) await badWeb.close();
});

t.run();
