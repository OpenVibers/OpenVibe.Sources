'use strict';
/**
 * Helpers every adapter shares. Adapters turn a fetched body into parsed items and nothing
 * else: a field the source did not provide stays null — never guessed, defaulted or invented.
 */
const crypto = require('crypto');
const { XMLParser } = require('fast-xml-parser');

class ParseError extends Error {
    constructor(detail) { super(detail); this.code = 'parse_error'; }
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

/** Decode a body: charset from Content-Type, else the XML declaration / meta tag, else UTF-8. */
function decodeBody(buf, contentType) {
    let charset = /charset=["']?([\w-]+)/i.exec(String(contentType || ''))?.[1];
    if (!charset) {
        const head = buf.subarray(0, 1024).toString('latin1');
        charset = /<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(head)?.[1] || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
    }
    let label = String(charset || 'utf-8').toLowerCase();
    if (label === 'iso-8859-1' || label === 'latin1') label = 'windows-1252';
    try {
        return new TextDecoder(label, { fatal: false }).decode(buf).replace(/^\uFEFF/, '');
    } catch {
        return new TextDecoder('utf-8').decode(buf).replace(/^\uFEFF/, '');
    }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
        }
        return ENTITIES[e.toLowerCase()] ?? m;
    });
}

/** HTML or text → plain text, whitespace collapsed, capped. Scripts and styles are dropped whole. */
function toText(value, max = 1000) {
    if (value == null) return null;
    // Bounded input: only a short summary survives anyway, and the regexes below stay linear.
    let s = String(typeof value === 'object' ? (value['#text'] ?? value.__cdata ?? '') : value).slice(0, 100000);
    // XML entities first (the parser leaves them), then markup, then HTML entities of the markup.
    s = decodeEntities(String(s))
        .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/<[^>]*$/, ' ');   // a tag cut off where a capped value ended
    s = decodeEntities(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';

/**
 * Does the day a date states exist in its month? Date.parse rolls a day past the month's end into the next month
 * ("2026-02-31" and "Tue, 31 Feb 2026" are both 3 March); this refuses them. The year, month and day are read from the
 * text as written (ISO/RFC 3339, RFC 822, "February 31, 2026", Y/M/D and M/D/Y); text naming no day passes unchanged.
 */
function calendarDayExists(s) {
    const t = String(s);
    let m; let y; let mo; let d;
    if ((m = /^\s*([+-]?\d{4,6})-(\d{2})-(\d{2})(?![\d])/.exec(t))) [y, mo, d] = [m[1], m[2], m[3]];
    else if ((m = /^\s*(\d{4})\/(\d{1,2})\/(\d{1,2})(?!\d)/.exec(t))) [y, mo, d] = [m[1], m[2], m[3]];
    else if ((m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/.exec(t))) [mo, d, y] = [m[1], m[2], m[3]];
    else if ((m = new RegExp(`(?:^|[^a-z\\d])(\\d{1,2})[\\s-]+${MON}[\\s-]+(\\d{4})(?!\\d)`, 'i').exec(t))) [d, mo, y] = [m[1], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[3]];
    else if ((m = new RegExp(`(?:^|[^a-z])${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, 'i').exec(t))) [mo, d, y] = [MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2], m[3]];
    else return true;
    [y, mo, d] = [Number(y), Number(mo), Number(d)];
    if (mo < 1 || mo > 12 || d < 1) return false;
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    return d <= (mo === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(mo) ? 30 : 31);
}

/** RFC 822 / RFC 3339 / ISO dates → ISO string; anything unparseable or naming a day its month lacks → null (never "now"). */
function toIsoDate(value) {
    if (value == null) return null;
    const s = decodeEntities(String(typeof value === 'object' ? value['#text'] ?? '' : value)).trim();
    if (!s || s.length > 64) return null;
    // Refuse bare numbers: ambiguous epoch units are guesses.
    if (/^\d+$/.test(s)) return null;
    const t = Date.parse(s);
    if (!Number.isFinite(t) || !calendarDayExists(s)) return null;
    const year = new Date(t).getUTCFullYear();
    if (year < 1990 || year > 2200) return null;
    return new Date(t).toISOString();
}

/** Epoch seconds (for APIs that document them) → ISO, or null. */
function epochSecondsToIso(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    const d = new Date(n * 1000);
    const y = d.getUTCFullYear();
    return y >= 1990 && y <= 2200 ? d.toISOString() : null;
}

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok)$/i;

/** http(s) URL → canonical form (lowercase host, no fragment, no tracking params, no default port); else null. */
function canonicalUrl(value, base) {
    if (value == null) return null;
    const raw = decodeEntities(String(typeof value === 'object' ? value['@_href'] ?? value['#text'] ?? '' : value)).trim();
    if (!raw || raw.length > 2048) return null;
    let url;
    try { url = base ? new URL(raw, base) : new URL(raw); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) url.port = '';
    for (const k of [...url.searchParams.keys()]) if (TRACKING.test(k)) url.searchParams.delete(k);
    return url.toString();
}

/** A plain identifier string (guid, sku…) or null. */
function toId(value, max = 512) {
    if (value == null) return null;
    const s = decodeEntities(String(typeof value === 'object' ? value['#text'] ?? '' : value)).trim();
    return s && s.length <= max ? s : null;
}

function asArray(v) {
    if (v == null) return [];
    return Array.isArray(v) ? v : [v];
}

/**
 * Parse XML safely: a DOCTYPE with entity declarations is refused (entity expansion is how XML
 * bombs work) and the parser expands no entities at all — the helpers above decode the predefined
 * and numeric ones per value (large real feeds carry thousands of &amp;, which trips the
 * parser's own expansion limit).
 */
function parseXml(text) {
    if (/<!DOCTYPE[^>]*\[/i.test(text) || /<!ENTITY/i.test(text)) throw new ParseError('XML with entity declarations is refused');
    const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        removeNSPrefix: false,
        processEntities: false,
        trimValues: true,
        parseTagValue: false,
        parseAttributeValue: false,
        cdataPropName: '__cdata',
    });
    try {
        return parser.parse(text, true);
    } catch (err) {
        throw new ParseError(`not well-formed XML: ${String(err.message).split('\n')[0].slice(0, 200)}`);
    }
}

/** First non-empty text value of the given keys on an XML node. */
function pick(node, ...keys) {
    for (const k of keys) {
        const v = node && node[k];
        if (v == null) continue;
        const first = Array.isArray(v) ? v[0] : v;
        if (first == null) continue;
        if (typeof first === 'object') {
            const t = first['#text'] ?? first.__cdata;
            if (t != null && String(t).trim()) return t;
            if (first['@_href']) return first;
            continue;
        }
        if (String(first).trim()) return first;
    }
    return null;
}

module.exports = {
    ParseError, sha256, canonicalJson, decodeBody, toText, toIsoDate, calendarDayExists, epochSecondsToIso, canonicalUrl, toId,
    asArray, parseXml, pick, decodeEntities,
};
