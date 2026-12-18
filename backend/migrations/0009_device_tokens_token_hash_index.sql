-- 0009_device_tokens_token_hash_index.sql — index for the device-token
-- authentication lookup (task 4.8 PR #61 review finding, Greptile P2 +
-- CodeRabbit Minor; ADR-021 device token auth).
--
-- Rationale:
-- - DeviceRegistry.VerifyToken runs `WHERE dt.token_hash = $1` on EVERY
--   device-authenticated request (push, pull, bootstrap, state, events,
--   device revoke), and WatchToken runs the same lookup for revocation
--   watching. 0002 provides only the device_tokens primary key and an
--   index on device_id, so every one of those requests degrades to a
--   sequential scan of the global token table (including revoked tokens)
--   — the scan cost grows with the fleet, and pull/state carry no rate
--   limit by design. This index restores an index lookup for both callers.
-- - Deliberately NOT unique: the test fixtures insert duplicate token_hash
--   values on purpose (privacy_test.go, devices_test.go), and production
--   hashes are CSPRNG-derived, so uniqueness adds nothing the lookup needs.
--   A future data-integrity task may revisit a unique constraint together
--   with the fixture cleanup (separate concern).

CREATE INDEX device_tokens_token_hash ON device_tokens (token_hash);