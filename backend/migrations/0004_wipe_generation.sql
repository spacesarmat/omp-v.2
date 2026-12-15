-- 0004_wipe_generation.sql — per-account wipe generation counter (plan
-- follow-up to task 4.4, ADR-029).
-- Sources: docs/knowledge/06-Backend/"User Data and Sync.md" (wipe contract
-- + residual-window open question); ADR-017 §3 (sync contract, amended by
-- ADR-029); owner decision 2026-12-15.
-- Rationale: a privacy wipe resets sync_seq to (0,0), but post-wipe pushes
-- from other devices climb last_seq back up. Without a generation marker a
-- stale device cursor can exceed last_seq before its next pull and slip
-- past the cursor gate silently (residual window, CodeRabbit PR #46 Major).
-- Semantics: wipe_generation is monotonic per account and is raised ONLY by
-- a real wipe (WipeUserData changes state); an idempotent repeat wipe does
-- not bump it. Clients carry the last generation they observed (push body /
-- pull query); any mismatch with the server value -> FULL_RESYNC_REQUIRED
-- (409), which routes the client through bootstrap. Old clients that send
-- no generation are treated as 0: unchanged behavior until the first wipe,
-- full-resync signal after it.

ALTER TABLE sync_seq ADD COLUMN wipe_generation bigint NOT NULL DEFAULT 0;