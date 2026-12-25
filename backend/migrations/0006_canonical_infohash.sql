-- 0006_canonical_infohash.sql — canonical lowercase infohash + legacy merge
-- (plan task 4.6 review round, CodeRabbit PR #52 CR1; owner decision
-- 2026-12-16).
--
-- Before task 4.6 the sync server accepted arbitrary string keys, so a
-- direct-API write could store an UPPER-CASE infohash next to the canonical
-- lowercase one for the same torrent (the shipped clients always normalize,
-- task 2.6, and the 4.6 server lowercases and merges). Since 4.6 the server
-- rejects any non-canonical key, so those legacy rows are unreachable by
-- key; this migration consolidates them: every hash becomes lowercase and
-- duplicate groups merge deterministically.
--
-- Merge rule (deterministic, documented in the plan follow-up register):
-- within each (account_id, lower(infohash)) group the survivor is the
-- canonical lowercase row; if none, the lowest seq (first write). Loser rows
-- are DELETED (they are data-repair artifacts, not user tombstones). Their
-- media links are consolidated with the survivor's: per link identity the
-- keeper is live over tombstoned, preferred over non-preferred, then the
-- lowest seq (seq is unique per account, so the order is total). The merge
-- uses delete-then-insert through a temp table because an in-place UPDATE of
-- the child key cannot resolve a PK collision with an existing survivor-side
-- row. Links consolidated under a TOMBSTONED survivor are tombstoned too -
-- a link cannot outlive its torrent (4.6 parent-liveness rule); step 6b
-- extends the same rule to EVERY live link under a deleted torrent,
-- singleton groups included (the base upsert had no parent check or
-- cascade). The (account_id, infohash) FK is immediate and cannot survive an
-- in-place parent-key change: it is dropped for the duration and re-added at
-- the end (the re-add re-validates every row).
--
-- Limitations (accepted, see the plan follow-up register):
-- - The repair changes rows WITHOUT allocating new seqs and does NOT touch
--   wipe_generation/retained_seq, so a device already at last_seq is NOT
--   forced to reconcile: normal pulls never re-deliver the repaired state
--   and nothing triggers a FULL_RESYNC for it. Affected devices converge
--   only at their next bootstrap or a FULL_RESYNC_REQUIRED (itself raised
--   only on cursor loss or a generation mismatch); forcing the affected
--   accounts through bootstrap (e.g. a wipe_generation bump) is an open
--   rollout-policy decision, not implemented here. Because clients
--   normalize hashes (task 2.6) the canonical entity already lives under
--   the same client key, so the common case needs no client repair.
-- - No deletion_audit rows are written: this is a deploy-time data repair
--   of server-side anomalies, not a user-initiated deletion (the audit
--   contract covers committed deletions through the sync API).
--
-- Deployment: the repo has no automated migration runner (the test harness
-- applies backend/migrations in sorted filename order). Apply this
-- migration AFTER stopping any pre-4.6 server and BEFORE starting the 4.6
-- binary: a still-running pre-4.6 server could write new non-canonical keys
-- (direct API) after the repair.
--
-- The statements are a no-op on clean data and safe to re-run.

BEGIN;

-- Drop the immediate FK for the duration of the repair (re-added at the end).
ALTER TABLE torrent_media_links
  DROP CONSTRAINT IF EXISTS torrent_media_links_account_id_infohash_fkey;

-- 1) Compute the keeper row per link identity for every merged group
--    (all member torrents + their links). Keeper: live over tombstoned,
--    preferred over non-preferred, then the lowest seq.
CREATE TEMP TABLE _mig0006_keepers ON COMMIT DROP AS
WITH grp AS (
    SELECT account_id,
           lower(infohash) AS canon,
           (array_agg(infohash ORDER BY (infohash = lower(infohash)) DESC, seq))[1] AS survivor
    FROM torrents
    GROUP BY account_id, lower(infohash)
    HAVING count(*) > 1
),
members AS (
    SELECT g.survivor, l.account_id, l.media_type, l.tmdb_id, l.season, l.episode,
           l.file_index, l.preferred, l.added_at, l.deleted, l.seq
    FROM grp g
    JOIN torrents t
      ON t.account_id = g.account_id AND lower(t.infohash) = g.canon
    JOIN torrent_media_links l
      ON l.account_id = t.account_id AND l.infohash = t.infohash
)
SELECT DISTINCT ON (account_id, survivor, media_type, tmdb_id, season, episode)
       account_id, survivor, media_type, tmdb_id, season, episode,
       file_index, preferred, added_at, deleted, seq
FROM members
ORDER BY account_id, survivor, media_type, tmdb_id, season, episode,
         deleted ASC, preferred DESC, seq ASC;

