-- 0008_device_pairings_user_code_index.sql — index for the pairing code
-- quarantine lookup (task 4.8 whole-branch review finding; ADR-021 pairing
-- contract, spec pairing rule 1).
--
-- Rationale:
-- - The quarantine availability gate (PairingService.codeQuarantined) runs
--   `WHERE user_code = $1 AND code_quarantined_until > $2` on every
--   /v1/pairing/start attempt (up to the retry budget). The only index on
--   user_code is the 0002 partial unique index (WHERE status = 'pending');
--   it cannot serve this query because the gate carries no status predicate,
--   so without a dedicated index the check degrades to a sequential scan.
-- - /v1/pairing/start is unauthenticated and self-amplifying (each attempt
--   inserts a permanent device_pairings row with no retention path yet), so
--   a sequential scan here is a cheap DoS amplifier: the table grows and
--   Start itself slows down. This index restores an index lookup.
-- - Composite (user_code, code_quarantined_until) so the equality filter and
--   the range filter are both served from the index.
--
-- Follow-up (separate task): retention/cleanup for terminal device_pairings
-- rows, so the table (and this index) stop growing unboundedly.

CREATE INDEX device_pairings_user_code
    ON device_pairings (user_code, code_quarantined_until);
