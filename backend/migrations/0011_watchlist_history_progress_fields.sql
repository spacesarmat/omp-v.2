-- 0011_watchlist_history_progress_fields.sql - ADR-039 fields (approved 2026-12-30).
-- Additive only: watchlist status/updatedAt, history deleted/deviceName,
-- progress deleted. No deleted_at column: retention reads deletion_audit.
ALTER TABLE user_watchlist ADD COLUMN status text NOT NULL DEFAULT 'added';
ALTER TABLE user_watchlist ADD CONSTRAINT user_watchlist_status_check
    CHECK (status IN ('added', 'watching', 'watched'));
ALTER TABLE user_watchlist ADD COLUMN updated_at timestamptz;
UPDATE user_watchlist SET updated_at = added_at WHERE updated_at IS NULL;
ALTER TABLE user_watchlist ALTER COLUMN updated_at SET NOT NULL;
ALTER TABLE user_watchlist ALTER COLUMN updated_at SET DEFAULT now();

ALTER TABLE user_history ADD COLUMN deleted boolean NOT NULL DEFAULT false;
ALTER TABLE user_history ADD COLUMN device_name text;
ALTER TABLE user_history ADD CONSTRAINT user_history_device_name_check
    CHECK (device_name IS NULL OR char_length(device_name) BETWEEN 1 AND 100);

ALTER TABLE user_progress ADD COLUMN deleted boolean NOT NULL DEFAULT false;

CREATE INDEX deletion_audit_account_entity_seq
    ON deletion_audit (account_id, entity, seq);
