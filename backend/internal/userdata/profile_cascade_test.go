package userdata

// Profile delete cascade (spec rule 16; plan task 4.5, task 4): committing a
// profile deletion tombstones every LIVE row the profile owns in the
// tombstone-capable tables (watchlist, favorites, ratings, prefs, lists and
// the items of ALL of the profile's lists - including lists deleted earlier,
// whose live items must not escape the cascade) and stamps cascade_deleted_by
// with the deleted profile's id (migration 0005), so a later profile revival
// resurrects exactly those rows - and no earlier individual deletions.
// progress/history are physically purged (existing behavior, pinned by
// TestProfileDeletionWipesProgressHistory). The client reference contract is
// the sim server's CASCADE_ENTITIES (modules/userdata/src/sync/simServer.
// testutil.ts). The revival cascade (spec rule 16 / ADR-020 rule 13,
// CodeRabbit PR #51) is implemented and tested below; the wire exposure of
// the marker stays a registered follow-up.

import (
	"context"
	"fmt"
	"sort"
	"testing"

	"github.com/google/uuid"
)

// mkProfileDeleteOp builds the profile delete push op in the shipped-client
// shape (mirrors TestProfileDeletionWipesProgressHistory: the client sends
// its own stale dataEpoch with the delete; data_epoch/progress_history_wiped
// are server-owned and never replaced by the upsert).
func mkProfileDeleteOp(profile uuid.UUID) PushOp {
	return PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Deleted:   ptr(true),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "dataEpoch": "1",
		},
	}
}

// cascadeSeed is the shared seed state of the cascade tests.
type cascadeSeed struct {
	profile uuid.UUID // the doomed profile (deleted by the test)
	sibling uuid.UUID // a second LIVE profile owning a watchlist row with the
	// SAME media key as the doomed profile's row: a cascade UPDATE missing
	// profile_id from its scope would tombstone it (isolation pin)
	listID uuid.UUID // the doomed profile's seeded list (2 live items)
	preSeq int64     // sync_seq.last_seq right before the delete push: every
	// cascade revision must be a fresh seq above it
}

// seedCascadeData seeds one adult profile with LIVE rows in every
// tombstone-capable table - watchlist/favorites/ratings/prefs via push ops,
// lists/list_items via direct SQL with valid seqs from the production
// allocator (user_list_items owns no profile_id: the items follow their
// parent list) - plus progress/history rows that the delete privacy-purges.
func seedCascadeData(t *testing.T, svc *Service, account uuid.UUID) cascadeSeed {
	t.Helper()
	ctx := context.Background()

	// The doomed profile (valid full-field create).
	_, profile := seedProfile(t, svc, account, nil)

	// The sibling live profile (name must differ: profiles_name_unique).
	sibOp := mkProfileOp(map[string]any{
		"name": "Sibling", "kind": "adult", "familyVisible": true,
	})
	if r := pushOne(t, svc, account, sibOp); r.Status != "applied" {
		t.Fatalf("sibling profile seed = %+v, want applied", r)
	}
	sibling := uuid.MustParse(sibOp.EntityKey)

	ops := []PushOp{
		// progress/history: privacy-purged on delete (no tombstones).
		{
			OpID:      uuid.NewString(),
			Entity:    "progress",
			EntityKey: composite(profile.String(), "movie", 550, 0, 0),
			Fields: map[string]any{
				"positionMs": float64(5000), "durationMs": float64(60000),
				"completed": false,
			},
			ProfileDataEpoch: ptr("1"),
		},
		{
			OpID:      uuid.NewString(),
			Entity:    "history",
			EntityKey: newUUID().String(),
			Fields: map[string]any{
				"profileId":  profile.String(),
				"mediaType":  "movie",
				"tmdbId":     float64(550),
				"season":     float64(0),
				"episode":    float64(0),
				"positionMs": float64(1000),
				"durationMs": float64(60000),
				"completed":  false,
				"startedAt":  float64(1),
			},
			ProfileDataEpoch: ptr("1"),
		},
		// The doomed profile's live watchlist rows.
		mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 550), 550, 1000),
		mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 155), 155, 1001),
		// The sibling's watchlist row with the SAME media key (isolation).
		mkWatchlistOp(uuid.NewString(), watchlistKey(sibling, 550), 550, 1002),
		// favorites / ratings / prefs.
		{
			OpID:      uuid.NewString(),
			Entity:    "favorites",
			EntityKey: composite(profile.String(), "movie", 550),
			Fields: map[string]any{
				"profileId": profile.String(), "mediaType": "movie",
				"tmdbId": float64(550), "addedAt": float64(1003),
			},
		},
		{
			OpID:      uuid.NewString(),
			Entity:    "ratings",
			EntityKey: composite(profile.String(), "movie", 550),
			Fields: map[string]any{
				"profileId": profile.String(), "mediaType": "movie",
				"tmdbId": float64(550), "value": float64(9),
			},
		},
		{
			OpID:      uuid.NewString(),
			Entity:    "prefs",
			EntityKey: composite(profile.String(), "theme"),
			Fields:    map[string]any{"value": map[string]any{"mode": "dark"}},
		},
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatalf("seed push: %v", err)
	}
	for i, r := range resp.Results {
		if r.Status != "applied" {
			t.Fatalf("seed op %d (%s) = %+v, want applied", i, ops[i].Entity, r)
		}
	}

	listID := seedListAndItems(t, account, profile)

	preSeq, err := svc.CurrentSeq(ctx, account)
	if err != nil {
		t.Fatalf("current seq: %v", err)
	}
	return cascadeSeed{profile: profile, sibling: sibling, listID: listID, preSeq: preSeq}
}