-- 2) Delete every link of every merged-group member (the keepers are staged
--    in the temp table; separate statements so the deletes are committed to
--    the snapshot before the inserts run).
--    Shape note (owner-approved 2026-12-25, ADR-034): DELETE ... USING (CTE)
--    is refused by pgrust v0.4-beta's Gravity engine ("a write target without
--    a single producer chain"); the group set is an EXISTS subquery instead.
--    Rewritten shapes verified equivalent on PostgreSQL 18 and pgrust v0.4-beta.
DELETE FROM torrent_media_links l
WHERE EXISTS (
  SELECT 1 FROM torrents t
  JOIN (SELECT account_id, lower(infohash) AS canon
        FROM torrents
        GROUP BY account_id, lower(infohash)
        HAVING count(*) > 1) g
    ON t.account_id = g.account_id AND lower(t.infohash) = g.canon
  WHERE t.account_id = l.account_id AND t.infohash = l.infohash
);

-- 3) Re-insert the keepers under the survivor hash.
INSERT INTO torrent_media_links
    (account_id, infohash, media_type, tmdb_id, season, episode,
     file_index, preferred, added_at, deleted, seq)
SELECT account_id, survivor, media_type, tmdb_id, season, episode,
       file_index, preferred, added_at, deleted, seq
FROM _mig0006_keepers;

-- 4) Tombstone the consolidated links under a TOMBSTONED survivor: a link
--    cannot outlive its torrent (4.6 parent-liveness). Scoped to merged
--    groups; runs BEFORE the losers are deleted (the survivor row is still
--    present either way, the scoping keeps unrelated data untouched).
--    Shape note: UPDATE ... FROM (CTE) is refused by pgrust v0.4-beta
--    Gravity; the tombstoned-survivor set is a row-IN subquery instead.
UPDATE torrent_media_links l
SET deleted = true
WHERE (l.account_id, l.infohash) IN (
  SELECT t.account_id, t.infohash
  FROM torrents t
  JOIN (SELECT account_id,
               (array_agg(infohash ORDER BY (infohash = lower(infohash)) DESC, seq))[1] AS survivor
        FROM torrents
        GROUP BY account_id, lower(infohash)
        HAVING count(*) > 1) d
    ON t.account_id = d.account_id AND t.infohash = d.survivor
  WHERE t.deleted = true
) AND l.deleted = false;

-- 5) Delete the loser torrent rows (their links were consolidated in steps
--    1-3). Shape note: EXISTS form per step 2's note (pgrust Gravity).
DELETE FROM torrents t
WHERE EXISTS (
  SELECT 1
  FROM (SELECT t2.account_id, lower(t2.infohash) AS canon,
               (array_agg(t2.infohash ORDER BY (t2.infohash = lower(t2.infohash)) DESC, t2.seq))[1] AS survivor
        FROM torrents t2
        GROUP BY t2.account_id, lower(t2.infohash)
        HAVING count(*) > 1) g
  WHERE g.account_id = t.account_id AND g.canon = lower(t.infohash) AND t.infohash <> g.survivor
);

-- 6) Rename the remaining non-canonical hashes (solo rows and uppercase
--    survivors) to lowercase. The FK is dropped, so either order works;
--    collisions are impossible: each group now holds exactly one torrent
--    row, and a lowercase link/torrent row for the target key could not
--    have existed while the FK held.
UPDATE torrent_media_links SET infohash = lower(infohash) WHERE infohash <> lower(infohash);
UPDATE torrents            SET infohash = lower(infohash) WHERE infohash <> lower(infohash);

-- 6b) Tombstone EVERY live link whose parent torrent is deleted, including
--     SINGLETON groups (CodeRabbit PR #52 round 2): a link cannot outlive
--     its torrent (4.6 parent-liveness). Step 4 covers duplicate-group
--     survivors only; the base upsert had no parent check or cascade, so a
--     cross-device ordering (a link write queued before the delete, pushed
--     after it) could leave a live link under a solo deleted torrent, and
--     bootstrap would then deliver it as live. Runs after the rename, so
--     both keys are lowercase and the join is exact; a no-op for links step
--     4 already tombstoned and for links of live torrents. Shape note:
--     EXISTS form per step 2's note (pgrust Gravity).
UPDATE torrent_media_links l
SET deleted = true
WHERE EXISTS (
  SELECT 1 FROM torrents t
  WHERE t.account_id = l.account_id
    AND t.infohash   = l.infohash
    AND t.deleted    = true
    AND l.deleted    = false
);

-- 7) Re-add the FK (validates every row; exactly one constraint, the
--    original auto-generated name).
ALTER TABLE torrent_media_links
  ADD CONSTRAINT torrent_media_links_account_id_infohash_fkey
  FOREIGN KEY (account_id, infohash) REFERENCES torrents (account_id, infohash);

COMMIT;