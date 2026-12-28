'use strict';
/**
 * Source items: provenance-carrying records of what a source said, when we retrieved it, and
 * from which exact body and parser.
 *
 * Every item stores its source key, canonical URL, retrieval time (first seen, last seen), a
 * content hash of the parsed fields, the hash of the raw body it was parsed from, the parser
 * version and the source's license/terms notes as they were at ingestion. A changed content hash
 * is a new revision (the previous one stays in item_revisions); an unchanged item only has its
 * retrieval time refreshed. Removal (a takedown, a licence problem) is explicit, audited and
 * sticky: a later fetch that still lists the item does not bring it back. A source with
 * retire_after_sec also removes, as gone_from_source, what its feed has not shown for that long.
 *
 * Only successful fetches reach ingest(); nothing in this module runs for a failed fetch.
 */
const { ids } = require('openvibe-contracts');
const { nextSeq } = require('./db');
const { sha256, canonicalJson } = require('./adapters/util');

const STAFF_GROUPS = ['role:admin', 'role:global_mod'];

function contentHash(it) {
    return sha256(canonicalJson({
        kind: it.kind, canonical_url: it.canonical_url || null, title: it.title || null, summary: it.summary || null,
        authors: it.authors || [], published_at: it.published_at || null, updated_at: it.updated_at || null, fields: it.fields || {},
    }));
}

/**
 * How far behind the stamp of an unchanged item may be (`retrieved_at`, `last_fetch_run_id`). A search polled every few minutes
 * lists the same repositories again and again: 430,000 one-row updates a day for 35,000 repositories, each a new row version and
 * three index entries. A source that retires what it no longer lists, and a crawled page (its items are found by the run that
 * last saw them), need the exact run and keep it.
 *
 * So `retrieved_at` is a sample, not the last sighting: the item was last seen at some time in
 * [retrieved_at, retrieved_at + SEEN_STEP_MS). Every reader that ranks or prunes by recency must allow for that step
 * (server/api/code.js, server/retention.js). The bound holds because the stamp only moves forward: the throttle and the
 * forward-only check are the UPDATE's own WHERE clause, so two runs that read the same row cannot write an older pair over
 * a newer one, and the stamp and its run always move together.
 */
const SEEN_STEP_MS = 60 * 60 * 1000;

/**
 * The source_state row that holds back retirement after retire_after_sec is switched on for a source that had it off. Until
 * then its unchanged items were stamped at most once an hour, so an item the feed still lists can carry an old stamp, and the
 * endpoint has no listing a 304 could refresh (seenListed). Retiring by those stamps would
 * remove, for good, items that are still listed. So the switch writes `{ since, endpoints: [] }` (server/registry.js), and
 * retirement waits (server/ingest.js) until every endpoint has had a fresh full parse with the setting on (an `ok` run,
 * never a 304: its validators are dropped while it is pending), each one counted as it comes; a failed, rate-limited or
 * partial pass adds only the endpoints it parsed (a parse cut short by max_items is not in full). A GitHub endpoint asks a share of its query plan per run, so it counts once
 * every query of the plan has been answered in full since the switch (`queries`, by endpoint, across runs; an answer GitHub
 * marks `incomplete_results` does not count); a run the site cut short keeps the queries it had answered.
 *
 * A complete baseline does not make the old stamps exact: an item seen unchanged minutes before the switch can still carry a
 * stamp up to SEEN_STEP_MS older than that sighting. So retirement then runs with the cutoff a step earlier, and the row is
 * deleted only after a retirement at a cutoff a step past `since` has run to the end (fewer than RETIRE_BATCH retired): every
 * live stamp from before the switch was below that cutoff, so none is left, and every stamp still live is exact. A pass that
 * does not retire (a failure, a partial answer) keeps the row, so a window widened later still gets the allowance for a
 * sampled stamp that is still there; from there retirement runs as before.
 */
const RETIRE_BASELINE = 'retire_baseline';

/** At most this many items are retired a run (retireUnseen); a run that retired as many may have left more for the next. */
const RETIRE_BATCH = 500;

/**
 * Sources whose identities name the same thing: an SEC filing has the identity the XBRL feed gives it (its -xbrl.zip URL,
 * server/sec-submissions.js builds the same one), whichever of these sources sees it. The first to see a filing makes its
 * item; the other one finds it and counts it unchanged, so a filing is one item, with the first sighting's time.
 */
