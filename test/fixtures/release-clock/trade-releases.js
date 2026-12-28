'use strict';
/* Test only. OpenVibe.Trade's own release parser, copied unchanged from OpenVibe.Trade #634 (head 6b56218,
 * server/domain/releases.js) so the Sources test reads what Sources delivers by Trade's rules. Do not edit: copy again. */
/** Public agency release clock. No prices, forecasts or release-time network calls. A calendar time, actual
 * stated publication time, and observed retrieval are distinct. Sources owns any new page retrieval; this
 * module reads only reviewed public snapshots. See docs/releases-clock.md. */
const DAY = 86_400_000;
const BLS = 'bls-economic-releases';
const DOL = 'dol-weekly-claims';
const blsSchedule = (code) => `https://www.bls.gov/schedule/news_release/${code}.htm`;
const SERIES = Object.freeze({
    jobs: { code: 'empsit', source: BLS, name: 'Employment Situation — nonfarm payroll change', unit: 'jobs', schedule: blsSchedule('empsit') },
    cpi: { code: 'cpi', source: BLS, name: 'Consumer Price Index — all items', unit: 'percent m/m SA', schedule: blsSchedule('cpi') },
    claims: { source: DOL, name: 'Initial unemployment insurance claims (SA)', unit: 'claims', schedule: 'https://oui.doleta.gov/unemploy/archive.asp' },
    jolts: { code: 'jolts', source: BLS, name: 'Job openings (JOLTS, SA)', unit: 'thousand openings', schedule: blsSchedule('jolts') },
});
const SOURCES = [BLS, DOL];
const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const M = '[A-Za-z]{3,9}\\.?';
const NUM = '[+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';
const pad = (n) => String(n).padStart(2, '0');
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const intDate = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Error('invalid calendar date');
    const n = Date.parse(`${v}T00:00:00Z`);
    if (!Number.isFinite(n) || iso(n).slice(0,10) !== v || +v.slice(0,4) < 2000 || +v.slice(0,4) > 2100) throw Error('invalid calendar date');
    return n;
};
const dayOf = (year, month, day) => {
    const i = MONTHS.indexOf(String(month).slice(0,3).toLowerCase());
    const v = `${year}-${pad(i+1)}-${pad(day)}`;
    intDate(v); return v;
};
const periodOf = (month, year) => dayOf(year, month, 1).slice(0,7);
const previousMonth = (period) => iso(Date.parse(`${period}-01T00:00:00Z`) - DAY).slice(0,7);
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function utcEastern(date, clock) {
    const day = intDate(date);
    const m = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(clock);
    if (!m || +m[1] < 1 || +m[1] > 12 || +m[2] > 59) throw Error('invalid Eastern clock time');
    const hour = +m[1] % 12 + (m[3].toLowerCase() === 'p' ? 12 : 0);
    const wall = day + hour * 3600000 + +m[2] * 60000;
    // ICU's historical timezone rules, not a fixed -05:00. The source's times are daytime, but reject gaps.
    const shown = (t) => { const p = Object.fromEntries(eastern.formatToParts(new Date(t)).map(x => [x.type,x.value])); return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second); };
    const first = wall + (wall - shown(wall));
    const second = first + (wall - shown(first));
    if (shown(second) !== wall || shown(second - 3600000) === wall || shown(second + 3600000) === wall) throw Error('ambiguous Eastern clock time');
    return iso(second);
}
function instant(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) throw Error('timestamp needs seconds and zone');
    intDate(v.slice(0,10));
    if (+v.slice(11,13)>23 || +v.slice(14,16)>59 || +v.slice(17,19)>59 || !Number.isFinite(Date.parse(v))) throw Error('invalid timestamp');
    return iso(Date.parse(v));
}
function bounds(q = {}) {
    const parse = (x) => x === undefined ? null : /^\d{4}-\d{2}-\d{2}$/.test(typeof x === 'string' ? x : '') ? iso(intDate(x)) : instant(x);
    const from = parse(q.from), to = parse(q.to);
    const limit = q.limit === undefined ? 100 : typeof q.limit === 'string' && /^\d{1,3}$/.test(q.limit) ? Number(q.limit) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500 || (from && to && from >= to)) throw Error('invalid release range or limit (1–500)');
    return { from, to, limit };
}
const specOf = (series) => { const s = Object.hasOwn(SERIES,series) && SERIES[series]; if (!s) throw Error('unknown release series'); return s; };
const row = (series, period, scheduled, url) => ({ id: `${series}:${period}`, series, name: specOf(series).name,
    reference_period: period, scheduled_at: scheduled, published_at: null, first_seen_at: null,
    value: null, previous: null, revised: null, unit: specOf(series).unit, source_url: url,
    source: specOf(series).source });
