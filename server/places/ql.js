'use strict';
/**
 * The part of Overpass QL our sites write, read into statements the places index can answer: unions of
 *   node|way|relation|nwr|nw|nr|wr  ["key"] ["key"="v"] ["key"!="v"] ["key"~"regex"] ["key"~"regex",i] ["key"!~"regex"] [!"key"]  (around:metres,lat,lon);
 * and `out [center|body|tags|skel|…] [N];`. `>;` leaves an empty set: the index has no nodes of a way, and the sites that ask for them use only the
 * centre. Anything else is a QlError, so that the caller asks a full Overpass server.
 */
class QlError extends Error { constructor(message) { super(message); this.code = 'sources.places.query'; } }

const TYPES = { node: [0], way: [1], relation: [2], rel: [2], nwr: [0, 1, 2], nw: [0, 1], nr: [0, 2], wr: [1, 2] };
const OUT = new Set(['center', 'body', 'tags', 'skel', 'meta', 'ids', 'qt', 'asc', 'bb', 'geom']);
const MAX = { length: 20_000, statements: 400, filters: 12, regex: 300, radiusM: 50_000 };

function parse(text) {
    const src = String(text || '');
    if (src.length > MAX.length) throw new QlError('the query is too long');
    let i = 0;
    const space = () => { const m = /^(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*)+/.exec(src.slice(i)); if (m) i += m[0].length; };
    const eat = (s) => { space(); if (!src.startsWith(s, i)) return false; i += s.length; return true; };
    const need = (s) => { if (!eat(s)) throw new QlError(`expected ${s} at ${JSON.stringify(src.slice(i, i + 30))}`); };
    const match = (re) => { space(); const m = re.exec(src.slice(i)); if (!m) return null; i += m[0].length; return m; };
    const str = () => {
        const q = match(/^"((?:[^"\\]|\\[\s\S])*)"|^'((?:[^'\\]|\\[\s\S])*)'/);
        if (q) return (q[1] ?? q[2]).replace(/\\(["'\\])/g, '$1');
        const bare = match(/^[A-Za-z0-9_:.-]+/);
        if (!bare) throw new QlError(`expected a word at ${JSON.stringify(src.slice(i, i + 30))}`);
        return bare[0];
    };
    const regex = (source, flags) => {
        if (source.length > MAX.regex || /\([^)]*[+*][^)]*\)[+*{]/.test(source)) throw new QlError('that regular expression is too much');
        try { return new RegExp(source, flags); } catch { throw new QlError(`not a regular expression: ${source}`); }
    };
    const filter = () => {
        need('[');
        if (eat('!')) { const key = str(); need(']'); return { key, op: 'absent' }; }
        const key = str();
        const op = match(/^(!=|!~|=|~)/);
        if (!op) { need(']'); return { key, op: 'has' }; }
        const value = str();
        const i1 = eat(','); if (i1) need('i');
        need(']');
        return op[1] === '=' || op[1] === '!=' ? { key, op: op[1], value } : { key, op: op[1], re: regex(value, i1 ? 'i' : '') };
    };
    let count = 0;
    const query = (type) => {
        const filters = [];
        let around = null;
        for (;;) {
            space();
            if (src[i] === '[') { filters.push(filter()); continue; }
            const m = match(/^\(\s*around\s*:\s*([\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/);
            if (!m) break;
            around = { m: Number(m[1]), lat: Number(m[2]), lon: Number(m[3]) };
        }
        need(';');
        if (!around || !filters.length) throw new QlError('every statement needs a tag and (around:metres,lat,lon)');
        if (!(around.m >= 0 && around.m <= MAX.radiusM) || !(Math.abs(around.lat) <= 90) || !(Math.abs(around.lon) <= 180)) throw new QlError(`around: at most ${MAX.radiusM} metres, on this planet`);
        if (++count > MAX.statements || filters.length > MAX.filters) throw new QlError('too many statements or filters');
        return { types: TYPES[type], filters, around };
    };
    const statements = (end) => {
        const out = [];
        for (;;) {
            space();
            if (end ? src[i] === ')' : i >= src.length) return out;
            if (eat('(')) { const inner = statements(true); need(')'); need(';'); out.push({ union: inner }); continue; }
            if (match(/^>>?\s*;/)) { out.push({ union: [] }); continue; }
            const word = match(/^[a-z]+/);
            if (word && word[0] === 'out') {
                const o = { out: new Set(), limit: Infinity };
                for (let w; (w = match(/^([a-z]+|\d+)/));) { if (/^\d/.test(w[0])) o.limit = Number(w[0]); else if (OUT.has(w[0])) o.out.add(w[0]); else throw new QlError(`out ${w[0]} is not supported`); }
                need(';');
                if (o.out.has('geom')) throw new QlError('out geom is not supported');
                out.push(o);
                continue;
            }
            if (word && Object.hasOwn(TYPES, word[0])) { out.push({ union: [query(word[0])] }); continue; }
            throw new QlError(`not supported: ${JSON.stringify(src.slice(Math.max(0, i - (word ? word[0].length : 0)), i + 30))}`);
        }
    };
    while (match(/^\[\s*(out\s*:\s*json|timeout\s*:\s*\d+|maxsize\s*:\s*\d+)\s*\]/)) { /* json is all there is, and an answer takes milliseconds */ }
    eat(';');
    // A set, then what to print of it: [{ queries, out, limit }]. A union inside a union is one union.
    const flat = (s) => (s.union ? s.union.flatMap(flat) : [s]);
    const prints = [];
    let set = [];
    for (const s of statements(false)) {
        if (s.out) prints.push({ queries: set, tags: !s.out.has('skel') && !s.out.has('ids'), limit: s.limit });
        else { set = flat(s); if (set.some((q) => q.out)) throw new QlError('out inside a union'); }
    }
    if (!prints.some((p) => p.queries.length)) throw new QlError('the query prints nothing');
    return prints;
}

/** Does an object with these tags pass one filter? */
function passes(tags, f) {
    const v = tags[f.key];
    if (f.op === 'has') return v !== undefined;
    if (f.op === 'absent') return v === undefined;
    if (f.op === '=') return v === f.value;
    if (f.op === '!=') return v !== f.value;
    return f.op === '~' ? v !== undefined && f.re.test(v) : v === undefined || !f.re.test(v);
}

module.exports = { parse, passes, QlError, MAX };
