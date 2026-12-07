'use strict';
/**
 * Builds the places index from OpenStreetMap's own files (Geofabrik's extract per continent), one continent at a time so that the disk never holds
 * more than one of them: download → `osmium tags-filter` (server/places/tags.js) → `osmium export` → SQLite. At the end the new file takes the old one's
 * name in one step; a build that fails, or comes out much smaller than the last, changes nothing. scripts/places-build.js runs it, monthly
 * (deploy/systemd/openvibe-sources-places.timer). OpenStreetMap's data is free to keep, show and pass on with its credit (ODbL).
 *
 * The file: places (one row per object, in map order, so that neighbours lie beside each other), tagv (the [key, value] pairs with their counts) and
 * at (pair, cell, place), which is what a question reads. A cell is a tenth of a degree; an object wider than that is in every cell it touches.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { once } = require('events');
const { classes, slim, filters } = require('./tags');
const { cellOf, cellsOf, acrossM } = require('./geo');

const REGIONS = Object.freeze(['north-america', 'europe', 'australia-oceania', 'south-america', 'central-america', 'asia', 'africa', 'russia', 'antarctica']);
const AGENT = 'OpenVibe.Sources/1.0 (+https://sources.openvibe.network)';
const TYPES = { n: 0, w: 1, r: 2 };
const MAX_CELLS = 400;   // a national park is in a few dozen; what is wider still is looked up by its middle

const sqlite = () => require('node:sqlite').DatabaseSync;

/** One line of `osmium export` → { osm, lat, lon, box, tags }: osm is id*4 + type (0 node, 1 way, 2 relation), box is [s, w, n, e] or null for a point. */
function readFeature(line) {
    const f = JSON.parse(line.charCodeAt(0) === 0x1e ? line.slice(1) : line);
    let kind = f.id[0], id = Number(f.id.slice(1));
    if (kind === 'a') { kind = id % 2 ? 'r' : 'w'; id = Math.floor(id / 2); }   // osmium numbers an area 2·way or 2·relation+1
    if (!(kind in TYPES) || !Number.isSafeInteger(id * 4)) return null;
    if (f.geometry.type === 'Point') { const [lon, lat] = f.geometry.coordinates; return { osm: id * 4 + TYPES[kind], lat, lon, box: null, tags: f.properties }; }
    let s = 90, w = 180, n = -90, e = -180;
    const walk = (c) => {
        if (typeof c[0] === 'number') { if (c[0] < w) w = c[0]; if (c[0] > e) e = c[0]; if (c[1] < s) s = c[1]; if (c[1] > n) n = c[1]; return; }
        for (const x of c) walk(x);
    };
    walk(f.geometry.coordinates);
    return { osm: id * 4 + TYPES[kind], lat: (s + n) / 2, lon: (w + e) / 2, box: [s, w, n, e], tags: f.properties };
}

