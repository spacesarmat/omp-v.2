package userdata

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func setAuditAt(t *testing.T, accountID uuid.UUID, entity string, seq int64, at time.Time) {
	t.Helper()
	tag, err := testPool.Exec(context.Background(),
		`UPDATE deletion_audit SET at = $4
		 WHERE account_id = $1 AND entity = $2 AND seq = $3`,
		accountID, entity, seq, at)
	if err != nil {
		t.Fatalf("set audit at: %v", err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("set audit at matched %d rows, want 1 (entity %s seq %d)", tag.RowsAffected(), entity, seq)
	}
}

func addHistoryTombstone(t *testing.T, svc *Service, account, profile uuid.UUID, now time.Time, age time.Duration) (uuid.UUID, int64) {
	t.Helper()
	eventID, add := mkADRHistoryOp(profile)
	if r := pushOne(t, svc, account, add); r.Status != "applied" {
		t.Fatalf("history add = %+v, want applied", r)
	}
	del := mkADRHistoryDelete(map[string]any{
		"profileId": profile.String(),
		"deleted":   true,
	})
	del.EntityKey = eventID.String()
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("history delete = %+v, want applied", delRes)
	}
	setAuditAt(t, account, "history", delRes.Seq, now.Add(-age))
	return eventID, delRes.Seq
}

func addProgressTombstone(t *testing.T, svc *Service, account, profile uuid.UUID, tmdbID int, now time.Time, age time.Duration) int64 {
	t.Helper()
	add := mkADRProgressOp(profile, tmdbID)
	addRes := pushOne(t, svc, account, add)
	if addRes.Status != "applied" {
		t.Fatalf("progress add = %+v, want applied", addRes)
	}
	del := mkADRProgressDelete(profile, tmdbID, map[string]any{
		"profileId": profile.String(),
		"deleted":   true,
	})
	del.BaseSeq = ptr(addRes.Seq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("progress delete = %+v, want applied", delRes)
	}
	setAuditAt(t, account, "progress", delRes.Seq, now.Add(-age))
	return delRes.Seq
}

func addWatchlistTombstone(t *testing.T, svc *Service, account, profile uuid.UUID, tmdbID int, cascade bool, now time.Time, age time.Duration) int64 {
	t.Helper()
	key := watchlistKey(profile, tmdbID)
	add := mkWatchlistOp(uuid.NewString(), key, tmdbID, 1000)
	addRes := pushOne(t, svc, account, add)
	if addRes.Status != "applied" {
		t.Fatalf("watchlist add = %+v, want applied", addRes)
	}
	del := mkWatchlistOp(uuid.NewString(), key, tmdbID, 1000)
	del.Deleted = ptr(true)
	del.BaseSeq = ptr(addRes.Seq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("watchlist delete = %+v, want applied", delRes)
	}
	if cascade {
		mustExec(t, `UPDATE user_watchlist SET cascade_deleted_by = $3
			WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $4`,
			account, profile, profile, tmdbID)
	}
	setAuditAt(t, account, "watchlist", delRes.Seq, now.Add(-age))
	return delRes.Seq
}

func maxSeqOf(seqs ...int64) int64 {
	var out int64
	for _, s := range seqs {
		if s > out {
			out = s
		}
	}
	return out
}

