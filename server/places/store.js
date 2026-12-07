'use strict';
/**
 * Reads the places index (server/places/build.js) and answers our sites' Overpass questions from it, nearest first. Why our own: overpass-api.de does
 * not allow websites ("pretty much never"), and on 2026-12-07 it and both free servers that do were down at once, and with them "food banks near
 * you", Fun's guide and the maps. A question takes a few milliseconds here and tells nobody where a person is.
 *
 * ask(ql) → { elements, at, skipped } | throws PlacesError (503 no index yet, 404 a part of the world it does not have) or QlError (a question for a full
 * Overpass server). `skipped` lists the statements about things the index does not keep.
 */
const fs = require('fs');
const { parse, passes } = require('./ql');
const { KEEP } = require('./tags');
const { REGIONS } = require('./build');
const { rangesAround, distanceM, distanceToBoxM } = require('./geo');

class PlacesError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

const TYPE = ['node', 'way', 'relation'];
const MAX_ELEMENTS = 5000;
const sourceOf = (q) => q.filters.map((f) => `${f.op === 'absent' ? '!' : ''}${f.key}${f.value !== undefined ? f.op + f.value : f.re ? f.op + f.re.source : ''}`).join(' ');

/** Does the index have everything this filter asks for? Half an answer would pass for a whole one. */
function keeps(f) {
    const values = Object.hasOwn(KEEP, f.key) ? KEEP[f.key] : null;
    if (!values) return false;
    if (values['*']) return ['=', '~', 'has'].includes(f.op);
    if (f.op === '=') return Object.hasOwn(values, f.value);
    const words = f.op === '~' && /^\^?\(?([\w|]+)\)?\$?$/.exec(f.re.source);
    return !!words && words[1].split('|').every((v) => Object.hasOwn(values, v));
}

function createPlaces({ file, log = console, now = () => Date.now(), checkMs = 60_000 }) {
    let open = null, checked = -Infinity;

    /** The index as it is now. A new build takes the file's name; the next question after a minute reads it. */
    function current() {
        if (now() - checked < checkMs) return open;
        checked = now();
        let stat = null;
        try { stat = file ? fs.statSync(file) : null; } catch { /* not built yet */ }
        if (!stat) { close(); return null; }
        if (open && open.ino === stat.ino && open.mtime === stat.mtimeMs) return open;
        try {
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(file, { readOnly: true });
            db.exec('PRAGMA mmap_size = 4294967296; PRAGMA cache_size = -65536; PRAGMA query_only = ON;');
            const meta = Object.fromEntries(db.prepare('SELECT k, v FROM meta').all().map((r) => [r.k, r.v]));
            const byKey = new Map();
            for (const t of db.prepare('SELECT id, k, v, n FROM tagv').all()) { if (!byKey.has(t.k)) byKey.set(t.k, []); byKey.get(t.k).push(t); }
            const regions = String(meta.regions || '').split(',');
            const next = {
                db, ino: stat.ino, mtime: stat.mtimeMs, meta, byKey, whole: REGIONS.every((r) => r === 'antarctica' || regions.includes(r)),
                common: [...byKey.values()].flat().sort((a, b) => b.n - a.n).slice(0, 12),
                at: db.prepare('SELECT place FROM at WHERE tag = ? AND cell BETWEEN ? AND ?'),
                any: db.prepare('SELECT 1 AS x FROM at WHERE tag = ? AND cell BETWEEN ? AND ? LIMIT 1'),
                place: db.prepare('SELECT osm, lat, lon, box, tags FROM places WHERE id = ?'),
            };
            close();
            open = next;
            log.log && log.log(`[places] ${meta.places} places from ${meta.built_at}`);
        } catch (err) {
            log.error(`[places] cannot read ${file}: ${err.message}`);   // the one before stays open
        }
        return open;
    }
    function close() { if (open) { try { open.db.close(); } catch { /* closed */ } open = null; } }

    /** The pairs to look a statement up by: of its filters on keys the index has, the one that leaves the fewest objects. null: none. */
    function lookup(ix, q) {
        let best = null;
        for (const f of q.filters) {
            if (!keeps(f)) continue;
            const tags = (ix.byKey.get(f.key) || []).filter((t) => passes({ [f.key]: t.v }, f));
            const n = tags.reduce((sum, t) => sum + t.n, 0);
            if (!best || n < best.n) best = { tags, n };
        }
        return best && best.tags;
    }

    function ask(ql) {
        const prints = parse(ql);
        const ix = current();
        if (!ix) throw new PlacesError(503, 'sources.places.none', 'the places index is not built yet');
        const read = new Map(), skipped = [], elements = [], printed = new Set();
        const load = (id) => {
            let p = read.get(id);
            if (!p) { const r = ix.place.get(id); read.set(id, p = { type: r.osm % 4, id: Math.floor(r.osm / 4), lat: r.lat, lon: r.lon, box: r.box ? JSON.parse(r.box) : null, tags: JSON.parse(r.tags) }); }
            return p;
        };
        let asked = 0;
        for (const print of prints) {
            const found = new Map();
            for (const q of print.queries) {
                const tags = lookup(ix, q);
                if (!tags) { skipped.push(sourceOf(q)); continue; }
                asked++;
                const { lat, lon, m } = q.around;
                for (const [from, to] of rangesAround(lat, lon, m)) {
                    for (const t of tags) {
                        for (const { place } of ix.at.iterate(t.id, from, to)) {
                            if (found.has(place)) continue;
                            const p = load(place);
                            if (!q.types.includes(p.type) || !q.filters.every((f) => passes(p.tags, f))) continue;
                            // As Overpass counts it: near any part of it. The order is by its middle, which is what a page shows.
                            if ((p.box ? distanceToBoxM(lat, lon, p.box) : distanceM(lat, lon, p.lat, p.lon)) > m) continue;
                            found.set(place, distanceM(lat, lon, p.lat, p.lon));
                        }
                    }
                }
            }
            const near = [...found].sort((a, b) => a[1] - b[1]).slice(0, Math.min(print.limit, MAX_ELEMENTS));
            for (const [place] of near) {
                if (printed.has(place)) continue;
                printed.add(place);
                const p = load(place), where = { lat: p.lat, lon: p.lon };
                elements.push({ type: TYPE[p.type], id: p.id, ...(p.type === 0 ? where : { center: where }), ...(print.tags ? { tags: p.tags } : {}) });
            }
        }
        if (!asked) throw new PlacesError(422, 'sources.places.unknown', `the places index does not keep ${skipped.slice(0, 3).join('; ')}`);
        // Nothing found, and nothing of anything within a degree: a continent this build does not have, not an empty one.
        if (!elements.length && !ix.whole) {
            const { lat, lon } = prints.find((p) => p.queries.length).queries[0].around;
            const near = rangesAround(lat, lon, 110_000);
            if (!ix.common.some((t) => near.some(([from, to]) => ix.any.get(t.id, from, to)))) throw new PlacesError(404, 'sources.places.elsewhere', 'the places index does not have this part of the world yet');
        }
        return { elements, at: ix.meta.built_at, skipped };
    }

    function status() {
        const ix = current();
        if (!ix) return { ready: false, places: 0, built_at: null, age_seconds: null, regions: [] };
        return { ready: true, places: Number(ix.meta.places), built_at: ix.meta.built_at, age_seconds: Math.max(0, Math.round((now() - Date.parse(ix.meta.built_at)) / 1000)), regions: ix.meta.regions.split(',') };
    }

    return { ask, status, close };
}

module.exports = { createPlaces, PlacesError, MAX_ELEMENTS };
