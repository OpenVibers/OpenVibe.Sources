'use strict';
/**
 * RSS 2.0, RSS 1.0 (RDF) and Atom 1.0 → items of kind `article`.
 *
 * Identity: the entry's guid/id, else its link. An entry with neither is skipped (counted), never
 * given a made-up identity. Summary is text only (HTML stripped) and capped: Sources keeps
 * metadata and short descriptions, not republishable full text.
 */
const { parseXml, toText, toIsoDate, canonicalUrl, toId, asArray, pick, ParseError } = require('./util');

const PARSER_VERSION = 'feed@3';

/**
 * Offer facts a deal feed states in its own elements (not read out of the headline): DealNews' namespace gives the
 * price (with its currency), the retailer and when the deal ends. They become fields.price / currency / seller /
 * valid_until, the names an `offer` item uses, exactly as stated; the item stays an article. Anything malformed is
 * left out, never guessed. Its category and editors' pick are kept too (statedPick, below).
 */
const STATED_OFFER = [{ price: 'dealnews:price', seller: 'dealnews:retailer', valid_until: 'dealnews:expires' }];
function statedOffer(it) {
    for (const map of STATED_OFFER) {
        if (it[map.price] == null && it[map.seller] == null) continue;
        const node = it[map.price];
        const raw = node != null && typeof node === 'object' ? node['#text'] : node;
        const price = /^\d{1,9}(?:\.\d{1,2})?$/.test(String(raw ?? '').trim()) ? String(raw).trim() : null;
        const cur = node != null && typeof node === 'object' ? String(node['@_currency'] || '').trim().toUpperCase() : '';
        const seller = toText(it[map.seller], 120);
        const until = toIsoDate(it[map.valid_until]);
        const out = {
            ...(price ? { price, ...(/^[A-Z]{3}$/.test(cur) ? { currency: cur } : {}) } : {}),
            ...(seller ? { seller } : {}),
            ...(until ? { valid_until: until } : {}),
        };
        return Object.keys(out).length ? out : null;
    }
    return null;
}

/**
 * A deal feed's own labels (feed@3): DealNews states each deal's category (<dealnews:category>, kept in
 * fields.categories when the item has no RSS <category>) and whether its editors picked it, fields.staff_pick true
 * or false (absent when not stated). Its feed named that <dealnews:staffPick> until about 2026-12-09 and
 * <dealnews:curatorPick> since; the new name wins when an item states both.
 */
const PICK_ELEMENTS = ['dealnews:curatorPick', 'dealnews:staffPick'];
function statedPick(it) {
    for (const name of PICK_ELEMENTS) {
        const raw = String(toText(it[name], 10) || '').toLowerCase();
        if (raw === 'true') return { staff_pick: true };
        if (raw === 'false') return { staff_pick: false };
    }
    return null;
}

function atomLink(entry, base) {
    const links = asArray(entry.link);
    const alt = links.find(l => typeof l === 'object' && (!l['@_rel'] || l['@_rel'] === 'alternate') && l['@_href'])
        || links.find(l => typeof l === 'object' && l['@_href'])
        || links.find(l => typeof l === 'string');
    if (!alt) return null;
    return canonicalUrl(typeof alt === 'string' ? alt : alt['@_href'], base);
}

function authorsOf(list) {
    return asArray(list).map((a) => {
        if (a == null) return null;
        if (typeof a === 'object') return toText(a.name ?? a['#text'] ?? a.__cdata, 200);
        return toText(a, 200);
    }).filter(Boolean).slice(0, 20);
}

function categoriesOf(list) {
    return asArray(list).map((c) => {
        if (c == null) return null;
        if (typeof c === 'object') return toText(c['@_term'] ?? c['#text'] ?? c.__cdata, 100);
        return toText(c, 100);
    }).filter(Boolean).slice(0, 30);
}

