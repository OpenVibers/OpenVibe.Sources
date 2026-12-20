'use strict';
// What sources.openvibe.network tells an agent about itself (openvibe-shared/agent-layer): /.well-known/agent.json.
// Every field is something this host really serves: the one public page (its home — this is an internal
// service, so there is nothing to browse), the JSON API under /api/v1 with its OpenAPI document, and the
// health endpoints. The merchant opt-in pages are signed-in only and are never twinned, so none is named.
module.exports = {
    id: 'sources',
    name: 'OpenVibe.Sources',
    purpose: 'The source registry and ingestion workers for the network\'s publication products: every item carries its source, canonical URL, retrieval time, content hash and terms. An internal service — its public doors here are the merchant opt-in and the health endpoints.',
    home: 'https://sources.openvibe.network',
    site: 'sources.openvibe.network',
    api: '/api/v1',
    openapi: '/openapi.json',
    policy: {
        auth: ['service tokens by capability (sources.source.read, sources.source.manage, sources.item.read)'],
    },
};
