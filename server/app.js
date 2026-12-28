'use strict';
/** Express app: request context, the v1 API, health/readiness, metrics. */
const path = require('path');
const express = require('express');
const { homePage } = require('./views/home');
const { http, capabilities } = require('openvibe-contracts');
const { instrument } = require('openvibe-shared/metrics');
const { createRelease } = require('openvibe-shared/release');
const { createSourcesReadiness, registerSourcesGauges } = require('./observability');
const { sourcesRouter } = require('./api/sources');
const { itemsRouter } = require('./api/items');
const { createCodeRouter } = require('./api/code');
const { placesRouter } = require('./api/places');
const { merchantRouter } = require('./api/merchant');
const { merchantPages } = require('./merchant-pages');
const { createActorLimits } = require('./api/actor-limits');
const pkg = require('../package.json');

const TEXT_INDEX = [
    'OpenVibe.Sources: the source registry and ingestion workers for the network\'s publication products.',
    'Every item carries its source, canonical URL, retrieval time, content hash and terms; a failed fetch is',
    'recorded as a failure and never replaced with invented content.',
    '',
    'This is an internal service. Its JSON API is for OpenVibe services on the production host (service tokens),',
    'and its merchant opt-in pages are for signed-in merchants: sources.openvibe.network answers /, /merchant,',
    '/merchant/*, /shared/*, /api/health, /api/ready and /release.json.',
    '',
    'GET  /api/v1/sources, /api/v1/sources/:key, /api/v1/sources/:key/runs, /api/v1/runs, /api/v1/health   (sources.source.read)',
    'GET  /api/v1/items?source=&category=&after=, /api/v1/items/:id                                          (sources.item.read)',
    'GET  /api/v1/code/repos?list=&lang=&topic=&limit=, /api/v1/code/search?q=&lang=&sort=&page=             (sources.item.read)',
    'POST/PATCH/DELETE /api/v1/sources[/:key], POST /api/v1/sources/:key/fetch, /items, DELETE /api/v1/items/:id (sources.source.manage)',
    'GET/POST /api/v1/merchant/sources[/:id[/verify|/withdraw]]                                              (sources.source.read/manage, or a merchant session)',
    'GET  /api/health, /api/ready, /release.json',
    '',
    'Source: https://github.com/OpenVibers/OpenVibe.Sources',
    '',
].join('\n');