// seedListAndItems seeds one list and two live items for the profile via
// direct SQL (the brief's seeding path): seqs come from the production
// allocator (nextSeqInTx), so they are valid and monotonic.
func seedListAndItems(t *testing.T, account, profile uuid.UUID) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	listID := newUUID()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin seed tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	seq, err := nextSeqInTx(ctx, tx, account)
	if err != nil {
		t.Fatalf("list seq: %v", err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO user_lists (account_id, list_id, profile_id, name, created_at, deleted, seq)
		 VALUES ($1, $2, $3, 'Wishlist', now(), false, $4)`,
		account, listID, profile, seq); err != nil {
		t.Fatalf("seed list: %v", err)
	}
	for _, tmdbID := range []int{550, 155} {
		seq, err := nextSeqInTx(ctx, tx, account)
		if err != nil {
			t.Fatalf("item seq: %v", err)
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO user_list_items (account_id, list_id, media_type, tmdb_id, added_at, deleted, seq)
			 VALUES ($1, $2, 'movie', $3, now(), false, $4)`,
			account, listID, tmdbID, seq); err != nil {
			t.Fatalf("seed list item: %v", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit seed tx: %v", err)
	}
	return listID
}

// cascadeRowState is one row's observable cascade state. The marker is
// rendered as text ("" = SQL NULL) so a missing stamp fails as a value
// mismatch instead of a scan error.
type cascadeRowState struct {
	seq     int64
	deleted bool
	marker  string
}

// selectCascadeRows reads rows of one cascade table (COALESCE renders a NULL
// marker as "").
func selectCascadeRows(t *testing.T, table, whereSQL string, args ...any) []cascadeRowState {
	t.Helper()
	rows, err := testPool.Query(context.Background(), fmt.Sprintf(
		`SELECT seq, deleted, COALESCE(cascade_deleted_by::text, '')
		 FROM %s WHERE %s`, table, whereSQL), args...)
	if err != nil {
		t.Fatalf("query %s: %v", table, err)
	}
	defer rows.Close()
	var out []cascadeRowState
	for rows.Next() {
		var r cascadeRowState
		if err := rows.Scan(&r.seq, &r.deleted, &r.marker); err != nil {
			t.Fatalf("scan %s: %v", table, err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows %s: %v", table, err)
	}
	return out
}

// assertCascadeTombstoned pins the cascade contract for every selected row:
// deleted = true, cascade_deleted_by = the deleted profile, and a fresh seq
// above the pre-delete high-water mark (pull delivers each tombstone).
func assertCascadeTombstoned(t *testing.T, what string, rows []cascadeRowState, profile uuid.UUID, preSeq int64) {
	t.Helper()
	if len(rows) == 0 {
		t.Fatalf("%s: no rows found", what)
	}
	for _, r := range rows {
		if !r.deleted {
			t.Fatalf("%s: row seq %d deleted = false, want true (cascade missed it)", what, r.seq)
		}
		if r.marker != profile.String() {
			t.Fatalf("%s: row seq %d cascade_deleted_by = %q, want %s", what, r.seq, r.marker, profile)
		}
		if r.seq <= preSeq {
			t.Fatalf("%s: row seq %d <= pre-delete seq %d, want a fresh revision", what, r.seq, preSeq)
		}
	}
}

// countProfileRows counts the account's rows of a profile-scoped table.
func countProfileRows(t *testing.T, table string, account, profile uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		"SELECT count(*) FROM "+table+" WHERE account_id = $1 AND profile_id = $2",
		account, profile).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// TestProfileDeleteCascadesTombstones: the delete op tombstones every live
// row of every tombstone-capable table the profile owns (deleted = true,
// cascade_deleted_by = profile, fresh seqs), while progress/history are
// privacy-purged (rows GONE, not tombstoned). A sibling profile's row with
// the SAME media key stays live: the cascade never escapes the profile.
func TestProfileDeleteCascadesTombstones(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	del := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile))
	if del.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", del)
	}
	if del.Seq <= seed.preSeq {
		t.Fatalf("profile delete seq = %d, want > %d", del.Seq, seed.preSeq)
	}

	// Privacy purge (existing behavior): progress/history rows are GONE.
	if n := countProfileRows(t, "user_progress", account, seed.profile); n != 0 {
		t.Fatalf("user_progress rows after delete = %d, want 0 (wiped)", n)
	}
	if n := countProfileRows(t, "user_history", account, seed.profile); n != 0 {
		t.Fatalf("user_history rows after delete = %d, want 0 (wiped)", n)
	}

	// Cascade: every live row of every tombstone-capable table is tombstoned,
	// stamped with the deleted profile's id, at a fresh seq.
	assertCascadeTombstoned(t, "user_watchlist",
		selectCascadeRows(t, "user_watchlist",
			"account_id = $1 AND profile_id = $2", account, seed.profile),
		seed.profile, seed.preSeq)
	assertCascadeTombstoned(t, "user_favorites",
		selectCascadeRows(t, "user_favorites",
			"account_id = $1 AND profile_id = $2", account, seed.profile),
		seed.profile, seed.preSeq)
	assertCascadeTombstoned(t, "user_ratings",
		selectCascadeRows(t, "user_ratings",
			"account_id = $1 AND profile_id = $2", account, seed.profile),
		seed.profile, seed.preSeq)
	assertCascadeTombstoned(t, "user_prefs",
		selectCascadeRows(t, "user_prefs",
			"account_id = $1 AND profile_id = $2", account, seed.profile),
		seed.profile, seed.preSeq)
	assertCascadeTombstoned(t, "user_lists",
		selectCascadeRows(t, "user_lists",
			"account_id = $1 AND profile_id = $2", account, seed.profile),
		seed.profile, seed.preSeq)
	assertCascadeTombstoned(t, "user_list_items",
		selectCascadeRows(t, "user_list_items",
			"account_id = $1 AND list_id = $2", account, seed.listID),
		seed.profile, seed.preSeq)

	// Isolation: the sibling profile's watchlist row with the SAME media key
	// stays live and unmarked.
	sib := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.sibling, 550)
	if len(sib) != 1 {
		t.Fatalf("sibling watchlist rows = %d, want 1", len(sib))
	}
	if sib[0].deleted || sib[0].marker != "" {
		t.Fatalf("sibling watchlist row = %+v, want live and unmarked (cascade isolation)", sib[0])
	}
}

