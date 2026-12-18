-- 0007_device_profile_binding.sql — device/profile binding + pairing code
-- quarantine (plan task 4.8, ADR-021 pairing contract).
-- Sources: docs/knowledge/06-Backend/"User Data and Sync.md" («Контракт
-- /v1/pairing/*»); owner decision 2026-12-18 (п.6: the device token is
-- bound to the approved profile SERVER-SIDE).
--
-- Rationale:
-- - devices.profile_id: a device token is bound to the profile approved at
--   pairing time; sync auth resolves the profile from the device row, never
--   from the request body (п.6 scope: sync-subset + self-revocation, profile
--   hard-bound server-side at approve). Nullable: a device created outside
--   the pairing flow (none exists yet; the column is forward-compatible).
-- - device_pairings.code_quarantined_until: a released code (expired /
--   cancelled / approved) cannot be re-issued until this instant (spec
--   pairing rule 1: 900s quarantine). NO separate quarantine table: the
--   availability check is an explicit SELECT on this column; the partial
--   unique index on pending codes (0002) covers status='pending' only, so
--   released codes are invisible to it and need this marker. Filled by the
--   pairing service when a pairing leaves 'pending' (tasks 4/6).

ALTER TABLE devices ADD COLUMN profile_id uuid;
ALTER TABLE device_pairings ADD COLUMN code_quarantined_until timestamptz;
