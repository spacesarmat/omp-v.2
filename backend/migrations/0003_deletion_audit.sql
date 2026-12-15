-- 0003_deletion_audit.sql — durable deletion audit (plan 4, task 4.4).
-- Sources: spec docs/knowledge/06-Backend/"User Data and Sync.md"
-- (Retention и privacy; DeletionAuditEntry contract).
-- Append-only log of committed deletions: push tombstones carry the wire
-- entity name + the tombstone seq; account wipes (DELETE /v1/userdata)
-- carry entity 'userdata' + the last_seq horizon at wipe time. Rows are
-- written INSIDE the same transaction as the deletion they describe -
-- either both commit or neither does (task 4.4 closes the post-commit
-- flush gap). PRIVACY RULE: rows carry account/entity/seq/timestamp ONLY
-- - never personal data (no entity keys, no payloads, no device ids).

CREATE TABLE deletion_audit (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id uuid        NOT NULL,
    entity     text        NOT NULL,
    seq        bigint      NOT NULL,
    at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deletion_audit_account ON deletion_audit (account_id);