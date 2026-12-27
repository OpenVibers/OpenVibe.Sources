# Item totals

`sources_items{state="current"|"removed"}` and readiness `items` use the
same kept counts. Until the initial daily repair, readiness answers `null`
and metrics omit the samples; an empty **known** table answers two zeros.

Migration 0016 creates the small baseline and append-only deltas; it does
not scan historical items. PostgreSQL triggers record only actual inserts,
deletes and transitions across the removed/current boundary in the same
transaction as each item. An unchanged re-fetch, a new revision, a repeated
removal, or a rolled-back write does not add a count. The writers never
update a shared counter row.

The worker's maintenance timer starts after one minute, folds pending deltas
once a minute and counts the real table once per 24 hours, including an initial
baseline. A persisted last-counted timestamp survives restarts. The repair
logs numerical drift (or an unknown previous baseline) after commit. A fold
or repair serializes only with another maintenance pass, not with ingestion.
Both the table scan and drain use one statement snapshot; deltas from writers
that commit later are left for the next fold. Readiness and metrics similarly
read the baseline and pending deltas in one statement. Worker-off drills
and test boots do not arm this timer; the tests explicitly run the job.
Existing items, revisions and provenance are unchanged.

The two source-registry guards need only the presence of an item, not the
count: they use an indexed EXISTS even before the baseline is known.
There are no recurring full counts of `item_revisions` or `github_stars`
in the serving code at this head.