// TestProfileDeleteCascadePullDeliversTombstones: after the delete, a pull
// from a cursor before the delete delivers deleted=true changes for every
// cascade row at fresh seqs (> cursor); the purged entities deliver nothing.
func TestProfileDeleteCascadePullDeliversTombstones(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	if r := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile)); r.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", r)
	}

	pull, err := svc.Pull(ctx, account, 0, MaxPushOps, 0)
	if err != nil {
		t.Fatalf("pull: %v", err)
	}
	deletedAfter := map[string]int{}
	for _, ch := range pull.Changes {
		if ch.Entity == "progress" || ch.Entity == "history" {
			t.Fatalf("pull delivered purged %s change (seq %d)", ch.Entity, ch.Seq)
		}
		if ch.Deleted && ch.Seq > seed.preSeq {
			deletedAfter[ch.Entity]++
		}
	}
	// watchlist: the doomed profile's 2 rows (the sibling's row stays live);
	// listItems: the seeded list's 2 items (ownership follows the list).
	want := map[string]int{
		"profile": 1, "watchlist": 2, "favorites": 1, "ratings": 1,
		"prefs": 1, "lists": 1, "listItems": 2,
	}
	for entity, n := range want {
		if got := deletedAfter[entity]; got != n {
			t.Fatalf("deleted %s changes delivered after the delete = %d, want %d (changes: %+v)",
				entity, got, n, pull.Changes)
		}
	}
}