func TestPurgeRetention90And30DayWindows(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	day := 24 * time.Hour

	hist89, _ := addHistoryTombstone(t, svc, account, profile, now, 89*day)
	_, hist90Seq := addHistoryTombstone(t, svc, account, profile, now, 90*day)
	_, hist91Seq := addHistoryTombstone(t, svc, account, profile, now, 91*day)

	addProgressTombstone(t, svc, account, profile, 101, now, 89*day)
	prog90Seq := addProgressTombstone(t, svc, account, profile, 102, now, 90*day)
	prog91Seq := addProgressTombstone(t, svc, account, profile, 103, now, 91*day)

	// Ordinary watchlist: 30 days is NOT enough; 90/91 expire.
	addWatchlistTombstone(t, svc, account, profile, 201, false, now, 30*day)
	addWatchlistTombstone(t, svc, account, profile, 202, false, now, 89*day)
	wl90Seq := addWatchlistTombstone(t, svc, account, profile, 203, false, now, 90*day)
	wl91Seq := addWatchlistTombstone(t, svc, account, profile, 204, false, now, 91*day)

	// Cascade watchlist: 30 days expires; 29/31 around the boundary.
	addWatchlistTombstone(t, svc, account, profile, 301, true, now, 29*day)
	cas30Seq := addWatchlistTombstone(t, svc, account, profile, 302, true, now, 30*day)
	cas31Seq := addWatchlistTombstone(t, svc, account, profile, 303, true, now, 31*day)

	// A live row newer than every deleted seq: retained_seq must rise to the
	// highest DELETED seq, not to last_seq.
	if r := pushOne(t, svc, account, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 999), 999, 1000)); r.Status != "applied" {
		t.Fatalf("live watchlist add = %+v, want applied", r)
	}
	wantRetained := maxSeqOf(hist90Seq, hist91Seq, prog90Seq, prog91Seq,
		wl90Seq, wl91Seq, cas30Seq, cas31Seq)

	auditBefore := auditRowCount(t, account)
	res, err := svc.PurgeRetention(ctx, now)
	if err != nil {
		t.Fatalf("purge: %v", err)
	}
	if res.Accounts != 1 || res.History != 2 || res.Progress != 2 || res.Watchlist != 4 {
		t.Fatalf("purge result = %+v, want accounts 1 history 2 progress 2 watchlist 4", res)
	}

	// History: only the 89-day tombstone remains.
	var historyCount int
	var historyID uuid.UUID
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_history WHERE account_id = $1`, account).Scan(&historyCount); err != nil {
		t.Fatal(err)
	}
	if historyCount != 1 {
		t.Fatalf("history rows after purge = %d, want 1", historyCount)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT id FROM user_history WHERE account_id = $1`, account).Scan(&historyID); err != nil {
		t.Fatal(err)
	}
	if historyID != hist89 {
		t.Fatalf("remaining history = %s, want the 89-day row %s", historyID, hist89)
	}

	// Progress: only the 89-day tombstone remains.
	rows, err := testPool.Query(ctx,
		`SELECT tmdb_id FROM user_progress WHERE account_id = $1 ORDER BY tmdb_id`, account)
	if err != nil {
		t.Fatal(err)
	}
	var progressIDs []int
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		progressIDs = append(progressIDs, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(progressIDs) != 1 || progressIDs[0] != 101 {
		t.Fatalf("progress rows after purge = %v, want [101]", progressIDs)
	}

	// Watchlist: live 999, ordinary 30/89, cascade 29 stay.
	rows, err = testPool.Query(ctx,
		`SELECT tmdb_id FROM user_watchlist WHERE account_id = $1 ORDER BY tmdb_id`, account)
	if err != nil {
		t.Fatal(err)
	}
	var watchIDs []int
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		watchIDs = append(watchIDs, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	wantWatchIDs := []int{201, 202, 301, 999}
	if len(watchIDs) != len(wantWatchIDs) {
		t.Fatalf("watchlist rows after purge = %v, want %v", watchIDs, wantWatchIDs)
	}
	for i := range wantWatchIDs {
		if watchIDs[i] != wantWatchIDs[i] {
			t.Fatalf("watchlist rows after purge = %v, want %v", watchIDs, wantWatchIDs)
		}
	}

	var lastSeq, retained int64
	if err := testPool.QueryRow(ctx,
		`SELECT last_seq, retained_seq FROM sync_seq WHERE account_id = $1`, account).
		Scan(&lastSeq, &retained); err != nil {
		t.Fatal(err)
	}
	if retained != wantRetained {
		t.Fatalf("retained_seq = %d, want highest deleted seq %d", retained, wantRetained)
	}
	if lastSeq <= retained {
		t.Fatalf("last_seq = %d must stay above retained_seq = %d (live newer row)", lastSeq, retained)
	}

	// deletion_audit is append-only: purge does not clean it.
	if got := auditRowCount(t, account); got != auditBefore {
		t.Fatalf("deletion_audit rows after purge = %d, want unchanged %d", got, auditBefore)
	}

	// Repeat run is idempotent: nothing deleted, retained_seq unchanged.
	res2, err := svc.PurgeRetention(ctx, now)
	if err != nil {
		t.Fatalf("second purge: %v", err)
	}
	if res2 != (RetentionPurgeResult{}) {
		t.Fatalf("second purge result = %+v, want zero", res2)
	}
	var retained2 int64
	if err := testPool.QueryRow(ctx,
		`SELECT retained_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&retained2); err != nil {
		t.Fatal(err)
	}
	if retained2 != retained {
		t.Fatalf("retained_seq after repeat = %d, want %d", retained2, retained)
	}

	// A cursor below the new horizon must full-resync.
	if _, err := svc.Pull(ctx, account, retained-1, 100, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("pull below retained_seq err = %v, want ErrFullResyncRequired", err)
	}
}

func TestPurgeRetentionSkipsLiveRevivedAndUnmatchedRows(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	old := now.Add(-200 * 24 * time.Hour)

	// Revived progress: the old delete audit no longer matches the live seq.
	add := mkADRProgressOp(profile, 550)
	addRes := pushOne(t, svc, account, add)
	if addRes.Status != "applied" {
		t.Fatalf("progress add = %+v, want applied", addRes)
	}
	del := mkADRProgressDelete(profile, 550, map[string]any{
		"profileId": profile.String(),
		"deleted":   true,
	})
	del.BaseSeq = ptr(addRes.Seq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("progress delete = %+v, want applied", delRes)
	}
	setAuditAt(t, account, "progress", delRes.Seq, old)
	revive := mkADRProgressOp(profile, 550)
	revive.Fields["positionMs"] = float64(1234)
	if r := pushOne(t, svc, account, revive); r.Status != "applied" {
		t.Fatalf("progress revival = %+v, want applied", r)
	}

	// Watchlist tombstone without any deletion_audit row: never purged.
	key := watchlistKey(profile, 560)
	wlAdd := mkWatchlistOp(uuid.NewString(), key, 560, 1000)
	wlAddRes := pushOne(t, svc, account, wlAdd)
	if wlAddRes.Status != "applied" {
		t.Fatalf("watchlist add = %+v, want applied", wlAddRes)
	}
	wlDel := mkWatchlistOp(uuid.NewString(), key, 560, 1000)
	wlDel.Deleted = ptr(true)
	wlDel.BaseSeq = ptr(wlAddRes.Seq)
	wlDelRes := pushOne(t, svc, account, wlDel)
	if wlDelRes.Status != "applied" {
		t.Fatalf("watchlist delete = %+v, want applied", wlDelRes)
	}
	mustExec(t, `DELETE FROM deletion_audit
		WHERE account_id = $1 AND entity = 'watchlist' AND seq = $2`, account, wlDelRes.Seq)

	// Old audit row next to a newer delete of the same progress key: the
	// current row seq belongs to the recent delete, so the old audit must not
	// remove it.
	add2 := mkADRProgressOp(profile, 551)
	add2Res := pushOne(t, svc, account, add2)
	if add2Res.Status != "applied" {
		t.Fatalf("second progress add = %+v, want applied", add2Res)
	}
	del1 := mkADRProgressDelete(profile, 551, map[string]any{
		"profileId": profile.String(),
		"deleted":   true,
	})
	del1.BaseSeq = ptr(add2Res.Seq)
	del1Res := pushOne(t, svc, account, del1)
	if del1Res.Status != "applied" {
		t.Fatalf("second progress delete = %+v, want applied", del1Res)
	}
	rev2 := mkADRProgressOp(profile, 551)
	if r := pushOne(t, svc, account, rev2); r.Status != "applied" {
		t.Fatalf("second progress revival = %+v, want applied", r)
	}
	del2 := mkADRProgressDelete(profile, 551, map[string]any{
		"profileId": profile.String(),
		"deleted":   true,
	})
	del2Res := pushOne(t, svc, account, del2)
	if del2Res.Status != "applied" {
		t.Fatalf("third progress delete = %+v, want applied", del2Res)
	}
	setAuditAt(t, account, "progress", del1Res.Seq, old)
	setAuditAt(t, account, "progress", del2Res.Seq, now)

	res, err := svc.PurgeRetention(ctx, now)
	if err != nil {
		t.Fatalf("purge: %v", err)
	}
	if res != (RetentionPurgeResult{}) {
		t.Fatalf("purge result = %+v, want zero", res)
	}

	var deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT deleted FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	if deleted {
		t.Fatal("revived progress was purged or marked deleted")
	}
	if err := testPool.QueryRow(ctx,
		`SELECT deleted FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 551`,
		account, profile).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	if !deleted {
		t.Fatal("recent progress tombstone was purged by the old audit row")
	}
	var watchCount int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist
		 WHERE account_id = $1 AND tmdb_id = 560 AND deleted = true`, account).Scan(&watchCount); err != nil {
		t.Fatal(err)
	}
	if watchCount != 1 {
		t.Fatalf("tombstone without audit rows = %d, want 1", watchCount)
	}
	var retained int64
	if err := testPool.QueryRow(ctx,
		`SELECT retained_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if retained != 0 {
		t.Fatalf("retained_seq = %d, want 0 when nothing was deleted", retained)
	}
}

func TestPurgeRetentionRollsBackOnSyncSeqFailure(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	addHistoryTombstone(t, svc, account, profile, now, 100*24*time.Hour)
	auditBefore := auditRowCount(t, account)

	mustExec(t, `DROP TRIGGER IF EXISTS test_block_retention_sync_seq ON sync_seq`)
	mustExec(t, `CREATE OR REPLACE FUNCTION test_block_retention_sync_seq()
		RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'blocked sync_seq update';
		END $$`)
	mustExec(t, `CREATE TRIGGER test_block_retention_sync_seq
		BEFORE UPDATE ON sync_seq FOR EACH ROW
		EXECUTE FUNCTION test_block_retention_sync_seq()`)
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DROP TRIGGER IF EXISTS test_block_retention_sync_seq ON sync_seq`)
		_, _ = testPool.Exec(context.Background(), `DROP FUNCTION IF EXISTS test_block_retention_sync_seq()`)
	})

	if _, err := svc.PurgeRetention(ctx, now); err == nil {
		t.Fatal("purge with failing sync_seq update = nil error, want failure")
	}

	// The delete and retained_seq raise share one transaction: the failure
	// must restore the tombstone and leave retained_seq at 0.
	var historyRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_history WHERE account_id = $1 AND deleted = true`, account).Scan(&historyRows); err != nil {
		t.Fatal(err)
	}
	if historyRows != 1 {
		t.Fatalf("history tombstone rows after rollback = %d, want 1", historyRows)
	}
	var retained int64
	if err := testPool.QueryRow(ctx,
		`SELECT retained_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if retained != 0 {
		t.Fatalf("retained_seq after rollback = %d, want 0", retained)
	}
	if got := auditRowCount(t, account); got != auditBefore {
		t.Fatalf("deletion_audit rows after rollback = %d, want %d", got, auditBefore)
	}
}

