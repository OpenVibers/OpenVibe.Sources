#!/usr/bin/env node
'use strict';
/**
 * Builds our own places index from OpenStreetMap (server/places/build.js):
 *
 *   node scripts/places-build.js                                  every continent (about 90 GB read one after the other, some hours, 11 GB at the end)
 *   node scripts/places-build.js --regions north-america,europe   these only
 *   node scripts/places-build.js --file x.osm.pbf                 a map file that is here already
 *
 * Needs osmium (apt install osmium-tool) and curl. Where: SOURCES_PLACES_FILE. Monthly: deploy/systemd/openvibe-sources-places.timer.
 */
const { build, REGIONS } = require('../server/places/build');
const { load } = require('../server/config');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const file = load().places.file;
if (!file) { console.error('SOURCES_PLACES_FILE is not set'); process.exit(2); }
const given = arg('--file');
const regions = given ? ['file'] : (arg('--regions') || REGIONS.join(',')).split(',').filter(Boolean);
const wrong = given ? [] : regions.filter((r) => !REGIONS.includes(r));
if (wrong.length) { console.error(`no such region: ${wrong.join(', ')} (${REGIONS.join(', ')})`); process.exit(2); }

build(file, { regions, files: given ? { file: given } : {}, keepFreeGB: Number(process.env.SOURCES_PLACES_KEEP_FREE_GB) || 40 }).then(
    (r) => console.log(`[places] ${r.count} places (${r.before} before), ${(r.bytes / 1e9).toFixed(1)} GB: ${file}`),
    (err) => { console.error(`[places] ${err.stack || err}`); process.exit(1); },
);
