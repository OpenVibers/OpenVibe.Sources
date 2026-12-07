'use strict';
/**
 * Our own place search (server/places/): the index is built from what `osmium` prints, answers the questions our sites write, nearest first, and says so
 * when it cannot answer in full. The map here is eleven made-up objects; a stand-in plays osmium, and nothing is downloaded.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, request, suite } = require('./helpers');
const { build } = require('../server/places/build');
const { createPlaces } = require('../server/places/store');
const { parse } = require('../server/places/ql');
const { filters } = require('../server/places/tags');
const { rangesAround, cellOf } = require('../server/places/geo');

const t = suite('places');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-places-'));
const file = path.join(dir, 'places.sqlite');
const quiet = { log() {}, warn() {}, error(x) { quiet.errors.push(String(x)); }, errors: [] };

const point = (id, lat, lon, properties) => ({ type: 'Feature', id: `n${id}`, geometry: { type: 'Point', coordinates: [lon, lat] }, properties });
const square = (id, lat, lon, half, properties) => ({ type: 'Feature', id, geometry: { type: 'Polygon', coordinates: [[[lon - half, lat - half], [lon + half, lat - half], [lon + half, lat + half], [lon - half, lat + half], [lon - half, lat - half]]] }, properties });
const LAT = 39.8, LON = -89.65;
const MAP = [
    point(1, LAT + 0.02, LON, { amenity: 'social_facility', social_facility: 'food_bank', name: 'Far Pantry', 'tiger:county': 'Sangamon', 'addr:city': 'Springfield' }),
    point(2, LAT + 0.001, LON, { amenity: 'food_sharing', name: 'Corner Fridge' }),
    square('a20', LAT + 0.005, LON, 0.0005, { amenity: 'food_bank', name: 'Pantry in a Hall' }),        // way 10
    square('a21', LAT, LON + 0.3, 0.28, { leisure: 'nature_reserve', name: 'The Big Reserve', wikidata: 'Q1' }),   // relation 10, its middle 25 km away, its edge 1.7 km
    point(3, LAT, LON + 0.001, { shop: 'supermarket', name: 'Everyday Foods', wheelchair: 'yes' }),
    point(4, LAT, LON + 0.002, { shop: 'hardware', name: 'Bolts' }),                                     // nobody asks for it: not kept
    square('a40', LAT, LON, 0.0002, { leisure: 'garden' }),                                             // somebody's garden: no name, not kept
    { type: 'Feature', id: 'w30', geometry: { type: 'LineString', coordinates: [[LON, LAT - 0.01], [LON + 0.001, LAT - 0.01]] }, properties: { bridge: 'yes', highway: 'footway' } },
    point(5, LAT, LON - 0.001, { amenity: 'parking', fee: 'yes' }),                                      // not free: not kept
    point(6, -17.8, 179.99, { tourism: 'viewpoint', name: 'West of the Line' }),
    point(7, -17.8, -179.99, { tourism: 'viewpoint', name: 'East of the Line' }),
    point(2, LAT + 0.001, LON, { amenity: 'food_sharing', name: 'Corner Fridge' }),                       // the next continent's file has it too
];

/** osmium's stand-in: `tags-filter` copies the map, `export` prints it. It notes how it was called. */
function fakeOsmium(name = 'osmium') {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls'))}, JSON.stringify(a) + '\\n');
if (a[0] === 'export' && !/^sparse_file_array,.+nodes\\.idx$/.test(a[a.indexOf('-i') + 1] || '')) { console.error('the node index must be on disk'); process.exit(3); }
if (a[0] === 'tags-filter') fs.copyFileSync(a[a.indexOf('-o') + 2], a[a.indexOf('-o') + 1]);
else if (fs.readFileSync(a[a.length - 1], 'utf8') === 'broken') { console.error('PBF error: truncated'); process.exit(1); }
else process.stdout.write(fs.readFileSync(a[a.length - 1]));
`, { mode: 0o755 });
    return bin;
}
const osmium = fakeOsmium();
const mapFile = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const lines = (features) => features.map((f) => JSON.stringify(f)).join('\n') + '\n';
const make = (text, o = {}) => build(file, { regions: ['here'], files: { here: mapFile('map.osm.pbf', text) }, osmium, log: quiet, ...o });
const around = (m, lat = LAT, lon = LON) => `(around:${m},${lat},${lon})`;
const names = (r) => r.elements.map((e) => e.tags.name);

let places;
t('a build keeps what our sites ask for, once each', async () => {
    const r = await make(lines(MAP));
    assert.deepStrictEqual([r.count, r.before], [8, 0]);
    const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
    assert.deepStrictEqual(calls.map((c) => c[0]), ['tags-filter', 'export']);
    assert.ok(filters().every((f) => calls[0].includes(f)) && calls[0].some((f) => /^nwr\/amenity=.*food_bank/.test(f)) && calls[0].includes('nwr/ford'));
    assert.ok(!fs.existsSync(`${file}.build`), 'and leaves nothing behind');
    places = createPlaces({ file, log: quiet, checkMs: 0 });
    assert.strictEqual(places.status().places, 8);
});

t('food banks near you: the question OpenVibe.Food writes, nearest first', () => {
    const r = places.ask(`[out:json][timeout:25];(
nwr["amenity"="social_facility"]["social_facility"="food_bank"]${around(8000)};
nwr["amenity"="food_bank"]${around(8000)};
nwr["amenity"="food_sharing"]${around(8000)};
);out center tags;`);
    assert.deepStrictEqual(names(r), ['Corner Fridge', 'Pantry in a Hall', 'Far Pantry']);
    assert.deepStrictEqual(r.elements[0], { type: 'node', id: 2, lat: 39.801, lon: LON, tags: { amenity: 'food_sharing', name: 'Corner Fridge' } });
    assert.deepStrictEqual([r.elements[1].type, r.elements[1].id, r.elements[1].center], ['way', 10, { lat: 39.805, lon: LON }]);
    assert.deepStrictEqual(r.elements[2].tags, { amenity: 'social_facility', social_facility: 'food_bank', name: 'Far Pantry', 'addr:city': 'Springfield' }, 'without the importer\'s notes');
    assert.deepStrictEqual(names(places.ask(`[out:json];nwr["amenity"~"^(food_bank|food_sharing)$"]${around(300)};out center;`)), ['Corner Fridge'], 'and no farther than asked');
});

t('a park counts from its edge, and a limit keeps the nearest', () => {
    const q = (m, tail = '') => `[out:json];(nwr["leisure"~"^(park|garden|nature_reserve)$"]["name"]["wikidata"]${around(m)};);out center tags${tail};`;
    assert.deepStrictEqual(places.ask(q(3000)).elements.map((e) => [e.type, e.id]), [['relation', 10]]);
    assert.deepStrictEqual(places.ask(q(1000)).elements, []);
    assert.deepStrictEqual(names(places.ask(`[out:json];(nwr["amenity"="food_bank"]${around(9000)};nwr["amenity"="food_sharing"]${around(9000)};);out center tags 1;`)), ['Corner Fridge']);
});

t('filters of every kind, types, and the form the maps app writes', () => {
    const one = (q) => names(places.ask(`[out:json];${q}out center body;>;out skel qt;`));
    assert.deepStrictEqual(one(`node["shop"="supermarket"]["wheelchair"="yes"]${around(500)};`), ['Everyday Foods']);
    assert.deepStrictEqual(one(`node["shop"="supermarket"]["wheelchair"!="yes"]${around(500)};`), []);
    assert.deepStrictEqual(one(`node["shop"="supermarket"][!"brand"]["name"~"^everyday",i]${around(500)};`), ['Everyday Foods']);
    assert.deepStrictEqual(one(`node["shop"="supermarket"]["name"!~"Foods"]${around(500)};`), []);
    assert.deepStrictEqual(one(`way["shop"="supermarket"]${around(500)};`), [], 'it is a node');
    assert.deepStrictEqual(places.ask(`[out:json];way["bridge"="yes"]["highway"]${around(2000)};out center;`).elements.map((e) => e.id), [30]);
});

t('both sides of the date line', () => {
    assert.deepStrictEqual(names(places.ask(`[out:json];node["tourism"="viewpoint"](around:5000,-17.8,179.999);out;`)), ['West of the Line', 'East of the Line']);
    for (const [lat, lon] of [[0, 0], [89.99, 10], [-89.99, -10], [51.5, -0.1]]) {
        assert.ok(rangesAround(lat, lon, 25_000).some(([a, b]) => cellOf(lat, lon) >= a && cellOf(lat, lon) <= b), `the circle has its own middle at ${lat},${lon}`);
    }
});

t('what it cannot answer in full it does not answer: the site asks its next server', () => {
    const code = (q) => { try { places.ask(q); return 'answered'; } catch (e) { return e.code; } };
    assert.strictEqual(code(`[out:json];way["landuse"]${around(50)};out tags;`), 'sources.places.unknown', 'it keeps some kinds of land, not all');
    assert.strictEqual(code(`[out:json];node["shop"~"^(supermarket|hardware)$"]${around(50)};out;`), 'sources.places.unknown', 'half of the words');
    assert.strictEqual(code(`[out:json];node["amenity"="food_bank"](around:2000,48.85,2.35);out;`), 'sources.places.elsewhere', 'a continent it does not have');
    assert.strictEqual(code('[out:json];node["amenity"="food_bank"](39,-90,40,-89);out;'), 'sources.places.query');
    assert.strictEqual(code(`[out:json];node["amenity"="food_bank"]${around(900_000)};out;`), 'sources.places.query');
    assert.strictEqual(code('drop everything'), 'sources.places.query');
    assert.strictEqual(code(''), 'sources.places.query');
    const r = places.ask(`[out:json];(node["name"~"Planned Parenthood",i]${around(900)};node["shop"="supermarket"]${around(900)};);out;`);
    assert.deepStrictEqual([names(r), r.skipped], [['Everyday Foods'], ['name~Planned Parenthood']]);
    assert.throws(() => parse(`[out:json];node["name"~"(a+)+$"]${around(9)};out;`), /too much/);
});

t('a new build is read without a restart; a broken or much smaller one changes nothing', async () => {
    const before = fs.statSync(file).ino;
    await assert.rejects(make('broken'), /osmium export ended with 1: PBF error: truncated/);
    await assert.rejects(make(lines(MAP.slice(0, 3))), /3 places, and the last build had 8/);
    await assert.rejects(make(''), /0 places/);
    assert.strictEqual(fs.statSync(file).ino, before);
    assert.ok(!fs.existsSync(`${file}.build`));
    await make(lines([...MAP, point(50, LAT, LON, { amenity: 'toilets' })]));
    assert.strictEqual(places.status().places, 9);
    assert.strictEqual(places.ask(`[out:json];node["amenity"="toilets"]${around(10)};out;`).elements.length, 1);
    places.close();
});

let svc;
t('over HTTP: for the services on this host only, in Overpass\'s own form', async () => {
    svc = await boot({ env: { SOURCES_PLACES_FILE: file } });
    const ask = (data, headers = {}) => fetch(`${svc.base}/internal/places/interpreter`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: `data=${encodeURIComponent(data)}` });
    const q = `[out:json];(node["name"~"Planned"]${around(900)};node["shop"="supermarket"]${around(900)};);out center;`;
    const r = await ask(q);
    assert.strictEqual(r.status, 200);
    const body = await r.json();
    assert.deepStrictEqual([body.elements.length, body.remark], [1, 'not kept here: name~Planned']);
    assert.match(body.osm3s.copyright, /openstreetmap\.org.*ODbL/);
    assert.strictEqual((await ask(q, { 'X-Forwarded-For': '203.0.113.9' })).status, 404, 'nginx sent it: not for the public');
    assert.strictEqual((await ask('nonsense')).status, 400);
    assert.strictEqual((await ask(`[out:json];way["landuse"]${around(50)};out tags;`)).status, 422);
    const status = await request(svc.base, 'GET', '/internal/places/status');
    assert.deepStrictEqual([status.body.ready, status.body.places, status.body.regions], [true, 9, ['here']]);
    const metrics = await fetch(`${svc.base}/metrics`).then((x) => x.text());
    assert.match(metrics, /^sources_places 9$/m);
    assert.match(metrics, /^sources_places_age_seconds \d+$/m);
    await svc.stop();
});

t('no index yet: 503, and no age that would ring the bell', async () => {
    svc = await boot({ env: { SOURCES_PLACES_FILE: path.join(dir, 'nothing.sqlite') } });
    const r = await fetch(`${svc.base}/internal/places/interpreter`, { method: 'POST', body: new URLSearchParams({ data: `[out:json];node["shop"="supermarket"]${around(9)};out;` }) });
    assert.strictEqual(r.status, 503);
    assert.ok(!/^sources_places_age_seconds \d/m.test(await fetch(`${svc.base}/metrics`).then((x) => x.text())));
    await svc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
});

t.run();