func TestCascadeProfileDeleteWritesAuditAndPurgesAfter30Days(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	for _, tmdbID := range []int{550, 551} {
		op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, tmdbID), tmdbID, 1000)
		if r := pushOne(t, svc, account, op); r.Status != "applied" {
			t.Fatalf("watchlist add %d = %+v, want applied", tmdbID, r)
		}
	}
	if r := pushOne(t, svc, account, mkProfileDeleteOp(profile)); r.Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", r)
	}

	rows, err := testPool.Query(ctx,
		`SELECT seq FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2
		   AND deleted = true AND cascade_deleted_by = $2
		 ORDER BY tmdb_id`, account, profile)
	if err != nil {
		t.Fatal(err)
	}
	var cascadeSeqs []int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		cascadeSeqs = append(cascadeSeqs, seq)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(cascadeSeqs) != 2 {
		t.Fatalf("cascade watchlist tombstones = %v, want 2", cascadeSeqs)
	}
	for _, seq := range cascadeSeqs {
		var n int
		if err := testPool.QueryRow(ctx,
			`SELECT count(*) FROM deletion_audit
			 WHERE account_id = $1 AND entity = 'watchlist' AND seq = $2`,
			account, seq).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Fatalf("deletion_audit rows for cascade seq %d = %d, want 1", seq, n)
		}
		setAuditAt(t, account, "watchlist", seq, now.Add(-31*24*time.Hour))
	}

	res, err := svc.PurgeRetention(ctx, now)
	if err != nil {
		t.Fatalf("purge cascade tombstones: %v", err)
	}
	if res.Watchlist != 2 {
		t.Fatalf("purge result = %+v, want watchlist 2", res)
	}
	var left int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatalf("watchlist rows after purge = %d, want 0", left)
	}
	var retained int64
	if err := testPool.QueryRow(ctx,
		`SELECT retained_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if want := maxSeqOf(cascadeSeqs...); retained != want {
		t.Fatalf("retained_seq = %d, want highest cascade seq %d", retained, want)
	}
	var auditRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM deletion_audit
		 WHERE account_id = $1 AND entity = 'watchlist'`, account).Scan(&auditRows); err != nil {
		t.Fatal(err)
	}
	if auditRows != 2 {
		t.Fatalf("deletion_audit watchlist rows after purge = %d, want 2 (append-only)", auditRows)
	}
}