function createApp({ config, db, registry, items, ingest, scheduler, auth, outbox, now, log = console, terms = null, places = null, limitsNow = null, merchant = null, merchantAuth = null, accountData = null, accountSend = null, settings = null, lag = null }) {
    const app = express();
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('sources');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        // The document is public; the API it describes is not reachable from the public host (the
        // proxy redirects /api/v1 to loopback and denies it). Say so in the document itself: the
        // server to call is the loopback one, named in the description for whoever operates locally.
        const info = { ...(doc.info || {}), description: [doc.info && doc.info.description, 'The API itself is loopback-only: it answers at http://127.0.0.1:4720 on the service host, not from the public web. This document is public; the operations are not reachable from sources.openvibe.network.'].filter(Boolean).join('\n\n') };
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, info, servers: [{ url: 'http://127.0.0.1:4720', description: 'loopback only — not reachable from the public host' }], paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    const release = createRelease({ service: 'sources', root: path.join(__dirname, '..') });
    // HTTP golden signals by route template, process metrics, release_info and the Sources gauges;
    // GET /metrics answers direct loopback callers only (Track O).
    const metrics = instrument(app, { service: 'sources', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    registerSourcesGauges(metrics.registry, { db, sources: registry, ingest, outbox, now, terms, places });
    app.use(http.middleware());
    // The account export/deletion consumer (ADR-033), signed and loopback only. No body parser before it: the v2
    // signature covers the raw body.
    if (accountData) app.post('/internal/events', accountData.consumer({ secrets: [config.events.secret].filter((s) => s.length >= 32), send: accountSend }));
    // One W3C trace across services (openvibe-shared/trace): calls made while serving a request carry its traceparent.
    require('openvibe-shared/trace').install(app);
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Vary', 'Accept');
        next();
    });
    if (places) app.use(placesRouter({ places }));
    app.use('/api', express.json({ limit: '256kb', type: ['application/json', 'application/*+json'] }));

    // ── D11 owner settings (openvibe-shared/config): Network's admin proxy, acting for the owner, reads and
    // writes sources.data_sources (the read-only GitHub token). Loopback only, guarded by
    // sources.config.manage; a secret change needs X-OV-Fresh: 1.
    if (settings) {
        const configGuard = async (req, res, next) => {
            if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) {
                return res.status(404).json({ code: 'sources.not_found', error: 'no such route' });
            }
            const header = String(req.headers.authorization || '');
            if (!header.startsWith('Bearer ')) return res.status(401).json({ code: 'token.missing', error: 'a service token is required' });
            const r = await auth.verifyService(header.slice(7).trim());
            if (!r.ok) return res.status(r.code === 'token.unavailable' ? 503 : 401).json({ code: r.code, error: r.reason || 'the token does not verify' });
            const decision = capabilities.check(r.claims, 'sources.config.manage');
            const granted = decision.allowed || capabilities.grants(r.claims.cap, 'sources.config.manage');
            if (!granted) return res.status(403).json({ code: 'capability.denied', error: 'sources.config.manage is not granted' });
            req.principal = { sub: r.claims.sub, cap: r.claims.cap, jti: r.claims.jti };
            return next();
        };
        app.use('/internal/config', express.json({ limit: '64kb' }));
        settings.mount(app, { guard: configGuard, log });
    }

    app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok', service: 'openvibe-sources', version: pkg.version });
    });

    // Readiness (openvibe-shared/ready): 503 only when the database fails; the Network key and the
    // fetcher (worker running, queue keeping up) are optional and degrade it (see observability.js).
    const readiness = createSourcesReadiness({ db, config, registry, ingest, scheduler, outbox, now, release: release.release });
    app.get('/api/ready', readiness.handler);
    // GET /release.json (ADR-016) and POST /release-metrics (open tabs' update reports into /metrics).
    release.mount(app, { registry: metrics.registry });

    // Per-actor limits (api/actor-limits.js), counted by the principal once a route's capability guard
    // passed. limitsNow: the limiter's clock (tests; default the wall clock, not the ingest clock).
    const limits = createActorLimits({ config, now: limitsNow || (() => Date.now()), registry: metrics.registry, log });
    app.use(sourcesRouter({ db, registry, ingest, auth, limits, terms, lag, log }));
    app.use(itemsRouter({ db, registry, items, auth, outbox, now, limits }));
    app.use(createCodeRouter({ db, registry, auth, limits, github: ingest.github }));

    // GET /auth/health: does the Network accept this site's OAuth client? 503 only when it refuses it. Sources has
    // no site-wide sign-in; the merchant flow is the one OAuth client, so it is the one this checks.
    if (merchantAuth) {
        app.get('/auth/me', async (req, res, next) => {
            try {
                const person = await merchantAuth.resolvePage(req);
                return res.set('Cache-Control', 'no-store').json({ user: person ? { id: person.subject, username: person.name, display_name: person.display_name } : null });
            } catch (err) { return next(err); }
        });
        app.get('/auth/health', async (_req, res) => {
            const client = await merchantAuth.checkClient();
            res.setHeader('Cache-Control', 'no-store');
            return res.status(client === 'invalid' ? 503 : 200).json({ ok: client !== 'invalid', client });
        });
    }

    // Merchant opt-in (plan §4.4 channel 1): the JSON read/write API, and the signed-in pages that are its front door.
    // The pages' policy (the home and the merchant pages): this host's scripts only (the bar and footer start from
    // /merchant/frame.js), Cloudflare's beacon, people's pictures over https in the bar, and the network's origins the bar and
    // footer read (openvibe-shared/csp: Network, Events, Media; Chat for the Messages count).
    const pageNetwork = (() => { try { return new URL(config.networkUrl).origin; } catch { return 'https://openvibe.network'; } })();
    const pageCsp = ({ form = false } = {}) => [
        "default-src 'none'",
        "style-src 'self' 'unsafe-inline'",
        // 'inline-speculation-rules': the bar's same-site prefetch hints, and no other inline script.
        "script-src 'self' 'inline-speculation-rules' https://static.cloudflareinsights.com",
        "img-src 'self' data: https:",
        "font-src 'self' data:",
        `connect-src ${require('openvibe-shared/csp').connectSources({ sites: [pageNetwork, 'https://openvibe.chat', 'https://cloudflareinsights.com'] })}`,
        `frame-src ${pageNetwork} https://openvibe.chat`,
        form ? "form-action 'self'" : null,
        "base-uri 'none'",
        "frame-ancestors 'none'",
    ].filter(Boolean).join('; ');
    // /shared carries this release's own kit.css/kit-web.js/theme-loader.js, so the pages do not depend on another host.
    app.use('/shared', require('openvibe-shared/serve').handler());
    // The pages' bar and footer start from this host's own file (no inline script: script-src stays 'self').
    // Under /merchant/: the public host's nginx proxies an allow-list of paths, and /merchant/ is on it (a /frame.js
    // answered nginx's 404 in production, Codex's recheck of 12-09).
    app.get('/merchant/frame.js', (_req, res) => res.type('application/javascript').set('Cache-Control', 'public, max-age=300')
        .sendFile(path.join(__dirname, '..', 'public', 'frame.js')));
    if (merchant && merchantAuth) {
        app.use(merchantRouter({ db, merchant, registry, ingest, auth, merchantAuth, limits }));
        const networkOrigin = (() => { try { return new URL(config.networkUrl).origin; } catch { return 'https://openvibe.network'; } })();
        app.use('/merchant', (req, res, next) => {
            res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            res.setHeader('Content-Security-Policy', pageCsp({ form: true }));
            next();
        }, express.urlencoded({ extended: false, limit: '32kb' }), merchantAuth.page, merchantPages({
            db, merchant, registry, ingest, merchantAuth, limits, log,
        }));
    }

    // The agent layer (openvibe-shared/agent-layer, plan-agent-web item 03): /.well-known/agent.json and the
    // Markdown twin of the one public page (the home below). Only the manifest and a twin request reach it —
    // the layer renders the home signed out; the merchant pages stay signed-in and are never twinned.
    {
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./agent-descriptor'),
            render: (path) => (path === '/' ? { html: homePage() } : null),
        });
        app.use((req, res, next) => {
            // llms-full.txt is the home twin's full text under its advertised name: same bytes.
            if (req.path === '/llms-full.txt') req.url = '/index.md';
            const p = String(req.path || '');
            // The home HTML also travels through the layer (the same signed-out render) so it carries
            // the Markdown alternate tag; this host's CSP/robots are set first and stay in force.
            const homeHtml = p === '/' && /\btext\/html\b/.test(String(req.get('accept') || ''));
            if (homeHtml) {
                res.setHeader('X-Robots-Tag', 'noindex, nofollow');
                res.setHeader('Content-Security-Policy', pageCsp());
            }
            if (['/.well-known/agent.json', '/.well-known/mcp.json', '/.well-known/mcp', '/.well-known/api-catalog'].includes(p)
                || p.endsWith('.md') || (req.query && req.query.format === 'markdown')
                || req.accepts(['html', 'text/markdown']) === 'text/markdown' || homeHtml) {
                // This host's policy is no-store above; the layer's public/private caching for
                // twins and cards must never override it, by named path, query or Accept alike.
                const setHeader = res.setHeader.bind(res);
                res.setHeader = (name, value) => setHeader(name, /^cache-control$/i.test(name) ? 'no-store' : value);
                return agentRouter(req, res, next);
            }
            return next();
        });
        // The other files the manifest advertises, served honestly: the llms index (this host's one
        // page and its twin) and a one-URL sitemap (the home is the only public page there is).
        app.get('/llms.txt', (_req, res) => {
            res.type('text/plain; charset=utf-8').send(`# OpenVibe.Sources

> The source registry and ingestion workers for the network's publication products: every item carries its source, canonical URL, retrieval time, content hash and terms. An internal service — its public doors are the merchant opt-in and the health endpoints.

This host serves one public page. Its full text is the Markdown twin; the API is documented in OpenAPI and otherwise loopback-only.

## Pages

- [OpenVibe.Sources](https://sources.openvibe.network/): the service's one public page
- [Markdown twin](https://sources.openvibe.network/index.md): the same page as Markdown

## API

- [OpenAPI](https://sources.openvibe.network/openapi.json): the service's public API document (capabilities are service-token gated; /api/v1 itself is not public)

## Command line

Public Sources JSON and Markdown with curl and jq:

\`\`\`sh
curl -fsS "https://sources.openvibe.network/openapi.json" | jq '.paths | keys | length'
curl -fsS -H "Accept: text/markdown" "https://sources.openvibe.network/" | head -20
\`\`\`
`);
        });
        app.get('/sitemap.xml', (_req, res) => {
            res.type('xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://sources.openvibe.network/</loc></url></urlset>\n');
        });
    }

    // The public host (sources.openvibe.network) shows the internal-service page, the merchant opt-in pages and
    // health/readiness/release.json: the JSON API stays loopback-only. Browsers get a short honest HTML page, other
    // clients the text route index. Never cached, never indexed.
    app.get('/', (req, res) => {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.setHeader('Vary', 'Accept');
        if (/\btext\/html\b/.test(String(req.get('accept') || ''))) {
            // The arrival script checks this host's merchant session and Network's silent SSO frame.
            // The page is the kit's (views/home.js): the theme loader and kit-web from this host's /shared.
            res.setHeader('Content-Security-Policy', pageCsp());
            return res.type('html').send(homePage());
        }
        return res.type('text/plain').send(TEXT_INDEX);
    });

    app.use((req, res) => http.sendProblem(res, 404, 'sources.not_found', { detail: `no route ${req.method} ${req.path}`, ctx: req.ov }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        if (err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'sources.bad_json', { detail: 'request body is not valid JSON', ctx: req.ov });
        if (err.type === 'entity.too.large') return http.sendProblem(res, 413, 'sources.too_large', { detail: 'request body too large', ctx: req.ov });
        log.error(`[app] ${req.method} ${req.path}: ${err.stack || err}`);
        if (res.headersSent) return res.end();
        return http.sendProblem(res, 500, 'sources.internal', { detail: 'internal error', ctx: req.ov });
    });

    app.locals.metrics = metrics;
    return app;
}

module.exports = { createApp };