const SAME_IDENTITY = [['sec-xbrl-filings', 'sec-submissions']];
const sameAs = (key) => SAME_IDENTITY.find((g) => g.includes(key)) || null;

function createItems({ db, emitEvent, now = () => Date.now() }) {
    const st = {
        byIdentity: db.prepare('SELECT * FROM items WHERE source_key = ? AND identity = ?'),
        byIdentityIn: db.prepare('SELECT * FROM items WHERE source_key = ANY(?::text[]) AND identity = ? ORDER BY first_seen_at, rid LIMIT 1'),
        // Two sources of a group can meet a new filing at once: the second waits for the first one's commit, then finds it.
        lockIdentity: db.prepare('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked'),
        byId: db.prepare('SELECT * FROM items WHERE id = ?'),
        insert: db.prepare(`INSERT INTO items (id, source_key, category, identity, kind, canonical_url, title, summary, authors, published_at,
            source_updated_at, fields, content_hash, raw_body_hash, parser_version, license_note, terms_note, first_seen_at, retrieved_at,
            revision, last_fetch_run_id, entered_by, change_seq)
            VALUES (@id, @source_key, @category, @identity, @kind, @canonical_url, @title, @summary, @authors, @published_at,
            @source_updated_at, @fields, @content_hash, @raw_body_hash, @parser_version, @license_note, @terms_note, @first_seen_at, @retrieved_at,
            1, @last_fetch_run_id, @entered_by, @change_seq)`),
        update: db.prepare(`UPDATE items SET kind = @kind, canonical_url = @canonical_url, title = @title, summary = @summary, authors = @authors,
            published_at = @published_at, source_updated_at = @source_updated_at, fields = @fields, content_hash = @content_hash,
            raw_body_hash = @raw_body_hash, parser_version = @parser_version, license_note = @license_note, terms_note = @terms_note,
            retrieved_at = GREATEST(retrieved_at, @retrieved_at), revision = revision + 1, last_fetch_run_id = @last_fetch_run_id, change_seq = @change_seq
            WHERE id = @id AND removed_at IS NULL AND (retrieved_at <= @retrieved_at OR @entry::int = 1)`),
        // The stamp and its run move together, forward only, and only when the stored stamp is at or before `floor`
        // (the sighting itself for a source that needs the exact run, an hour before it for the others).
        seen: db.prepare('UPDATE items SET retrieved_at = ?, last_fetch_run_id = ? WHERE id = ? AND retrieved_at <= ? AND removed_at IS NULL'),
        remove: db.prepare('UPDATE items SET removed_at = ?, removed_reason = ?, revision = revision + 1, change_seq = ? WHERE id = ?'),
        revision: db.prepare(`INSERT INTO item_revisions (item_id, revision, content_hash, raw_body_hash, parser_version, fetch_run_id, retrieved_at, snapshot)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
        revisions: db.prepare('SELECT * FROM item_revisions WHERE item_id = ? ORDER BY revision'),
        unseen: db.prepare(`SELECT * FROM items WHERE source_key = ? AND removed_at IS NULL AND retrieved_at < ?
            ORDER BY retrieved_at, id LIMIT ?`),
        seenAgain: db.prepare('UPDATE items SET retrieved_at = ? WHERE source_key = ? AND last_fetch_run_id = ? AND removed_at IS NULL AND retrieved_at < ?'),
        seenListed: db.prepare(`UPDATE items SET retrieved_at = @at WHERE source_key = @k AND removed_at IS NULL AND retrieved_at < @at
            AND id IN (SELECT item_id FROM endpoint_items WHERE source_key = @k AND endpoint_url = @u)`),
        members: db.prepare('SELECT item_id FROM endpoint_items WHERE source_key = ? AND endpoint_url = ?').pluck(),
        membersDrop: db.prepare('DELETE FROM endpoint_items WHERE source_key = @k AND endpoint_url = @u AND item_id = ANY(@ids::text[])'),
        membersAdd: db.prepare(`INSERT INTO endpoint_items (source_key, endpoint_url, item_id) SELECT @k, @u, unnest(@ids::text[])
            ON CONFLICT DO NOTHING`),
        ofRun: db.prepare('SELECT * FROM items WHERE source_key = ? AND last_fetch_run_id = ? AND removed_at IS NULL ORDER BY id LIMIT 500'),
    };

    function view(row) {
        if (!row) return null;
        const iso = (v) => (v == null ? null : new Date(v).toISOString());
        return {
            id: row.id,
            source_key: row.source_key,
            category: row.category,
            kind: row.kind,
            identity: row.identity,
            canonical_url: row.canonical_url,
            title: row.title,
            summary: row.summary,
            authors: JSON.parse(row.authors),
            published_at: row.published_at,
            source_updated_at: row.source_updated_at,
            fields: JSON.parse(row.fields),
            revision: row.revision,
            provenance: {
                retrieved_at: iso(row.retrieved_at),
                first_seen_at: iso(row.first_seen_at),
                content_hash: row.content_hash,
                raw_body_hash: row.raw_body_hash,
                parser_version: row.parser_version,
                fetch_run_id: row.last_fetch_run_id,
                license_note: row.license_note,
                terms_note: row.terms_note,
                entered_by: row.entered_by,
            },
            removed: row.removed_at ? { at: iso(row.removed_at), reason: row.removed_reason } : null,
            change_seq: row.change_seq,
        };
    }

    function subjectOf(row) {
        return { type: 'item', id: row.id, revision: row.revision };
    }

    async function itemEvent(type, row, extra = {}) {
        await emitEvent({
            event_type: type,
            subject: subjectOf(row),
            payload: {
                item_id: row.id, source_key: row.source_key, category: row.category, kind: row.kind,
                canonical_url: row.canonical_url, title: row.title, revision: row.revision, content_hash: row.content_hash,
                retrieved_at: new Date(row.retrieved_at).toISOString(), ...extra,
            },
        });
    }

    /** search.index-document@1 for a raw item: staff-only, never indexable, provenance attached. */
    function indexDocument(row) {
        const title = row.title || row.canonical_url || row.identity;
        const doc = {
            owner: 'sources', type: 'item', id: row.id, revision: row.revision,
            visibility: 'members', acl: { groups: STAFF_GROUPS },
            title: String(title).slice(0, 500),
            summary: row.summary ? row.summary.slice(0, 4000) : '',
            body: '',
            facets: { category: row.category, source: row.source_key, kind: row.kind },
            authorship: 'imported',
            provenance: [{
                service: 'sources', type: 'item', id: row.id, revision: row.revision,
                ...(row.canonical_url ? { url: row.canonical_url } : {}),
                retrieved_at: new Date(row.retrieved_at).toISOString(),
            }],
            publication_state: 'published',
            published_at: row.published_at || null,
            updated_at: row.source_updated_at || null,
            indexability: { decision: 'noindex', reasons: ['third_party_content'] },
        };
        if (row.canonical_url) doc.canonical_url = row.canonical_url;
        return doc;
    }

    async function indexEvent(source, row, deleted = false) {
        if (!source.search_visibility) return;
        await emitEvent({
            event_type: deleted ? 'sources.index_document.deleted' : 'sources.index_document.upserted',
            subject: subjectOf(row),
            payload: deleted ? { type: 'item', id: row.id, revision: row.revision } : indexDocument(row),
        });
    }

    function snapshot(row) {
        return JSON.stringify({
            kind: row.kind, canonical_url: row.canonical_url, title: row.title, summary: row.summary,
            authors: JSON.parse(row.authors), published_at: row.published_at, source_updated_at: row.source_updated_at, fields: JSON.parse(row.fields),
        });
    }

    function values(source, it, ctx) {
        return {
            kind: it.kind,
            canonical_url: it.canonical_url || null,
            title: it.title || null,
            summary: it.summary || null,
            authors: JSON.stringify(it.authors || []),
            published_at: it.published_at || null,
            source_updated_at: it.updated_at || null,
            fields: JSON.stringify(it.fields || {}),
            content_hash: contentHash(it),
            raw_body_hash: ctx.rawBodyHash || null,
            parser_version: ctx.parserVersion,
            license_note: source.license_note || null,
            terms_note: source.terms_note || null,
            retrieved_at: ctx.retrievedAt,
            last_fetch_run_id: ctx.runId || null,
        };
    }

    /**
     * Apply one successful fetch's parsed items. Must run inside the transaction that also writes
     * the fetch run row. → { created, updated, unchanged, skipped }. With `ctx.members` (an array), the ids of the live items
     * the parse listed are added to it (recordListed).
     */
    async function ingest(source, parsedItems, ctx) {
        if (!db.inTransaction()) throw new Error('items.ingest() must run inside the fetch run transaction');
        const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0 };
        const group = sameAs(source.key);
        for (const it of parsedItems) {
            if (group) await st.lockIdentity.get(it.identity);
            const cur = group ? await st.byIdentityIn.get(group, it.identity) : await st.byIdentity.get(source.key, it.identity);
            if (cur && cur.source_key !== source.key) { counts.unchanged++; continue; }   // the other source's item: not ours to write
            const v = values(source, it, ctx);
            if (ctx.members && cur && !cur.removed_at) ctx.members.push(cur.id);
            if (!cur) {
                const row = { id: `itm_${ids.ulid(ctx.retrievedAt)}`, source_key: source.key, category: source.category, identity: it.identity, first_seen_at: ctx.retrievedAt, entered_by: ctx.enteredBy || null, change_seq: await nextSeq(db, 'items'), ...v };
                await st.insert.run(row);
                if (ctx.members) ctx.members.push(row.id);
                const saved = await st.byId.get(row.id);
                await st.revision.run(saved.id, 1, saved.content_hash, saved.raw_body_hash, saved.parser_version, ctx.runId || null, ctx.retrievedAt, snapshot(saved));
                await itemEvent('sources.item.created', saved);
                await indexEvent(source, saved);
                counts.created++;
            } else if (cur.removed_at) {
                counts.skipped++;           // removal is sticky
            } else if (cur.content_hash !== v.content_hash) {
                // A body and its evidence (stamp, run, raw body hash, parser) are one write. A run that commits after a newer
                // one wrote the row (its stamp is older than the stored one, re-checked by the write itself) does not put its
                // older body under the newer run's evidence, nor the newer body under its own: the row stays as the newer run
                // left it, and the late body is counted as skipped. A person's entry (a manual item, no run) is not a late
                // fetch: it is the newest word on the item and is always written (only a removal refuses it), its stamp never
                // moving back, so an entry that meets a newer stamp (another entry saved meanwhile, a clock set back) is applied
                // and reported as such rather than dropped as if the item were removed.
                const entry = ctx.runId ? 0 : 1;
                const r = await st.update.run({ ...v, id: cur.id, change_seq: await nextSeq(db, 'items'), entry });
                if (!r || !r.changes) { counts.skipped++; continue; }
                const saved = await st.byId.get(cur.id);
                await st.revision.run(saved.id, saved.revision, saved.content_hash, saved.raw_body_hash, saved.parser_version, ctx.runId || null, ctx.retrievedAt, snapshot(saved));
                await itemEvent('sources.item.updated', saved, { previous_content_hash: cur.content_hash });
                await indexEvent(source, saved);
                counts.updated++;
            } else {
                const floor = source.retire_after_sec || source.crawl ? ctx.retrievedAt : ctx.retrievedAt - SEEN_STEP_MS;
                // The row read above may be older than the stored one (stamps only move forward), so skipping here is
                // safe; the write itself checks the stored stamp again.
                if (Number(cur.retrieved_at) <= floor) await st.seen.run(ctx.retrievedAt, ctx.runId || null, cur.id, floor);
                counts.unchanged++;
            }
        }
        return counts;
    }

    // One removal: the row, its revision, sources.item.removed and the Search delete. Inside a transaction.
    async function markRemoved(source, cur, reason, stored, t) {
        await st.remove.run(t, stored.slice(0, 500), await nextSeq(db, 'items'), cur.id);
        const saved = await st.byId.get(cur.id);
        await st.revision.run(saved.id, saved.revision, saved.content_hash, saved.raw_body_hash, saved.parser_version, null, t, JSON.stringify({ removed: true, reason }));
        await itemEvent('sources.item.removed', saved, { reason });
        await indexEvent(source, saved, true);
        return saved;
    }

    /** Remove an item (takedown, licence, error). Sticky; emits sources.item.removed. */
    async function remove(source, id, reason, by) {
        return await db.tx(async () => {
            const cur = await st.byId.get(id);
            if (!cur || cur.source_key !== source.key) return null;
            if (cur.removed_at) return view(cur);
            return view(await markRemoved(source, cur, reason, `${reason}${by ? ` (by ${by})` : ''}`, now()));
        });
    }

    /**
     * Retire what the source stopped showing (sources.source@1 retire_after_sec): its live items not seen since `cutoff`
     * are removed with reason gone_from_source, a change in the feed like any removal, so a consumer following it learns
     * the job or listing is gone. Called after a fetch of the source succeeded; at most `limit` items a run, the rest
     * on the next. Sticky like any removal. → the number retired
     */
    async function retireUnseen(source, cutoff, { limit = RETIRE_BATCH } = {}) {
        return await db.tx(async () => {
            const rows = await st.unseen.all(source.key, cutoff, limit);
            const t = now();
            for (const cur of rows) await markRemoved(source, cur, 'gone_from_source', 'gone_from_source', t);
            return rows.length;
        });
    }

    /**
     * A crawled page that is gone (404/410 twice) or turned noindex takes its items with it: the live items its last good
     * read (`runId`) saw are removed with `reason`, sticky like any removal (server/crawl.js). → the number retired
     */
    async function retireRun(source, runId, reason) {
        if (!runId) return 0;
        return await db.tx(async () => {
            const rows = await st.ofRun.all(source.key, runId);
            const t = now();
            for (const cur of rows) await markRemoved(source, cur, reason, reason, t);
            return rows.length;
        });
    }

    /**
     * A crawled page's 304 says the page still shows what its last good read (`runId`) saw: those items count as seen at
     * `at` (server/crawl.js; a page's items are its own). A feed's 304 goes by the endpoint's listing instead (seenListed).
     */
    async function seenAgain(source, runId, at) {
        if (!runId) return 0;
        const r = await st.seenAgain.run(at, source.key, runId, at);
        return r && r.changes != null ? r.changes : 0;
    }

    /**
     * The live items endpoint `url` listed at a good parse (`ids`, from ingest's ctx.members) become its listing in
     * endpoint_items; only the rows that changed are written. Inside the parse's transaction. An item has one last run, and
     * two feeds of a source can list the same job: the listing is per endpoint, so a 304 of either still finds it.
     */
    async function recordListed(source, url, ids) {
        const had = new Set(await st.members.all(source.key, url));
        const listed = new Set(ids);
        const gone = [...had].filter((id) => !listed.has(id));
        const added = [...listed].filter((id) => !had.has(id));
        if (gone.length) await st.membersDrop.run({ k: source.key, u: url, ids: gone });
        if (added.length) await st.membersAdd.run({ k: source.key, u: url, ids: added });
    }

    /**
     * A 304 says endpoint `url` still lists what its last good parse listed (recordListed): those items count as seen at
     * `at`, so retirement does not take them for gone. Only for a source that retires; the others keep the parse's time.
     */
    async function seenListed(source, url, at) {
        const r = await st.seenListed.run({ at, k: source.key, u: url });
        return r && r.changes != null ? r.changes : 0;
    }

    async function get(id, { revisions = false } = {}) {
        const row = await st.byId.get(id);
        if (!row) return null;
        const out = view(row);
        if (revisions) {
            out.revisions = (await st.revisions.all(id)).map(r => ({
                revision: r.revision, content_hash: r.content_hash, raw_body_hash: r.raw_body_hash, parser_version: r.parser_version,
                fetch_run_id: r.fetch_run_id, retrieved_at: new Date(r.retrieved_at).toISOString(), snapshot: JSON.parse(r.snapshot),
            }));
        }
        return out;
    }

    /** Items in change order (created, updated or removed after `after`). */
    async function list({ source = null, category = null, after = 0, limit = 100, includeRemoved = false } = {}) {
        const rows = await db.prepare(`SELECT * FROM items WHERE change_seq > @after
            AND (@source::text IS NULL OR source_key = @source) AND (@category::text IS NULL OR category = @category)
            AND (@incl = 1 OR removed_at IS NULL)
            ORDER BY change_seq LIMIT @limit`).all({ after, source, category, incl: includeRemoved ? 1 : 0, limit: limit + 1 });
        const more = rows.length > limit;
        const page = rows.slice(0, limit);
        // next_after is where to resume, also when this page is the last one (poll with it later).
        return { items: page.map(view), next_after: page.length ? page[page.length - 1].change_seq : after, more };
    }

    return { ingest, remove, retireUnseen, retireRun, seenAgain, recordListed, seenListed, get, list, view, indexDocument, contentHash };
}

module.exports = { createItems, contentHash, STAFF_GROUPS, SEEN_STEP_MS, RETIRE_BASELINE, RETIRE_BATCH };