// Sources provides the extracted text of the public page (tables retain rows/cells); handle simple HTML captures too.
function sourceText(t) {
    if (typeof t !== 'string' || t.length > 2_000_000) throw Error('invalid recorded page text');
    return t.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,'')
        .replace(/<\/(?:tr|p|h[1-6]|pre|div)>/gi,'\n').replace(/<\/(?:td|th)>/gi,' | ').replace(/<[^>]+>/g,' ')
        .replace(/&nbsp;|&#160;|\u00a0/g,' ').replace(/&minus;|&#8722;|\u2212/g,'-').replace(/&amp;/g,'&').replace(/[\u2018\u2019]/g,"'");
}
function parseSchedule({ series, source_url, text, from, to }) {
    const s = specOf(series);
    if (source_url !== s.schedule) throw Error('unreviewed schedule source');
    const t = sourceText(text);
    const rows = new Map();
    const add = (period, date, clock) => {
        const value = row(series, period, utcEastern(date,clock),source_url);
        if (rows.has(period)) throw Error('duplicate reference period in schedule');
        rows.set(period,value);
    };
    if (series === 'claims') {
        if (!/each week on Thursday morning at 8:30\s*a\.?m\.?\s*(?:EST|ET|Eastern)/i.test(t) || !/Exceptions to this schedule/i.test(t)) throw Error('unknown DOL schedule layout');
        const exceptions = new Map();
        const re = new RegExp(`Wednesday,\\s+(${M})\\s+(\\d{1,2})(?:st|nd|rd|th)?,\\s+(\\d{4})\\s*\\|?\\s*8:30\\s*AM\\s*(?:EST|ET|Eastern)`, 'gi');
        for (const m of t.matchAll(re)) {
            const date = dayOf(m[3],m[1],m[2]), w = intDate(date);
            if (new Date(w).getUTCDay() !== 3) throw Error('DOL exception weekday mismatch');
            exceptions.set(iso(w+DAY).slice(0,10),date);
        }
        const lo = intDate(from), hi = intDate(to);
        // Only a bounded, actually reviewed calendar coverage. Don't guess unlisted later-year holiday exceptions.
        const maxYear = Math.max(...[...exceptions.values()].map(d=>+d.slice(0,4)));
        if (hi < lo || hi-lo > 2*366*DAY || +to.slice(0,4)>maxYear) throw Error('DOL schedule coverage not verified');
        for (let d=lo; d<=hi; d+=DAY) if (new Date(d).getUTCDay()===4) {
            const normal = iso(d).slice(0,10), date = exceptions.get(normal)||normal;
            if (intDate(date)>=lo && intDate(date)<=hi) add(iso(d-5*DAY).slice(0,10),date,'8:30 AM');
        }
    } else {
        if (!/Reference Month\s*(?:\|\s*)?Release Date\s*(?:\|\s*)?Release Time/i.test(t)) throw Error('unknown BLS calendar layout');
        const re = new RegExp(`^\\s*(${M})\\s+(\\d{4})\\s*\\|?\\s*(${M})\\s+(\\d{1,2}),\\s+(\\d{4})\\s*\\|?\\s*(\\d{1,2}:\\d{2}\\s*[AP]M)\\s*\\|?\\s*$`,'gim');
        for (const m of t.matchAll(re)) add(periodOf(m[1],m[2]),dayOf(m[5],m[3],m[4]),m[6]);
        // Unknown row shapes are not silently interpreted as a shorter complete calendar.
        const candidates=t.split(/\r?\n/).filter(l=>new RegExp(`^\\s*(?:${M})\\s+\\d{4}\\s*(?:\\||${M})`, 'i').test(l));
        if(candidates.length>rows.size)throw Error('incomplete BLS schedule parse');
    }
    if (!rows.size || rows.size > 750) throw Error('no usable schedule rows');
    return [...rows.values()].sort((a,b)=>a.scheduled_at.localeCompare(b.scheduled_at));
}
const numeric = (x) => typeof x === 'string' && new RegExp(`^${NUM}$`).test(x.trim()) && Number.isFinite(Number(x.replace(/,/g,''))) ? Number(x.replace(/,/g,'')) : null;
const signed = (verb,x) => numeric(x) == null ? null : /decreas|fell|fall|declin|lost/i.test(verb) ? -Math.abs(numeric(x)) : Math.abs(numeric(x));
const tableCells = (text,label) => {
    const lines=text.split('\n').filter(l=>l.trim().startsWith(label+' |') || l.trim().startsWith(label+'|'));
    if(lines.length!==1)return [];
    const parts=lines[0].split('|').slice(1);if(parts.length && parts[parts.length-1].trim()==='')parts.pop();
    return parts.map(numeric);
};
function parseReleased({ series, source_url, text, retrieved_at, first_seen_at }, { archiveBackfill = false } = {}) {
    const s=specOf(series), t=sourceText(text), plain=t.replace(/\s+/g,' ');
    const header=new RegExp(`(\\d{1,2}:\\d{2}\\s*[ap]\\.?m\\.?)\\s*\\((?:ET|Eastern)\\)\\s*(?:[A-Za-z]+,\\s*)?(${M})\\s+(\\d{1,2}),\\s+(\\d{4})`,'i').exec(plain.slice(0,16000));
    if(!header) throw Error('missing official release header');
    const date=dayOf(header[4],header[2],header[3]), timestamp=utcEastern(date,header[1]);
    const compact=date.replace(/-/g,'');
    const url= series==='claims' ? `https://oui.doleta.gov/press/${date.slice(0,4)}/${compact.slice(4)}${compact.slice(2,4)}.pdf` : `https://www.bls.gov/news.release/archives/${s.code}_${compact.slice(4)}${compact.slice(0,4)}.htm`;
    if(source_url!==url) throw Error('unreviewed release source or mismatched archive date');
    const seen=archiveBackfill && retrieved_at==null?null:instant(retrieved_at);
    if(seen && seen<timestamp) throw Error('recorded before release schedule');
    const first=archiveBackfill?null:first_seen_at==null?seen:instant(first_seen_at);
    if(first && (first<timestamp || first>seen)) throw Error('invalid first seen time');
    let period,value=null,previous=null,revised=null;
    if(series==='claims') {
        const m=new RegExp(`In the week ending\\s+(${M})\\s+(\\d{1,2}),\\s+the advance figure for seasonally adjusted initial claims was\\s+(${NUM})`,'i').exec(plain);
        if(!m) throw Error('missing claims reference period');
        period=dayOf(header[4],m[1],m[2]); if(period>date) period=dayOf(+header[4]-1,m[1],m[2]);
        if(intDate(date)-intDate(period)>14*DAY || new Date(intDate(period)).getUTCDay()!==6) throw Error('claims reference date mismatch');
        value=numeric(m[3]);
        const para=plain.slice(m.index,m.index+650).split(/The 4-week moving average|The advance seasonally adjusted insured|The advance number for seasonally adjusted insured|UNADJUSTED DATA/i)[0];
        const rev=new RegExp(`previous week's level was revised [^.;]*?from (${NUM}) to (${NUM})`,'i').exec(para);
        const prev=new RegExp(`previous week's unrevised level of (${NUM})`,'i').exec(para);
        if(rev){previous=numeric(rev[1]);revised=numeric(rev[2]);} else if(prev) previous=numeric(prev[1]);
    } else {
        const title=series==='jobs'?'THE EMPLOYMENT SITUATION':series==='cpi'?'CONSUMER PRICE INDEX':'JOB OPENINGS AND LABOR TURNOVER';
        const m=new RegExp(`${title}\\s*[-–—�]\\s*(${M})\\s+(\\d{4})`,'i').exec(plain);
        if(!m) throw Error('missing release reference period');
        period=periodOf(m[1],m[2]); const prevMonth=previousMonth(period), prevName=MONTHS[+prevMonth.slice(5)-1]+'[a-z]*';
        const body=plain.slice(m.index);
        if(series==='jobs') {
            const headline=body.slice(0,1100);
            const change=new RegExp(`total nonfarm payroll employment\\s+(increased|rose|decreased|declined|fell)\\s+(?:by\\s+)?(${NUM})`,'i').exec(headline);
            const paren=new RegExp(`total nonfarm payroll employment(?:[^.;()]{0,95})?\\((${NUM})\\)`,'i').exec(headline);
            value=change?signed(change[1],change[2]):paren?numeric(paren[1]):null;
            const revision=new RegExp(`(?:change(?: in total nonfarm payroll employment)? for ${prevName}) was revised [^.;]{0,120}?from (${NUM}) to (${NUM})`,'i').exec(body);
            if(revision){previous=numeric(revision[1]);revised=numeric(revision[2]);}
        } else if(series==='cpi') {
            const a=t.indexOf('Table A.'), table=a>=0?t.slice(a,t.indexOf('Table B.',a)>0?t.indexOf('Table B.',a):a+20000):'';
            const cells=tableCells(table,'All items');
            if(cells.length===8){value=cells[6];previous=cells[5];}
            else {
                const m=new RegExp(`\\(CPI-U\\)\\s+(increased|rose|decreased|fell|declined)\\s+(${NUM}) percent on a seasonally adjusted basis`,'i').exec(body.slice(0,1500));
                if(m)value=signed(m[1],m[2]);
                if(/\(CPI-U\)\s+(?:was |remained )?unchanged on a seasonally adjusted basis/i.test(body.slice(0,500))) value=0;
                const p=new RegExp(`after (rising|increasing|falling|decreasing|declining) (${NUM}) percent in ${prevName}`,'i').exec(body.slice(0,800));
                if(p)previous=signed(p[1],p[2]);
            }
        } else {
            const a=t.indexOf('Table A.'), table=a>=0?t.slice(a,t.indexOf('Table 1.',a)>0?t.indexOf('Table 1.',a):a+30000):'';
            const levels=table.split(/RATES BY INDUSTRY/i)[0];
            const cells=tableCells(levels,'Total'); if(cells.length===9 && /LEVELS BY INDUSTRY/i.test(table)){
                value=cells[2];
                const rev=new RegExp(`job openings for ${prevName} was revised`,'i').test(body);
                if(rev)revised=cells[1];else previous=cells[1];
            }
        }
    }
    // An embargo/"for release" header is scheduled time, not proof of actual publication. Only explicit source-stated
    // publication timestamps with a zone and seconds are admitted; most archived pages leave this null.
    const stated=/\bPublished:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))\b/i.exec(plain.slice(header.index,header.index+600));
    const published=stated?instant(stated[1]):null;
    if(published && ((seen && published>seen) || published<timestamp)) throw Error('invalid stated publication time');
    return {...row(series,period,timestamp,source_url),published_at:published,first_seen_at:first,value,previous,revised};
}
// Keyset pagination over the complete sort tuple, anchored to the first page's clock: time advancing does not move a
// release from the upcoming to the historical side between requests. Bounds belong to the cursor, not to another query.
function cursorOf(raw, range, now) {
    if(raw===undefined)return null;
    if(typeof raw!=='string'||raw.length>500||! /^[A-Za-z0-9_-]+$/.test(raw))throw Error('invalid release cursor');
    let p;try{p=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));}catch{throw Error('invalid release cursor');}
    if(!p||p.from!==range.from||p.to!==range.to||typeof p.id!=='string'||! /^(jobs|cpi|claims|jolts):\d{4}-\d{2}(?:-\d{2})?$/.test(p.id))throw Error('invalid release cursor bounds');
    try{if(instant(p.anchor)!==p.anchor||instant(p.scheduled_at)!==p.scheduled_at||p.anchor>now)throw Error();}catch{throw Error('invalid release cursor timestamp');}
    return p;
}
function compareRows(a,b,anchor) {
    const futureA=a.scheduled_at>=anchor, futureB=b.scheduled_at>=anchor;
    return futureA!==futureB ? (futureA?-1:1) : (futureA?a.scheduled_at.localeCompare(b.scheduled_at):b.scheduled_at.localeCompare(a.scheduled_at))||a.id.localeCompare(b.id);
}
function createReleases({ store, rights }) {
    const db=store.db;
    const can=(source,use)=>rights.may(source,'store') === true && rights.may(source,use) === true;
    const all=db.prepare('SELECT * FROM trade_release_clock_items WHERE source = ANY(?::text[]) ORDER BY captured_at DESC, item_id ASC');
    const old=db.prepare('SELECT * FROM trade_release_clock_items WHERE item_id = ? FOR UPDATE');
    const save=db.prepare(`INSERT INTO trade_release_clock_items(item_id, revision, source, series, kind, captured_at, payload, removed)
        VALUES (?, ?, ?, ?, ?, ?, ?, false) ON CONFLICT (item_id) DO UPDATE SET revision=EXCLUDED.revision, source=EXCLUDED.source,
        series=EXCLUDED.series, kind=EXCLUDED.kind, captured_at=EXCLUDED.captured_at, payload=EXCLUDED.payload, removed=false
        WHERE trade_release_clock_items.revision < EXCLUDED.revision AND trade_release_clock_items.source=EXCLUDED.source`);
    const remove=db.prepare('UPDATE trade_release_clock_items SET revision=?, removed=true WHERE item_id=? AND revision < ?');
    const decode=(v)=>typeof v==='string'?JSON.parse(v):v;
    async function applyItem(item) {
        const known=item && SOURCES.includes(item.source_key), f=item && item.fields && item.fields.release_clock;
        if(!known)return f?'skipped_release_rights':null;
        if(!can(item.source_key,'store'))return 'skipped_release_rights';
        if(!f && !item.removed)return 'skipped_release_invalid';
        const id=item.id, rev=item.revision;
        if(typeof id!=='string'||!id||!Number.isSafeInteger(rev)||rev<1)return 'skipped_release_invalid';
        return store.tx(async()=>{
            const was=await old.get(id);
            if(was && (was.source!==item.source_key || Number(was.revision)>=rev))return 'release_unchanged';
            if(item.removed){if(was)await remove.run(rev,id,rev);return was?'release_removed':'release_unchanged';}
            let saved;
            try {
                const s=specOf(f.series);if(s.source!==item.source_key)throw Error('source mismatch');
                const seen=instant(item.provenance && item.provenance.retrieved_at);
                if(Date.parse(seen)>store.now())throw Error('future retrieval');
                if(was && Date.parse(seen)<Number(was.captured_at))return 'release_unchanged';
                const input={...f,source_url:item.canonical_url,retrieved_at:seen,first_seen_at:item.provenance.first_seen_at??null};
                const schedule=item.canonical_url===s.schedule;
                if(schedule && f.complete!==true)throw Error('partial schedule capture');
                if(was && (was.series!==f.series || was.kind!==(schedule?'schedule':'release')))throw Error('source item identity changed');
                const payload=schedule?parseSchedule(input):parseReleased(input);
                if(!schedule && was){const prior=decode(was.payload);if(prior.id!==payload.id)throw Error('release identity changed');if(prior.first_seen_at && prior.first_seen_at<payload.first_seen_at)payload.first_seen_at=prior.first_seen_at;}
                saved=[id,rev,s.source,f.series,schedule?'schedule':'release',Date.parse(seen),JSON.stringify(payload)];
            } catch(e){ return 'skipped_release_invalid'; }
            await save.run(...saved);
            return 'release_applied';
        });
    }
    async function list(query={},use='pass_on') {
        const range=bounds(query), now=iso(store.now()), page=cursorOf(query.cursor,range,now), anchor=page?page.anchor:now, allow=new Set(SOURCES.filter(s=>can(s,use)));
        const withheld=SOURCES.filter(s=>!allow.has(s)).map(s=>rights.why?.(s, rights.may(s,'store')?use:'store')||`${s}: not reviewed`);
        if(!allow.size)return {data:[],withheld,recorded_schedule_checked:null,next:null};
        // Load recorded public bootstrap only after the SDK grants both store and this use. Archive backfill does not
        // claim Trade saw a page at its release time (or that the release was actually posted at the embargo time).
        const recorded=require('./releases-recorded.json');
        const snapshots=await all.all([...allow]);
        const rows=new Map(), schedules=new Set(), suppressed=new Set();
        for(const x of snapshots){if(x.kind==='schedule'&&!schedules.has(x.series)){schedules.add(x.series);if(!x.removed)for(const r of decode(x.payload))rows.set(r.id,r);}}
        for(const p of recorded.schedules)if(allow.has(specOf(p.series).source)&&!schedules.has(p.series))for(const r of parseSchedule(p))rows.set(r.id,r);
        const results=new Map();
        for(const x of snapshots){if(x.kind!=='release')continue;const r=decode(x.payload);if(results.has(r.id)||suppressed.has(r.id))continue;if(x.removed){suppressed.add(r.id);continue;}results.set(r.id,r);}
        for(const p of recorded.releases){if(!allow.has(specOf(p.series).source))continue;const r=parseReleased(p,{archiveBackfill:true});if(!results.has(r.id)&&!suppressed.has(r.id))results.set(r.id,r);}
        for(const r of results.values())if(r.scheduled_at<=now && (!r.first_seen_at||r.first_seen_at<=now))rows.set(r.id,{...rows.get(r.id),...r});
        const compare=(a,b)=>compareRows(a,b,anchor);
        const ordered=[...rows.values()].filter(r=>(!range.from || r.scheduled_at>=range.from)&&(!range.to||r.scheduled_at<range.to)&&(!page||compare(r,page)>0)).sort(compare);
        const data=ordered.slice(0,range.limit).map(r=>({...r,credit:rights.credit?.(r.source)||null}));
        const last=data[data.length-1], next=ordered.length>range.limit&&last?Buffer.from(JSON.stringify({anchor,from:range.from,to:range.to,scheduled_at:last.scheduled_at,id:last.id})).toString('base64url'):null;
        return {data,withheld,recorded_schedule_checked:recorded.checked,next};
    }
    return {list,applyItem};
}
module.exports={SERIES,utcEastern,parseSchedule,parseReleased,bounds,cursorOf,createReleases};
