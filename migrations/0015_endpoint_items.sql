-- phase: expand
-- What each endpoint of a retiring source listed at its last good parse (server/ingest.js, server/items.js). A 304 says the
-- endpoint still lists what it listed then, so the 304 refreshes exactly those items. An item has only one last run, and two
-- feeds can list the same job, so going by the run alone would miss it. One row per source, endpoint and item, rewritten
-- (only the rows that changed) by every good parse of an endpoint of a source with retire_after_sec.
CREATE TABLE IF NOT EXISTS endpoint_items (
    source_key   text COLLATE "C" NOT NULL,
    endpoint_url text COLLATE "C" NOT NULL,
    item_id      text COLLATE "C" NOT NULL,
    PRIMARY KEY (source_key, endpoint_url, item_id)
);

-- The parse those rows come from, and whether it listed everything the endpoint shows (false when the source's max_items
-- cut it short). A 304 vouches for the listing only when members_run_id is the endpoint's last good parse and it was complete.
ALTER TABLE endpoint_state ADD COLUMN IF NOT EXISTS members_run_id text COLLATE "C";
ALTER TABLE endpoint_state ADD COLUMN IF NOT EXISTS members_complete boolean NOT NULL DEFAULT false;
