'use strict';
/**
 * Our own place search for the OpenVibe services on this host (server/places/store.js), in Overpass's form so that a site only changes an address:
 *
 *   POST /internal/places/interpreter   data=<Overpass QL>  → { elements, osm3s, remark? }, nearest first
 *   GET  /internal/places/status        → { ready, places, built_at, age_seconds, regions }
 *
 * Direct loopback callers only, without a token: the data is public, and nothing is written. A question it cannot answer in full is a 4xx, so that the
 * site's next server is asked. The question (where somebody is looking) is not logged.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { isLoopbackDirect } = require('openvibe-shared/metrics');

const COPYRIGHT = 'The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.';

function placesRouter({ places }) {
    const r = express.Router();
    r.use('/internal/places', (req, res, next) => (isLoopbackDirect(req) ? next() : http.sendProblem(res, 404, 'sources.not_found', { detail: `no route ${req.method} ${req.path}`, ctx: req.ov })));
    r.get('/internal/places/status', (_req, res) => res.json(places.status()));
    r.post('/internal/places/interpreter', express.urlencoded({ extended: false, limit: '64kb' }), (req, res, next) => {
        try {
            const { elements, at, skipped } = places.ask(req.body && req.body.data);
            return res.json({
                version: 0.6, generator: 'OpenVibe.Sources places', osm3s: { timestamp_osm_base: at, copyright: COPYRIGHT },
                ...(skipped.length ? { remark: `not kept here: ${skipped.join('; ')}` } : {}), elements,
            });
        } catch (err) {
            if (!String(err.code || '').startsWith('sources.places.')) return next(err);
            return http.sendProblem(res, err.status || 400, err.code, { detail: err.message, ctx: req.ov });
        }
    });
    return r;
}

module.exports = { placesRouter };
