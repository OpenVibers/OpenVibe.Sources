'use strict';
/** The map's arithmetic for the places index: cells of a tenth of a degree, and distances in metres. */
const R = 6_371_008.8, RAD = Math.PI / 180, COLS = 3600, ROWS = 1800;
const row = (lat) => Math.min(ROWS - 1, Math.max(0, Math.floor((lat + 90) * 10)));
const col = (lon) => Math.min(COLS - 1, Math.max(0, Math.floor((lon + 180) * 10)));
const cellOf = (lat, lon) => row(lat) * COLS + col(lon);

/** Every cell a box [s, w, n, e] touches, or null when there are more than `max`. */
function cellsOf([s, w, n, e], max) {
    const r1 = row(s), r2 = row(n), c1 = col(w), c2 = col(e);
    if ((r2 - r1 + 1) * (c2 - c1 + 1) > max) return null;
    const out = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) out.push(r * COLS + c);
    return out;
}

/** The cells within `radiusM` of a point as ranges [from, to], one or two a row (two where the circle crosses the date line). */
function rangesAround(lat, lon, radiusM) {
    const dLat = radiusM / R / RAD;
    const cos = Math.cos(Math.min(89.9, Math.abs(lat) + dLat) * RAD);
    const dLon = Math.min(180, dLat / cos);
    const out = [];
    for (let r = row(lat - dLat); r <= row(lat + dLat); r++) {
        const w = lon - dLon, e = lon + dLon, at = r * COLS;
        if (dLon >= 180) out.push([at, at + COLS - 1]);
        else if (w < -180) out.push([at, at + col(e)], [at + col(w + 360), at + COLS - 1]);
        else if (e > 180) out.push([at + col(w), at + COLS - 1], [at, at + col(e - 360)]);
        else out.push([at + col(w), at + col(e)]);
    }
    return out;
}

function distanceM(aLat, aLon, bLat, bLon) {
    const dLat = (bLat - aLat) * RAD, dLon = (bLon - aLon) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * RAD) * Math.cos(bLat * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** From a point to the nearest edge of a box; 0 inside it. */
const distanceToBoxM = (lat, lon, [s, w, n, e]) => distanceM(lat, lon, Math.min(n, Math.max(s, lat)), Math.min(e, Math.max(w, lon)));
const acrossM = ([s, w, n, e]) => distanceM(s, w, n, e);

module.exports = { cellOf, cellsOf, rangesAround, distanceM, distanceToBoxM, acrossM };