// TestProfileDeleteCascadeSkipsAlreadyTombstoned: a watchlist row tombstoned
// BEFORE the profile delete keeps its own seq and cascade_deleted_by = NULL -
// the cascade only touches live rows, so a later revival resurrects the
// cascade rows and never this earlier individual deletion.
func TestProfileDeleteCascadeSkipsAlreadyTombstoned(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// The seq of the doomed profile's watchlist row 550 as of now (its add).
	var wlSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $3`,
		account, seed.profile, 550).Scan(&wlSeq); err != nil {
		t.Fatal(err)
	}

	// One watchlist row is tombstoned BEFORE the profile delete (a normal
	// individual deletion bound to the tombstone it saw).
	wlDel := mkWatchlistOp(uuid.NewString(), watchlistKey(seed.profile, 550), 550, 2000)
	wlDel.Deleted = ptr(true)
	wlDel.BaseSeq = ptr(wlSeq)
	wlRes := pushOne(t, svc, account, wlDel)
	if wlRes.Status != "applied" {
		t.Fatalf("watchlist delete = %+v, want applied", wlRes)
	}

	if r := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile)); r.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", r)
	}

	// The already-tombstoned row keeps its deletion seq and NO marker.
	old := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 550)
	if len(old) != 1 {
		t.Fatalf("tombstoned watchlist rows = %d, want 1", len(old))
	}
	if !old[0].deleted || old[0].seq != wlRes.Seq {
		t.Fatalf("already-tombstoned row = %+v, want deleted at its deletion seq %d (cascade re-stamped it)",
			old[0], wlRes.Seq)
	}
	if old[0].marker != "" {
		t.Fatalf("already-tombstoned row cascade_deleted_by = %q, want NULL (cascade only touches live rows)",
			old[0].marker)
	}

	// The live row IS cascade-tombstoned (fresh seq + marker).
	assertCascadeTombstoned(t, "user_watchlist live row",
		selectCascadeRows(t, "user_watchlist",
			"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
			account, seed.profile, 155),
		seed.profile, seed.preSeq)
}

// TestProfileDeleteCascadeIdempotent: re-pushing the same delete opId hits
// the sync_ops cache and returns the cached applied result BEFORE the delete
// block - no new seqs, cascade rows unchanged, wipe/bump not re-run.
func TestProfileDeleteCascadeIdempotent(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	del := mkProfileDeleteOp(seed.profile)
	first := pushOne(t, svc, account, del)
	if first.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", first)
	}
	lastAfterDelete, err := svc.CurrentSeq(ctx, account)
	if err != nil {
		t.Fatal(err)
	}

	// Snapshot the cascade state: on replay it must not change at all.
	wlWhere := "account_id = $1 AND profile_id = $2"
	before := selectCascadeRows(t, "user_watchlist", wlWhere, account, seed.profile)
	sort.Slice(before, func(i, j int) bool { return before[i].seq < before[j].seq })

	// Re-push the SAME opId: the cached applied result comes back.
	replay := pushOne(t, svc, account, del)
	if replay.Status != "applied" || replay.Seq != first.Seq {
		t.Fatalf("replay = %+v, want cached applied seq %d", replay, first.Seq)
	}

	lastAfterReplay, err := svc.CurrentSeq(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	if lastAfterReplay != lastAfterDelete {
		t.Fatalf("last_seq after replay = %d, want %d (replay allocated no new seqs)",
			lastAfterReplay, lastAfterDelete)
	}

	after := selectCascadeRows(t, "user_watchlist", wlWhere, account, seed.profile)
	sort.Slice(after, func(i, j int) bool { return after[i].seq < after[j].seq })
	if len(before) != len(after) {
		t.Fatalf("watchlist rows after replay = %d, want %d (unchanged)", len(after), len(before))
	}
	for i := range before {
		if before[i] != after[i] {
			t.Fatalf("watchlist row %d after replay = %+v, want unchanged %+v", i, after[i], before[i])
		}
	}

	// The wipe/bump block never re-runs either: the profile epoch stays 2.
	var epoch int64
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, seed.profile).Scan(&epoch); err != nil {
		t.Fatal(err)
	}
	if epoch != 2 {
		t.Fatalf("data_epoch after replay = %d, want 2 (wipe/bump ran exactly once)", epoch)
	}
}

// TestProfileDeleteCascadeCoversItemsOfEarlierDeletedLists (Greptile PR #51
// P1 / CodeRabbit PR #51): a list deleted BEFORE its profile only tombstones
// the list row - its items stay live. The profile delete must still cascade
// over those items (they belong to the profile's data lifecycle): the cascade
// collects ALL of the profile's list ids, deleted ones included, while the
// item updates keep the deleted = false filter. The already-tombstoned list
// itself keeps its own deletion (no marker, its own seq).
func TestProfileDeleteCascadeCoversItemsOfEarlierDeletedLists(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// The profile's list is deleted BEFORE the profile (a normal individual
	// list deletion: only the list row is tombstoned, the items stay live).
	listDel := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: seed.listID.String(),
		Deleted:   ptr(true),
		Fields: map[string]any{
			"profileId": seed.profile.String(), "name": "Wishlist",
		},
	}
	listRes := pushOne(t, svc, account, listDel)
	if listRes.Status != "applied" {
		t.Fatalf("list delete = %+v, want applied", listRes)
	}

	if r := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile)); r.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", r)
	}

	// The list's items did NOT escape the cascade: tombstoned with the
	// marker at fresh seqs.
	assertCascadeTombstoned(t, "user_list_items of the earlier-deleted list",
		selectCascadeRows(t, "user_list_items",
			"account_id = $1 AND list_id = $2", account, seed.listID),
		seed.profile, seed.preSeq)

	// The list itself keeps its own earlier deletion: deleted, NO marker,
	// its own deletion seq (the cascade never re-stamps a tombstoned row).
	lists := selectCascadeRows(t, "user_lists",
		"account_id = $1 AND list_id = $2", account, seed.listID)
	if len(lists) != 1 {
		t.Fatalf("list rows = %d, want 1", len(lists))
	}
	if !lists[0].deleted {
		t.Fatal("earlier-deleted list deleted = false, want true")
	}
	if lists[0].marker != "" {
		t.Fatalf("earlier-deleted list cascade_deleted_by = %q, want NULL (cascade re-stamped it)", lists[0].marker)
	}
	if lists[0].seq != listRes.Seq {
		t.Fatalf("earlier-deleted list seq = %d, want its deletion seq %d", lists[0].seq, listRes.Seq)
	}
}

// TestProfileRevivalCascadeRestoresMarkedRows (CodeRabbit PR #51 Major;
// spec rule 16 / ADR-020 rule 13): reviving a profile resurrects EXACTLY
// the tombstone rows its deletion cascade stamped (cascade_deleted_by =
// profile) - live again at fresh seqs with the marker cleared. Earlier
// individual deletions (no marker) stay deleted; progress/history stay
// purged (rule 16 exception); the profile keeps the bumped epoch and the
// wipe marker (server-owned).
func TestProfileRevivalCascadeRestoresMarkedRows(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// One watchlist row is tombstoned BEFORE the profile delete (an earlier
	// individual deletion: marker NULL - must stay deleted after revival).
	var wlSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $3`,
		account, seed.profile, 550).Scan(&wlSeq); err != nil {
		t.Fatal(err)
	}
	wlDel := mkWatchlistOp(uuid.NewString(), watchlistKey(seed.profile, 550), 550, 2000)
	wlDel.Deleted = ptr(true)
	wlDel.BaseSeq = ptr(wlSeq)
	wlRes := pushOne(t, svc, account, wlDel)
	if wlRes.Status != "applied" {
		t.Fatalf("watchlist delete = %+v, want applied", wlRes)
	}

	// Delete the profile: the cascade tombstones the live rows with the marker.
	del := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile))
	if del.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", del)
	}

	// Revive: explicit re-add within intent "add" bound to the tombstone seq
	// (the shipped-client shape, mirrors TestProfileDeletionWipesProgress).
	revive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: seed.profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(del.Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	rev := pushOne(t, svc, account, revive)
	if rev.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", rev)
	}

	// The profile row: live, with the bumped epoch and the wipe marker kept
	// (server-owned; the revival never replaces them).
	var epoch int64
	var wiped, deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch, progress_history_wiped, deleted FROM profiles
		 WHERE account_id = $1 AND profile_id = $2`,
		account, seed.profile).Scan(&epoch, &wiped, &deleted); err != nil {
		t.Fatal(err)
	}
	if deleted {
		t.Fatal("revived profile still deleted")
	}
	if epoch != 2 {
		t.Fatalf("data_epoch after revival = %d, want 2 (server-owned, the deletion bump survives)", epoch)
	}
	if !wiped {
		t.Fatal("progress_history_wiped cleared by the revival, want true (server-owned)")
	}

	// Every cascade table: the marked rows are LIVE again, marker cleared,
	// fresh seqs above the profile tombstone (pull delivers each restore).
	// Restored seqs must be DISTINCT across ALL tables (CodeRabbit PR #51):
	// a shared seq would make pull paging skip rows.
	seenSeqs := make(map[int64]string)
	assertCascadeRestored(t, "user_watchlist live row (155)",
		selectCascadeRows(t, "user_watchlist",
			"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
			account, seed.profile, 155), del.Seq, seenSeqs)
	assertCascadeRestored(t, "user_favorites",
		selectCascadeRows(t, "user_favorites",
			"account_id = $1 AND profile_id = $2", account, seed.profile), del.Seq, seenSeqs)
	assertCascadeRestored(t, "user_ratings",
		selectCascadeRows(t, "user_ratings",
			"account_id = $1 AND profile_id = $2", account, seed.profile), del.Seq, seenSeqs)
	assertCascadeRestored(t, "user_prefs",
		selectCascadeRows(t, "user_prefs",
			"account_id = $1 AND profile_id = $2", account, seed.profile), del.Seq, seenSeqs)
	assertCascadeRestored(t, "user_lists",
		selectCascadeRows(t, "user_lists",
			"account_id = $1 AND profile_id = $2", account, seed.profile), del.Seq, seenSeqs)
	assertCascadeRestored(t, "user_list_items",
		selectCascadeRows(t, "user_list_items",
			"account_id = $1 AND list_id = $2", account, seed.listID), del.Seq, seenSeqs)

	// The EARLIER individual deletion stays deleted: watchlist 550 was
	// tombstoned BEFORE the profile delete (no cascade marker), so the
	// revival never restores it - a user's individual deletion is not
	// undone by reviving the profile (spec rule 16).
	old := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 550)
	if len(old) != 1 {
		t.Fatalf("watchlist 550 rows = %d, want 1", len(old))
	}
	if !old[0].deleted {
		t.Fatal("earlier individual deletion was restored by the revival, want deleted (spec rule 16)")
	}
	if old[0].marker != "" {
		t.Fatalf("earlier individual deletion cascade_deleted_by = %q, want NULL", old[0].marker)
	}
	if old[0].seq != wlRes.Seq {
		t.Fatalf("earlier individual deletion seq = %d, want its deletion seq %d", old[0].seq, wlRes.Seq)
	}

	// progress/history stay purged (rule 16 exception - never restored).
	if n := countProfileRows(t, "user_progress", account, seed.profile); n != 0 {
		t.Fatalf("user_progress rows after revival = %d, want 0 (stays wiped)", n)
	}
	if n := countProfileRows(t, "user_history", account, seed.profile); n != 0 {
		t.Fatalf("user_history rows after revival = %d, want 0 (stays wiped)", n)
	}

	// Isolation: the sibling profile's watchlist row with the SAME media key
	// stays live and unmarked (the restore never escapes the profile).
	sib := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.sibling, 550)
	if len(sib) != 1 {
		t.Fatalf("sibling watchlist rows = %d, want 1", len(sib))
	}
	if sib[0].deleted || sib[0].marker != "" {
		t.Fatalf("sibling watchlist row = %+v, want live and unmarked (restore isolation)", sib[0])
	}
}

// TestExplicitChildWriteClearsCascadeMarker (Greptile PR #51 P1 / CodeRabbit
// PR #51): an explicit write to a cascade tombstone must not keep inheriting
// the cascade marker. Attack: the profile delete stamps a live watchlist
// row; the client explicitly revives the row (the server accepts it while
// the profile is still tombstoned); the user deletes the row AGAIN; a later
// profile revival must NOT restore it - the individual deletion stands.
// Before the fix the generic upsert never cleared cascade_deleted_by, so
// the revival cascade resurrected the row the user had deleted twice.
// Untouched cascade tombstones keep their marker and are still restored.
func TestExplicitChildWriteClearsCascadeMarker(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// Delete the profile: watchlist rows 550 and 155 are cascade-tombstoned
	// with the marker.
	del := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile))
	if del.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", del)
	}
	marked := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 155)
	if len(marked) != 1 || marked[0].marker != seed.profile.String() {
		t.Fatalf("watchlist 155 after profile delete = %+v, want one cascade-marked row", marked)
	}
	tombstoneSeq := marked[0].seq

	// Explicit revival of the row: intent "add" + revive bound to the
	// tombstone seq (the shipped-client shape; accepted while the profile
	// is still tombstoned).
	revive := mkWatchlistOp(uuid.NewString(), watchlistKey(seed.profile, 155), 155, 2000)
	revive.Intent = "add"
	revive.Revive = ptr(true)
	revive.BaseSeq = ptr(tombstoneSeq)
	rev := pushOne(t, svc, account, revive)
	if rev.Status != "applied" {
		t.Fatalf("child revival = %+v, want applied", rev)
	}

	// The explicit write CLEARS the marker: the row is no longer a cascade
	// tombstone awaiting the profile revival.
	after := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 155)
	if len(after) != 1 {
		t.Fatalf("watchlist 155 rows = %d, want 1", len(after))
	}
	if after[0].deleted {
		t.Fatal("explicitly revived row deleted = true, want false")
	}
	if after[0].marker != "" {
		t.Fatalf("explicitly revived row cascade_deleted_by = %q, want NULL (a stale marker lets a later profile revival restore rows the user deleted)",
			after[0].marker)
	}

	// The user deletes the row AGAIN (individual deletion bound to the
	// revival seq).
	again := mkWatchlistOp(uuid.NewString(), watchlistKey(seed.profile, 155), 155, 3000)
	again.Deleted = ptr(true)
	again.BaseSeq = ptr(rev.Seq)
	redel := pushOne(t, svc, account, again)
	if redel.Status != "applied" {
		t.Fatalf("re-delete = %+v, want applied", redel)
	}

	// Revive the profile: row 155 must STAY deleted - the individual
	// deletion stands; the untouched cascade tombstone (550) IS restored.
	pRevive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: seed.profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(del.Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	if r := pushOne(t, svc, account, pRevive); r.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", r)
	}

	kept := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 155)
	if len(kept) != 1 {
		t.Fatalf("watchlist 155 rows = %d, want 1", len(kept))
	}
	if !kept[0].deleted {
		t.Fatal("row the user deleted individually was restored by the profile revival (stale cascade marker)")
	}
	if kept[0].seq != redel.Seq {
		t.Fatalf("row seq = %d, want the individual deletion seq %d (the revival must not touch it)",
			kept[0].seq, redel.Seq)
	}
	if kept[0].marker != "" {
		t.Fatalf("row cascade_deleted_by = %q, want NULL", kept[0].marker)
	}

	// The untouched cascade tombstone (550) IS restored by the revival.
	other := selectCascadeRows(t, "user_watchlist",
		"account_id = $1 AND profile_id = $2 AND tmdb_id = $3",
		account, seed.profile, 550)
	if len(other) != 1 {
		t.Fatalf("watchlist 550 rows = %d, want 1", len(other))
	}
	if other[0].deleted {
		t.Fatal("untouched cascade tombstone was not restored by the profile revival")
	}
	if other[0].marker != "" {
		t.Fatalf("restored row cascade_deleted_by = %q, want NULL", other[0].marker)
	}
}

// TestCascadeRestoreSkipsItemsOfRelistedList (CodeRabbit PR #51): item
// restoration must check the CURRENT parent-list ownership. If a list is
// explicitly revived under a DIFFERENT live profile (the list key is
// unchanged; fields.profileId carries the new owner), its items keep the OLD
// profile's cascade marker; reviving the old profile must NOT make those
// items live again - they now belong to the new owner's list.
func TestCascadeRestoreSkipsItemsOfRelistedList(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// Delete profile A: its list and the list's items are cascade-tombstoned
	// with the marker.
	del := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile))
	if del.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", del)
	}
	lists := selectCascadeRows(t, "user_lists",
		"account_id = $1 AND list_id = $2", account, seed.listID)
	if len(lists) != 1 || lists[0].marker != seed.profile.String() {
		t.Fatalf("list after profile delete = %+v, want one cascade-marked row", lists)
	}

	// Explicitly revive the list UNDER THE SIBLING PROFILE: the list key is
	// unchanged and fields.profileId carries the new owner, so the upsert
	// makes the same list live under B (the server accepts the revival while
	// A is still tombstoned).
	relist := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: seed.listID.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(lists[0].seq),
		Fields: map[string]any{
			"profileId": seed.sibling.String(),
			"name":      "Relisted",
		},
	}
	if r := pushOne(t, svc, account, relist); r.Status != "applied" {
		t.Fatalf("list relist = %+v, want applied", r)
	}
	var owner uuid.UUID
	if err := testPool.QueryRow(ctx,
		`SELECT profile_id FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, seed.listID).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	if owner != seed.sibling {
		t.Fatalf("relisted list owner = %s, want sibling %s", owner, seed.sibling)
	}

	// Revive profile A: the items (still marked with A) must STAY deleted -
	// their parent list is now owned by B.
	pRevive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: seed.profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(del.Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	if r := pushOne(t, svc, account, pRevive); r.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", r)
	}

	items := selectCascadeRows(t, "user_list_items",
		"account_id = $1 AND list_id = $2", account, seed.listID)
	if len(items) != 2 {
		t.Fatalf("list items = %d, want 2", len(items))
	}
	for _, it := range items {
		if !it.deleted {
			t.Fatal("item of B's relisted list was restored by A's revival (parent ownership not checked)")
		}
	}
}

