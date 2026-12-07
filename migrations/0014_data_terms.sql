-- phase: expand
-- The terms watch (server/terms.js, 2026-12-07): what each terms page in openvibe-sdk/data-rights says about using its data, read once a week, so a
-- change is noticed. One row per source: the sentences last read, when they changed and what was added and removed.
CREATE TABLE IF NOT EXISTS data_terms (
    id          text COLLATE "C" PRIMARY KEY,   -- the source's id in openvibe-sdk/data-rights
    url         text NOT NULL,
    hash        text COLLATE "C",               -- of the set of sentences; NULL until the page was read once
    sentences   jsonb,
    first_at    bigint,
    read_at     bigint,                         -- the last time the page could be read
    tried_at    bigint NOT NULL,
    changed_at  bigint,
    change      jsonb,                          -- { added: [...], removed: [...] } of the last change
    error       text                            -- why the last try could not read it; NULL after a good one
);