/** The file being built. add() takes features in any order; finish() sorts them and adds what the reader needs. */
function createWriter(file) {
    fs.rmSync(file, { force: true });
    const db = new (sqlite())(file);
    db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -262144; PRAGMA temp_store = FILE;
        CREATE TABLE raw (osm INTEGER PRIMARY KEY, cell INTEGER, lat REAL, lon REAL, box TEXT, tags TEXT);
        CREATE TABLE rawat (tag INTEGER, cell INTEGER, osm INTEGER);
        CREATE TABLE tagv (id INTEGER PRIMARY KEY, k TEXT NOT NULL, v TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    const place = db.prepare('INSERT OR IGNORE INTO raw VALUES (?, ?, ?, ?, ?, ?)');
    const at = db.prepare('INSERT INTO rawat VALUES (?, ?, ?)');
    const tags = new Map();
    let count = 0, open = false;
    const r6 = (x) => Math.round(x * 1e6) / 1e6;
    return {
        get count() { return count; },
        add(f) {
            if (!f) return false;
            const found = classes(f.tags, f.box ? acrossM(f.box) : 0);
            if (!found.length) return false;
            if (!open) { db.exec('BEGIN'); open = true; }
            const here = cellOf(f.lat, f.lon);
            // The same object comes twice where two extracts meet, and a closed way both as a line and as an area.
            if (!place.run(f.osm, here, r6(f.lat), r6(f.lon), f.box ? JSON.stringify(f.box.map(r6)) : null, JSON.stringify(slim(f.tags))).changes) return false;
            const cells = f.box ? cellsOf(f.box, MAX_CELLS) || [here] : [here];
            for (const [k, v] of found) {
                const key = `${k}=${v}`;
                let t = tags.get(key);
                if (!t) tags.set(key, t = { id: tags.size + 1, k, v, n: 0 });
                t.n++;
                for (const c of cells) at.run(t.id, c, f.osm);
            }
            if (++count % 200_000 === 0) { db.exec('COMMIT'); open = false; }
            return true;
        },
        finish(meta) {
            if (open) { db.exec('COMMIT'); open = false; }
            const tag = db.prepare('INSERT INTO tagv VALUES (?, ?, ?, ?)'), m = db.prepare('INSERT INTO meta VALUES (?, ?)');
            db.exec('BEGIN');
            for (const t of tags.values()) tag.run(t.id, t.k, t.v, t.n);
            for (const [k, v] of Object.entries({ ...meta, places: count })) m.run(k, String(v));
            db.exec('COMMIT');
            db.exec(`CREATE TABLE places (id INTEGER PRIMARY KEY, osm INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, box TEXT, tags TEXT NOT NULL);
                INSERT INTO places (osm, lat, lon, box, tags) SELECT osm, lat, lon, box, tags FROM raw ORDER BY cell, osm;
                DROP TABLE raw;
                CREATE UNIQUE INDEX places_osm ON places (osm);
                CREATE TABLE at (tag INTEGER NOT NULL, cell INTEGER NOT NULL, place INTEGER NOT NULL, PRIMARY KEY (tag, cell, place)) WITHOUT ROWID;
                INSERT INTO at SELECT r.tag, r.cell, p.id FROM rawat r JOIN places p ON p.osm = r.osm ORDER BY 1, 2, 3;
                DROP TABLE rawat;
                DROP INDEX places_osm;
                VACUUM;`);
            db.close();
            return count;
        },
        abandon() { try { db.close(); } catch { /* closed already */ } fs.rmSync(file, { force: true }); },
    };
}

/** Runs a program and waits for it; its last words are the error's. */
async function run(cmd, args) {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    p.stderr.on('data', (d) => { said = (said + d).slice(-2000); });
    const [code] = await Promise.race([once(p, 'close'), once(p, 'error').then(([e]) => { throw new Error(`${cmd}: ${e.message}`); })]);
    if (code) throw new Error(`${cmd} ended with ${code}: ${said.trim().split('\n').slice(-2).join(' ')}`);
}

/** One map file (.osm.pbf) into the writer. `work`: a folder for the filtered copy. → objects kept */
async function importFile(pbf, writer, { work, osmium = 'osmium', onFiltered = null }) {
    const small = path.join(work, 'filtered.osm.pbf'), config = path.join(work, 'export.json');
    await run(osmium, ['tags-filter', '--overwrite', '--no-progress', '-o', small, pbf, ...filters()]);
    if (onFiltered) onFiltered();
    fs.writeFileSync(config, JSON.stringify({ attributes: {}, linear_tags: true, area_tags: true, exclude_tags: [], include_tags: [] }));
    const before = writer.count;
    // The nodes' places on disk, not in memory: in memory, North America's export grew past 28 GB (2026-12-07). The file is about 16 bytes a node of
    // the filtered map, and goes with the work folder.
    const index = `sparse_file_array,${path.join(work, 'nodes.idx')}`;
    const p = spawn(osmium, ['export', '--no-progress', '-i', index, '-c', config, '-f', 'geojsonseq', '-x', 'print_record_separator=false', '--add-unique-id=type_id', '-o', '-', small], { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    p.stderr.on('data', (d) => { said = (said + d).slice(-2000); });
    const closed = once(p, 'close');
    for await (const line of readline.createInterface({ input: p.stdout, crlfDelay: Infinity })) if (line) writer.add(readFeature(line));
    const [code] = await closed;
    if (code) throw new Error(`osmium export ended with ${code}: ${said.trim().split('\n').slice(-2).join(' ')}`);
    fs.rmSync(small, { force: true });
    fs.rmSync(path.join(work, 'nodes.idx'), { force: true });
    return writer.count - before;
}

/** Geofabrik's file of a continent, checked against the sum they publish. curl continues a broken download where it stopped. */
async function download(region, to, base) {
    const url = `${base}/${region}-latest.osm.pbf`;
    const sum = await fetch(`${url}.md5`, { headers: { 'User-Agent': AGENT }, signal: AbortSignal.timeout(60_000) }).then((r) => (r.ok ? r.text() : ''));
    await run('curl', ['-sSfL', '--retry', '8', '--retry-all-errors', '--retry-delay', '30', '-C', '-', '-A', AGENT, '-o', to, url]);
    const want = (sum.match(/^[0-9a-f]{32}/) || [])[0];
    if (!want) return;
    const hash = require('crypto').createHash('md5');
    for await (const chunk of fs.createReadStream(to, { highWaterMark: 1 << 20 })) hash.update(chunk);
    if (hash.digest('hex') !== want) { fs.rmSync(to, { force: true }); throw new Error(`${region}: the download does not match its checksum`); }
}

function freeBytes(dir) { const s = fs.statfsSync(dir); return s.bavail * s.bsize; }

/**
 * @param {string} file      where the index lives; the build works in a folder beside it
 * @param {string[]} regions Geofabrik's names
 * @param {object} o         files: { region: path } reads a file that is there instead of downloading; keepFreeGB: stop before the disk has less
 */
async function build(file, { regions = REGIONS, files = {}, base = 'https://download.geofabrik.de', osmium = 'osmium', keepFreeGB = 40, shrink = 0.8, log = console, now = () => new Date() } = {}) {
    const work = `${file}.build`, fresh = path.join(work, 'places.sqlite');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    const writer = createWriter(fresh);
    const started = now();
    try {
        for (const region of regions) {
            const given = files[region], pbf = given || path.join(work, `${region}.osm.pbf`), t = Date.now();
            if (!given) {
                const head = await fetch(`${base}/${region}-latest.osm.pbf`, { method: 'HEAD', headers: { 'User-Agent': AGENT }, signal: AbortSignal.timeout(60_000) });
                const size = Number(head.headers.get('content-length')) || 0;
                if (freeBytes(work) - size * 1.4 < keepFreeGB * 1e9) throw new Error(`${region}: ${(size / 1e9).toFixed(1)} GB would leave the disk under ${keepFreeGB} GB`);
                await download(region, pbf, base);
            }
            const n = await importFile(pbf, writer, { work, osmium, onFiltered: () => { if (!given) fs.rmSync(pbf, { force: true }); } });
            log.log(`[places] ${region}: ${n} places in ${Math.round((Date.now() - t) / 60_000)} min (${writer.count} so far)`);
        }
        const count = writer.finish({ built_at: started.toISOString(), regions: regions.join(',') });
        const old = fs.existsSync(file) ? countOf(file) : 0;
        if (!count || count < old * shrink) throw new Error(`${count} places, and the last build had ${old}: kept the last one`);
        fs.renameSync(fresh, file);
        return { count, before: old, bytes: fs.statSync(file).size };
    } catch (err) {
        writer.abandon();
        throw err;
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

function countOf(file) {
    const db = new (sqlite())(file, { readOnly: true });
    try { return Number(db.prepare("SELECT v FROM meta WHERE k = 'places'").get()?.v) || 0; } catch { return 0; } finally { db.close(); }
}

module.exports = { build, importFile, createWriter, readFeature, REGIONS };