// TestCascadeRestoreItemsOfEarlierDeletedList (CodeRabbit PR #51 control):
// the parent-owner check must NOT require the parent list to be LIVE. A list
// deleted BEFORE its profile keeps its own tombstone (no marker); the
// profile delete cascade still stamps the list's items. Reviving the profile
// restores those items - they belong to the same profile even though the
// parent list is a tombstone.
func TestCascadeRestoreItemsOfEarlierDeletedList(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()
	seed := seedCascadeData(t, svc, account)

	// Delete the list BEFORE the profile (individual deletion: only the list
	// row is tombstoned, no marker; the items stay live).
	listDel := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: seed.listID.String(),
		Deleted:   ptr(true),
		Fields: map[string]any{
			"profileId": seed.profile.String(), "name": "Wishlist",
		},
	}
	if r := pushOne(t, svc, account, listDel); r.Status != "applied" {
		t.Fatalf("list delete = %+v, want applied", r)
	}

	// Delete the profile: the items are cascade-tombstoned with the marker
	// (the list itself keeps its own earlier deletion).
	del := pushOne(t, svc, account, mkProfileDeleteOp(seed.profile))
	if del.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", del)
	}

	// Revive the profile: the items ARE restored even though the parent list
	// is a tombstone (the ownership check does not require a live parent).
	pRevive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: seed.profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(del.Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	if r := pushOne(t, svc, account, pRevive); r.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", r)
	}

	items := selectCascadeRows(t, "user_list_items",
		"account_id = $1 AND list_id = $2", account, seed.listID)
	if len(items) != 2 {
		t.Fatalf("list items = %d, want 2", len(items))
	}
	for _, it := range items {
		if it.deleted {
			t.Fatal("item of an earlier-deleted list was not restored by the profile revival (parent-owner check wrongly requires a live parent)")
		}
		if it.marker != "" {
			t.Fatalf("restored item cascade_deleted_by = %q, want NULL", it.marker)
		}
	}
}

