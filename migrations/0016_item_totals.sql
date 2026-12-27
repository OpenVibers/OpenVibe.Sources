-- phase: expand
-- No backfill at migration/boot. Only the periodic reconciliation scans items.
CREATE TABLE item_totals (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    current_n bigint NOT NULL DEFAULT 0,
    removed_n bigint NOT NULL DEFAULT 0,
    counted_at bigint
);
INSERT INTO item_totals DEFAULT VALUES;

-- Append in the item's own transaction: writers never lock the singleton.
-- There is deliberately no sequence/watermark: a transaction that commits late
-- must not be mistaken for one the folder has already counted.
CREATE TABLE item_total_deltas (
    current_delta integer NOT NULL,
    removed_delta integer NOT NULL
);

CREATE FUNCTION record_item_total_delta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO item_total_deltas VALUES
            ((NEW.removed_at IS NULL)::integer, (NEW.removed_at IS NOT NULL)::integer);
    ELSIF TG_OP = 'DELETE' THEN
        INSERT INTO item_total_deltas VALUES
            (-(OLD.removed_at IS NULL)::integer, -(OLD.removed_at IS NOT NULL)::integer);
    ELSE
        INSERT INTO item_total_deltas VALUES
            ((NEW.removed_at IS NULL)::integer - (OLD.removed_at IS NULL)::integer,
             (NEW.removed_at IS NOT NULL)::integer - (OLD.removed_at IS NOT NULL)::integer);
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER item_totals_insert AFTER INSERT ON items
    FOR EACH ROW EXECUTE FUNCTION record_item_total_delta();
CREATE TRIGGER item_totals_delete AFTER DELETE ON items
    FOR EACH ROW EXECUTE FUNCTION record_item_total_delta();
-- Re-fetch/content changes (including a removed timestamp changed to another
-- non-null timestamp) have no count delta and never write this table.
CREATE TRIGGER item_totals_status AFTER UPDATE OF removed_at ON items
    FOR EACH ROW WHEN ((OLD.removed_at IS NULL) IS DISTINCT FROM (NEW.removed_at IS NULL))
    EXECUTE FUNCTION record_item_total_delta();