function rssItem(it, base, summaryMax) {
    const guidNode = Array.isArray(it.guid) ? it.guid[0] : it.guid;
    const guid = toId(guidNode);
    const link = canonicalUrl(pick(it, 'link'), base);
    // RSS: a guid is a permalink unless isPermaLink="false".
    const guidIsPermalink = !(guidNode && typeof guidNode === 'object' && guidNode['@_isPermaLink'] === 'false');
    const url = link || (guid && guidIsPermalink ? canonicalUrl(guid) : null);
    const identity = guid || url;
    if (!identity) return null;
    const enclosure = asArray(it.enclosure).find(e => e && typeof e === 'object' && e['@_url']);
    return {
        identity,
        kind: 'article',
        canonical_url: url,
        title: toText(pick(it, 'title'), 500),
        summary: toText(pick(it, 'description', 'content:encoded'), summaryMax),
        authors: authorsOf(it['dc:creator'] ?? it.author),
        published_at: toIsoDate(pick(it, 'pubDate', 'dc:date')),
        updated_at: toIsoDate(pick(it, 'atom:updated', 'dc:modified')),
        fields: {
            categories: categoriesOf(it.category ?? it['dc:subject'] ?? it['dealnews:category']),
            enclosure: enclosure ? { url: canonicalUrl(enclosure['@_url'], base), type: toId(enclosure['@_type'], 100), length: /^\d{1,15}$/.test(String(enclosure['@_length'] || '')) ? Number(enclosure['@_length']) : null } : null,
            comments_url: canonicalUrl(pick(it, 'comments'), base),
            ...(statedOffer(it) || {}),
            ...(statedPick(it) || {}),
        },
    };
}

function atomEntry(e, base, summaryMax) {
    const id = toId(pick(e, 'id'));
    const url = atomLink(e, base);
    const identity = id || url;
    if (!identity) return null;
    // Atom requires <updated> and makes <published> optional. A feed that states only <updated> (GOV.UK's) is dated by
    // it, as feed readers do; fields.dated_by says so, and published_at stays null when neither is a date.
    const published = toIsoDate(pick(e, 'published', 'issued'));
    const updated = toIsoDate(pick(e, 'updated', 'modified'));
    return {
        identity,
        kind: 'article',
        canonical_url: url,
        title: toText(pick(e, 'title'), 500),
        summary: toText(pick(e, 'summary', 'content'), summaryMax),
        authors: authorsOf(e.author),
        published_at: published || updated,
        updated_at: updated,
        fields: { categories: categoriesOf(e.category), ...(!published && updated ? { dated_by: 'updated' } : {}) },
    };
}

/**
 * parse(text, { url, summaryMax, maxItems }) → { items, skipped, meta } or throws ParseError; `truncated: true` when maxItems
 * left entries unread (the parse then does not list everything the feed shows).
 */
function parse(text, { url, summaryMax = 1000, maxItems = 500 } = {}) {
    const doc = parseXml(text);
    let raw = [];
    let meta = {};
    let make;
    if (doc.rss && doc.rss.channel) {
        const ch = Array.isArray(doc.rss.channel) ? doc.rss.channel[0] : doc.rss.channel;
        raw = asArray(ch.item);
        meta = { format: 'rss2', title: toText(pick(ch, 'title'), 300), link: canonicalUrl(pick(ch, 'link'), url) };
        make = (it) => rssItem(it, url, summaryMax);
    } else if (doc['rdf:RDF']) {
        const rdf = doc['rdf:RDF'];
        raw = asArray(rdf.item);
        const ch = Array.isArray(rdf.channel) ? rdf.channel[0] : rdf.channel;
        meta = { format: 'rss1', title: ch ? toText(pick(ch, 'title'), 300) : null };
        make = (it) => rssItem({ ...it, guid: it['@_rdf:about'] ? { '#text': it['@_rdf:about'] } : undefined }, url, summaryMax);
    } else if (doc.feed) {
        const feed = doc.feed;
        raw = asArray(feed.entry);
        meta = { format: 'atom', title: toText(pick(feed, 'title'), 300), link: atomLink(feed, url) };
        make = (e) => atomEntry(e, url, summaryMax);
    } else {
        throw new ParseError('not an RSS or Atom document');
    }
    const items = [];
    let skipped = 0;
    const seen = new Set();
    let truncated = false;
    for (const r of raw) {
        if (items.length >= maxItems) { skipped++; truncated = true; continue; }
        const it = r && typeof r === 'object' ? make(r) : null;
        if (!it || seen.has(it.identity)) { skipped++; continue; }
        seen.add(it.identity);
        items.push(it);
    }
    return truncated ? { items, skipped, meta, truncated } : { items, skipped, meta };
}

module.exports = { parse, PARSER_VERSION };
