-- phase: expand
-- The 7-day lag pass (server/lag.js) selects items by first_seen_at itself. rid order does not follow it: first_seen_at is
-- stamped when a fetch finishes, before parse and commit, and concurrent sources commit out of stamp order.
CREATE INDEX IF NOT EXISTS idx_items_first_seen ON items (first_seen_at);