// assertCascadeRestored pins the revival contract for every selected row:
// deleted = false, cascade_deleted_by = NULL (the marker is cleared - it
// marks tombstones AWAITING revival only), and a fresh seq above the
// profile's tombstone seq (pull delivers each restored row). seen records
// every restored seq across ALL tables (CodeRabbit PR #51): seqs must be
// distinct - a shared seq makes pull paging skip rows (a page ending inside
// a shared-seq group sets nextCursor to that seq, and the next request asks
// for seq > cursor, dropping the rest of the group).
func assertCascadeRestored(t *testing.T, what string, rows []cascadeRowState, tombstoneSeq int64, seen map[int64]string) {
	t.Helper()
	if len(rows) == 0 {
		t.Fatalf("%s: no rows found", what)
	}
	for _, r := range rows {
		if r.deleted {
			t.Fatalf("%s: row seq %d deleted = true, want false (revival cascade missed it)", what, r.seq)
		}
		if r.marker != "" {
			t.Fatalf("%s: row seq %d cascade_deleted_by = %q, want NULL (marker cleared on restore)", what, r.seq, r.marker)
		}
		if r.seq <= tombstoneSeq {
			t.Fatalf("%s: row seq %d <= profile tombstone seq %d, want a fresh revision", what, r.seq, tombstoneSeq)
		}
		if prev, dup := seen[r.seq]; dup {
			t.Fatalf("%s: restored row seq %d was already restored by %s (restored seqs must be distinct across tables - a shared seq makes pull paging skip rows)", what, r.seq, prev)
		}
		seen[r.seq] = what
	}
}
