-- 0005_profile_cascade.sql — rule 16 profile-delete cascade marker (plan 4, task 4.5).
-- On profile deletion the server tombstones every LIVE row of the tombstone-
-- capable tables owned by the profile and stamps cascade_deleted_by with the
-- deleted profile's id, so a later profile revival can resurrect exactly
-- those rows (spec rule 16) and no earlier individual deletions.
-- progress/history are purged physically (no tombstones - rule 16 exception).
-- Wire exposure of the marker and the revival cascade are a follow-up task;
-- the column is created now because the spec mandates the marker at delete time.
-- Client reference: modules/userdata/src/sync/simServer.testutil.ts
-- CASCADE_ENTITIES (watchlist, favorites, ratings, prefs, lists, listItems).
ALTER TABLE user_watchlist  ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_favorites  ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_ratings    ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_lists      ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_list_items ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_prefs      ADD COLUMN cascade_deleted_by uuid;
