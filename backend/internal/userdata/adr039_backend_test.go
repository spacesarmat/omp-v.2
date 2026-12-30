package userdata

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func codeOf(r PushResultItem) string {
	if r.Status == "rejected" {
		return r.Code
	}
	return r.Status
}

func TestMigration0011FieldsAndDefaults(t *testing.T) {
	ctx := context.Background()
	account, profile := newUUID(), newUUID()
	mustExec(t, `INSERT INTO user_watchlist
		(account_id, profile_id, media_type, tmdb_id, added_at, seq)
		VALUES ($1, $2, 'movie', 1, '2026-01-02T03:04:05Z', 1)`, account, profile)
	var status string
	var updated time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 1`,
		account, profile).Scan(&status, &updated); err != nil {
		t.Fatal(err)
	}
	if status != "added" {
		t.Fatalf("watchlist default status = %q, want added", status)
	}
	if updated.IsZero() {
		t.Fatal("watchlist updated_at default is zero, want current timestamp")
	}

	histID := newUUID()
	mustExec(t, `INSERT INTO user_history
		(account_id, id, profile_id, media_type, tmdb_id, position_ms, duration_ms, started_at, seq)
		VALUES ($1, $2, $3, 'movie', 1, 0, 100, now(), 1)`, account, histID, profile)
	var deleted bool
	var deviceName *string
	if err := testPool.QueryRow(ctx,
		`SELECT deleted, device_name FROM user_history WHERE account_id = $1 AND id = $2`,
		account, histID).Scan(&deleted, &deviceName); err != nil {
		t.Fatal(err)
	}
	if deleted || deviceName != nil {
		t.Fatalf("history defaults = deleted %v deviceName %v, want false/nil", deleted, deviceName)
	}

	mustExec(t, `INSERT INTO user_progress
		(account_id, profile_id, media_type, tmdb_id, position_ms, duration_ms, seq)
		VALUES ($1, $2, 'movie', 1, 0, 100, 1)`, account, profile)
	if err := testPool.QueryRow(ctx,
		`SELECT deleted FROM user_progress WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 1`,
		account, profile).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	if deleted {
		t.Fatal("progress default deleted = true, want false")
	}

	// ADR-039 migration plan: device_name is NULL or 1-100 characters.
	for i, name := range []string{"", strings.Repeat("x", 101)} {
		if _, err := testPool.Exec(ctx, `INSERT INTO user_history
			(account_id, id, profile_id, media_type, tmdb_id, position_ms, duration_ms, started_at, seq, device_name)
			VALUES ($1, $2, $3, 'movie', 2, 0, 100, now(), $4, $5)`,
			account, newUUID(), profile, 2+i, name); err == nil {
			t.Fatalf("device_name %q accepted, want check violation", name)
		}
	}
}

func TestWatchlistStatusUpdatedAtADR039(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)
	key := watchlistKey(profile, 550)

	// Old client add without status/updatedAt: defaults status=added, updatedAt=addedAt.
	add := mkWatchlistOp(uuid.NewString(), key, 550, 1000)
	addRes := pushOne(t, svc, account, add)
	if addRes.Status != "applied" {
		t.Fatalf("old add = %+v, want applied", addRes)
	}
	var status string
	var addedAt, updatedAt time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, added_at, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&status, &addedAt, &updatedAt); err != nil {
		t.Fatal(err)
	}
	if status != "added" || addedAt.UnixMilli() != 1000 || updatedAt.UnixMilli() != 1000 {
		t.Fatalf("old add defaults = status %q addedAt %d updatedAt %d", status, addedAt.UnixMilli(), updatedAt.UnixMilli())
	}

	// Partial status update (no addedAt): addedAt stays, status/updatedAt change.
	upd := PushOp{
		OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key,
		BaseSeq: ptr(addRes.Seq),
		Fields: map[string]any{
			"profileId": profile.String(), "mediaType": "movie",
			"tmdbId": float64(550), "status": "watching", "updatedAt": float64(5000),
		},
	}
	updRes := pushOne(t, svc, account, upd)
	if updRes.Status != "applied" {
		t.Fatalf("partial status update = %+v, want applied", updRes)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT status, added_at, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&status, &addedAt, &updatedAt); err != nil {
		t.Fatal(err)
	}
	if status != "watching" || addedAt.UnixMilli() != 1000 || updatedAt.UnixMilli() != 5000 {
		t.Fatalf("partial update = status %q addedAt %d updatedAt %d", status, addedAt.UnixMilli(), updatedAt.UnixMilli())
	}

	// Old client full update without new fields preserves status/updatedAt.
	oldUpd := mkWatchlistOp(uuid.NewString(), key, 550, 1000)
	oldUpd.BaseSeq = ptr(updRes.Seq)
	if r := pushOne(t, svc, account, oldUpd); r.Status != "applied" {
		t.Fatalf("old update = %+v, want applied", r)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT status, added_at, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&status, &addedAt, &updatedAt); err != nil {
		t.Fatal(err)
	}
	if status != "watching" || addedAt.UnixMilli() != 1000 || updatedAt.UnixMilli() != 5000 {
		t.Fatalf("old update changed new fields: status %q addedAt %d updatedAt %d", status, addedAt.UnixMilli(), updatedAt.UnixMilli())
	}

	// Invalid values are per-op rejected; a valid op in the same batch applies.
	badOps := []PushOp{
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"status": nil}},
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"status": "WATCHING"}},
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"updatedAt": nil}},
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"updatedAt": float64(0)}},
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"updatedAt": "5000"}},
		{OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key, Fields: map[string]any{"updatedAt": float64(9007199254740992)}},
	}
	validAfter := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 551), 551, 100)
	resp, err := svc.Push(ctx, account, PushRequest{Ops: append(badOps, validAfter)})
	if err != nil {
		t.Fatal(err)
	}
	wantCodes := []string{
		CodeWatchlistStatusInvalid, CodeWatchlistStatusInvalid,
		CodeWatchlistUpdatedAtInvalid, CodeWatchlistUpdatedAtInvalid,
		CodeWatchlistUpdatedAtInvalid, CodeWatchlistUpdatedAtInvalid,
	}
	for i, code := range wantCodes {
		if resp.Results[i].Status != "rejected" || resp.Results[i].Code != code {
			t.Fatalf("bad op %d = %+v, want rejected %s", i, resp.Results[i], code)
		}
	}
	if resp.Results[len(badOps)].Status != "applied" {
		t.Fatalf("valid op after invalid ops = %+v, want applied", resp.Results[len(badOps)])
	}

	// Delete then revive: revive always resets status to added and uses
	// updatedAt from the op when present.
	var currentSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM user_watchlist WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&currentSeq); err != nil {
		t.Fatal(err)
	}
	del := mkWatchlistOp(uuid.NewString(), key, 550, 1000)
	del.Deleted = ptr(true)
	del.BaseSeq = ptr(currentSeq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("watchlist delete = %+v, want applied", delRes)
	}
	revive := PushOp{
		OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key,
		Intent: "add", Revive: ptr(true), BaseSeq: ptr(delRes.Seq),
		Fields: map[string]any{
			"profileId": profile.String(), "mediaType": "movie",
			"tmdbId": float64(550), "addedAt": float64(2000),
			"status": "watched", "updatedAt": float64(9000),
		},
	}
	reviveRes := pushOne(t, svc, account, revive)
	if reviveRes.Status != "applied" {
		t.Fatalf("watchlist revive = %+v, want applied", reviveRes)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT status, added_at, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&status, &addedAt, &updatedAt); err != nil {
		t.Fatal(err)
	}
	if status != "added" || addedAt.UnixMilli() != 2000 || updatedAt.UnixMilli() != 9000 {
		t.Fatalf("revive = status %q addedAt %d updatedAt %d, want added/2000/9000",
			status, addedAt.UnixMilli(), updatedAt.UnixMilli())
	}

	// Pull exposes status and updatedAt.
	pull, err := svc.Pull(ctx, account, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ch := range pull.Changes {
		if ch.Entity == "watchlist" && ch.EntityKey == key {
			if ch.Fields["status"] != "added" || toNum(ch.Fields["updatedAt"]) != 9000 {
				t.Fatalf("pull watchlist fields = %+v, want status added updatedAt 9000", ch.Fields)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("pull did not deliver watchlist row")
	}

	// Revive without addedAt/updatedAt uses one fresh timestamp for both:
	// it must not copy the old added_at from the tombstone.
	del2 := mkWatchlistOp(uuid.NewString(), key, 550, 1000)
	del2.Deleted = ptr(true)
	del2.BaseSeq = ptr(reviveRes.Seq)
	del2Res := pushOne(t, svc, account, del2)
	if del2Res.Status != "applied" {
		t.Fatalf("second watchlist delete = %+v, want applied", del2Res)
	}
	revive2 := PushOp{
		OpID: uuid.NewString(), Entity: "watchlist", EntityKey: key,
		Intent: "add", Revive: ptr(true), BaseSeq: ptr(del2Res.Seq),
		Fields: map[string]any{
			"profileId": profile.String(), "mediaType": "movie", "tmdbId": float64(550),
		},
	}
	if r := pushOne(t, svc, account, revive2); r.Status != "applied" {
		t.Fatalf("watchlist revive without times = %+v, want applied", r)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT status, added_at, updated_at FROM user_watchlist
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&status, &addedAt, &updatedAt); err != nil {
		t.Fatal(err)
	}
	if status != "added" || !addedAt.Equal(updatedAt) || addedAt.UnixMilli() == 2000 {
		t.Fatalf("revive without times = status %q addedAt %s updatedAt %s, want fresh equal timestamps",
			status, addedAt, updatedAt)
	}
}

func mkADRHistoryOp(profile uuid.UUID) (uuid.UUID, PushOp) {
	eventID := newUUID()
	epoch := "1"
	return eventID, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "history",
		EntityKey: eventID.String(),
		Fields: map[string]any{
			"profileId":  profile.String(),
			"mediaType":  "movie",
			"tmdbId":     float64(550),
			"season":     float64(0),
			"episode":    float64(0),
			"positionMs": float64(1000),
			"durationMs": float64(60000),
			"completed":  false,
			"startedAt":  float64(1000),
			"deviceId":   "dev-1",
		},
		ProfileDataEpoch: &epoch,
	}
}

func mkADRHistoryDelete(fields map[string]any) PushOp {
	epoch := "1"
	return PushOp{
		OpID:             uuid.NewString(),
		Entity:           "history",
		Deleted:          ptr(true),
		Fields:           fields,
		ProfileDataEpoch: &epoch,
	}
}

func TestHistoryFieldsAndDeleteOpADR039(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)

	eventID, add := mkADRHistoryOp(profile)
	add.Fields["deviceName"] = "  Phone  "
	addRes := pushOne(t, svc, account, add)
	if addRes.Status != "applied" {
		t.Fatalf("history add = %+v, want applied", addRes)
	}
	var storedName string
	var position int64
	var deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT device_name, position_ms, deleted FROM user_history WHERE account_id = $1 AND id = $2`,
		account, eventID).Scan(&storedName, &position, &deleted); err != nil {
		t.Fatal(err)
	}
	if storedName != "Phone" || position != 1000 || deleted {
		t.Fatalf("stored history = name %q position %d deleted %v, want Phone/1000/false", storedName, position, deleted)
	}

	// NFC + trim; whitespace-only and explicit null become NULL/omitted.
	nfcID, nfcOp := mkADRHistoryOp(profile)
	nfcOp.Fields["deviceName"] = "  Cafe\u0301  "
	if r := pushOne(t, svc, account, nfcOp); r.Status != "applied" {
		t.Fatalf("NFC history add = %+v, want applied", r)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT device_name FROM user_history WHERE account_id = $1 AND id = $2`, account, nfcID).Scan(&storedName); err != nil {
		t.Fatal(err)
	}
	if storedName != "Café" {
		t.Fatalf("NFC deviceName = %q, want Café", storedName)
	}
	blankID, blankOp := mkADRHistoryOp(profile)
	blankOp.Fields["deviceName"] = " \t "
	if r := pushOne(t, svc, account, blankOp); r.Status != "applied" {
		t.Fatalf("blank deviceName add = %+v, want applied", r)
	}
	var blankName *string
	if err := testPool.QueryRow(ctx,
		`SELECT device_name FROM user_history WHERE account_id = $1 AND id = $2`, account, blankID).Scan(&blankName); err != nil {
		t.Fatal(err)
	}
	if blankName != nil {
		t.Fatalf("blank deviceName stored as %q, want NULL", *blankName)
	}

	for _, tc := range []struct {
		name string
		val  any
	}{
		{"non-string", float64(1)},
		{"control char", "Bad\x00Name"},
		{"over 100 runes", strings.Repeat("a", 101)},
	} {
		t.Run("deviceName/"+tc.name, func(t *testing.T) {
			_, op := mkADRHistoryOp(profile)
			op.Fields["deviceName"] = tc.val
			r := pushOne(t, svc, account, op)
			if r.Status != "rejected" || r.Code != CodeDeviceNameInvalid {
				t.Fatalf("deviceName %s = %+v, want rejected %s", tc.name, r, CodeDeviceNameInvalid)
			}
		})
	}

	// Pull emits deviceName and deleted=false.
	pull, err := svc.Pull(ctx, account, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range pull.Changes {
		if ch.Entity == "history" && ch.EntityKey == eventID.String() {
			if ch.Fields["deviceName"] != "Phone" || ch.Fields["deleted"] != false {
				t.Fatalf("history pull fields = %+v", ch.Fields)
			}
		}
	}

	// Append-only: ordinary update and deleted=false update conflict.
	upd := add
	upd.OpID = uuid.NewString()
	upd.Fields = map[string]any{
		"profileId": profile.String(), "mediaType": "movie", "tmdbId": float64(550),
		"season": float64(0), "episode": float64(0), "positionMs": float64(9999),
		"durationMs": float64(60000), "completed": false, "startedAt": float64(1000),
	}
	if r := pushOne(t, svc, account, upd); r.Status != "conflict" {
		t.Fatalf("history update = %+v, want conflict", r)
	}
	falseDel := add
	falseDel.OpID = uuid.NewString()
	falseDel.Fields = map[string]any{"profileId": profile.String(), "deleted": false}
	if r := pushOne(t, svc, account, falseDel); r.Status != "conflict" {
		t.Fatalf("history deleted=false update = %+v, want conflict", r)
	}

	// Malformed delete ops.
	baseDeleteFields := func() map[string]any {
		return map[string]any{"profileId": profile.String(), "deleted": true}
	}
	cases := []struct {
		name   string
		mutate func(*PushOp)
		code   string
	}{
		{"top without fields.deleted", func(op *PushOp) { delete(op.Fields, "deleted") }, CodeDeleteOpInvalid},
		{"mismatch fields.deleted=false", func(op *PushOp) { op.Fields["deleted"] = false }, CodeDeleteOpInvalid},
		{"intent add", func(op *PushOp) { op.Intent = "add" }, CodeDeleteOpInvalid},
		{"revive", func(op *PushOp) { op.Revive = ptr(true) }, CodeDeleteOpInvalid},
		{"foreign profile", func(op *PushOp) { op.Fields["profileId"] = newUUID().String() }, CodeEntityUnknown},
	}
	for _, tc := range cases {
		t.Run("historyDelete/"+tc.name, func(t *testing.T) {
			op := mkADRHistoryDelete(baseDeleteFields())
			op.EntityKey = eventID.String()
			op.BaseSeq = ptr(addRes.Seq)
			tc.mutate(&op)
			r := pushOne(t, svc, account, op)
			if r.Status != "rejected" || r.Code != tc.code {
				t.Fatalf("delete %s = %+v, want rejected %s", tc.name, r, tc.code)
			}
		})
	}
	// Missing eventKey profileId is rejected (owner cannot be determined).
	noOwner := mkADRHistoryDelete(map[string]any{"deleted": true})
	noOwner.EntityKey = eventID.String()
	if r := pushOne(t, svc, account, noOwner); r.Status != "rejected" {
		t.Fatalf("delete without profileId = %+v, want rejected", r)
	}
	// Stale baseSeq -> conflict with live row, no deletion.
	stale := mkADRHistoryDelete(baseDeleteFields())
	stale.EntityKey = eventID.String()
	stale.BaseSeq = ptr(addRes.Seq + 5)
	if r := pushOne(t, svc, account, stale); r.Status != "conflict" || r.Server == nil {
		t.Fatalf("delete stale baseSeq = %+v, want conflict with server row", r)
	}

	// Valid delete with full observable fields: only deleted/seq change.
	del := mkADRHistoryDelete(map[string]any{
		"profileId": profile.String(), "mediaType": "movie", "tmdbId": float64(550),
		"season": float64(0), "episode": float64(0), "positionMs": float64(9999),
		"durationMs": float64(1), "completed": true, "startedAt": float64(1),
		"deviceId": "other", "deviceName": "Other", "deleted": true,
	})
	del.EntityKey = eventID.String()
	del.BaseSeq = ptr(addRes.Seq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("history delete = %+v, want applied", delRes)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT device_name, position_ms, deleted, seq FROM user_history WHERE account_id = $1 AND id = $2`,
		account, eventID).Scan(&storedName, &position, &deleted, &addRes.Seq); err != nil {
		t.Fatal(err)
	}
	if storedName != "Phone" || position != 1000 || !deleted {
		t.Fatalf("after delete = name %q position %d deleted %v, want preserved Phone/1000/true", storedName, position, deleted)
	}
	if r := pushOne(t, svc, account, del); r.Status != "rejected" || r.Code != CodeTombstoned {
		// Same opId is idempotent; a fresh opId on the tombstone is TOMBSTONED.
		if r.Status != "applied" {
			t.Fatalf("delete retry = %+v, want cached applied or TOMBSTONED", r)
		}
	}
	again := mkADRHistoryDelete(baseDeleteFields())
	again.EntityKey = eventID.String()
	if r := pushOne(t, svc, account, again); r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("second delete = %+v, want rejected %s", r, CodeTombstoned)
	}

	// Minimal delete works and missing row is ENTITY_NOT_FOUND.
	minID, minOp := mkADRHistoryOp(profile)
	minOp.Fields["positionMs"] = float64(4321)
	minRes := pushOne(t, svc, account, minOp)
	if minRes.Status != "applied" {
		t.Fatalf("minimal history add = %+v, want applied", minRes)
	}
	minDel := mkADRHistoryDelete(baseDeleteFields())
	minDel.EntityKey = minID.String()
	if r := pushOne(t, svc, account, minDel); r.Status != "applied" {
		t.Fatalf("minimal history delete = %+v, want applied", r)
	}
	missing := mkADRHistoryDelete(baseDeleteFields())
	missing.EntityKey = newUUID().String()
	if r := pushOne(t, svc, account, missing); r.Status != "rejected" || r.Code != CodeEntityNotFound {
		t.Fatalf("missing history delete = %+v, want rejected %s", r, CodeEntityNotFound)
	}

	// Pull/bootstrap deliver deleted=true.
	bs, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	seen := false
	for _, row := range bs.Snapshot["history"] {
		if row["eventId"] == eventID.String() {
			if row["deleted"] != true {
				t.Fatalf("bootstrap history deleted = %v, want true", row["deleted"])
			}
			seen = true
		}
	}
	if !seen {
		t.Fatal("bootstrap did not deliver deleted history row")
	}

	// Stale epoch delete stays rejected.
	otherAccount := newUUID()
	_, otherProfile := seedProfile(t, svc, otherAccount, nil)
	staleID, staleAdd := mkADRHistoryOp(otherProfile)
	if r := pushOne(t, svc, otherAccount, staleAdd); r.Status != "applied" {
		t.Fatalf("stale-epoch seed add = %+v, want applied", r)
	}
	mustExec(t, `UPDATE profiles SET data_epoch = 2 WHERE account_id = $1 AND profile_id = $2`,
		otherAccount, otherProfile)
	staleEpoch := mkADRHistoryDelete(baseDeleteFieldsFor(otherProfile))
	staleEpoch.EntityKey = staleID.String()
	if r := pushOne(t, svc, otherAccount, staleEpoch); r.Status != "rejected" || r.Code != CodeStaleEpoch {
		t.Fatalf("stale epoch history delete = %+v, want rejected %s", r, CodeStaleEpoch)
	}
}

func baseDeleteFieldsFor(profile uuid.UUID) map[string]any {
	return map[string]any{"profileId": profile.String(), "deleted": true}
}

func mkADRProgressOp(profile uuid.UUID, tmdbID int) PushOp {
	epoch := "1"
	return PushOp{
		OpID:      uuid.NewString(),
		Entity:    "progress",
		EntityKey: composite(profile.String(), "movie", tmdbID, 0, 0),
		Fields: map[string]any{
			"profileId":  profile.String(),
			"positionMs": float64(7000),
			"durationMs": float64(60000),
			"completed":  false,
		},
		ProfileDataEpoch: &epoch,
	}
}

func mkADRProgressDelete(profile uuid.UUID, tmdbID int, fields map[string]any) PushOp {
	epoch := "1"
	op := PushOp{
		OpID:             uuid.NewString(),
		Entity:           "progress",
		EntityKey:        composite(profile.String(), "movie", tmdbID, 0, 0),
		Deleted:          ptr(true),
		Fields:           fields,
		ProfileDataEpoch: &epoch,
	}
	return op
}

func TestRejectedDeleteOpsADR039(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)

	// ---- history ----
	eventID, addHistory := mkADRHistoryOp(profile)
	addRes := pushOne(t, svc, account, addHistory)
	if addRes.Status != "applied" {
		t.Fatalf("history add = %+v, want applied", addRes)
	}
	historyFields := func() map[string]any {
		return map[string]any{"profileId": profile.String(), "deleted": true}
	}
	historyCases := []struct {
		name   string
		mutate func(*PushOp)
		code   string
	}{
		{"top deleted true, fields.deleted false", func(op *PushOp) {
			op.Fields["deleted"] = false
		}, CodeDeleteOpInvalid},
		{"top deleted false, fields.deleted true", func(op *PushOp) {
			op.Deleted = ptr(false)
		}, CodeDeleteOpInvalid},
		{"missing row", func(op *PushOp) {
			op.EntityKey = newUUID().String()
		}, CodeEntityNotFound},
		{"wrong profileId", func(op *PushOp) {
			op.Fields["profileId"] = newUUID().String()
		}, CodeEntityUnknown},
		{"intent add", func(op *PushOp) {
			op.Intent = "add"
		}, CodeDeleteOpInvalid},
		{"revive", func(op *PushOp) {
			op.Revive = ptr(true)
		}, CodeDeleteOpInvalid},
	}
	for _, tc := range historyCases {
		t.Run("history/"+tc.name, func(t *testing.T) {
			op := mkADRHistoryDelete(historyFields())
			op.EntityKey = eventID.String()
			tc.mutate(&op)
			r := pushOne(t, svc, account, op)
			if r.Status != "rejected" || r.Code != tc.code {
				t.Fatalf("history %s = %+v, want rejected %s", tc.name, r, tc.code)
			}
			var deleted bool
			var seq int64
			if err := testPool.QueryRow(ctx,
				`SELECT deleted, seq FROM user_history WHERE account_id = $1 AND id = $2`,
				account, eventID).Scan(&deleted, &seq); err != nil {
				t.Fatal(err)
			}
			if deleted || seq != addRes.Seq {
				t.Fatalf("history %s changed row: deleted=%v seq=%d, want false/%d", tc.name, deleted, seq, addRes.Seq)
			}
		})
	}
	validHistoryDel := mkADRHistoryDelete(historyFields())
	validHistoryDel.EntityKey = eventID.String()
	historyDelRes := pushOne(t, svc, account, validHistoryDel)
	if historyDelRes.Status != "applied" {
		t.Fatalf("valid history delete = %+v, want applied", historyDelRes)
	}
	repeatHistoryDel := mkADRHistoryDelete(historyFields())
	repeatHistoryDel.EntityKey = eventID.String()
	if r := pushOne(t, svc, account, repeatHistoryDel); r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("repeat history delete = %+v, want rejected %s", r, CodeTombstoned)
	}
	var deleted bool
	var seq int64
	if err := testPool.QueryRow(ctx,
		`SELECT deleted, seq FROM user_history WHERE account_id = $1 AND id = $2`,
		account, eventID).Scan(&deleted, &seq); err != nil {
		t.Fatal(err)
	}
	if !deleted || seq != historyDelRes.Seq {
		t.Fatalf("repeat history delete changed tombstone: deleted=%v seq=%d, want true/%d", deleted, seq, historyDelRes.Seq)
	}

	// ---- progress ----
	const tmdbID = 700
	addProgress := mkADRProgressOp(profile, tmdbID)
	progressAddRes := pushOne(t, svc, account, addProgress)
	if progressAddRes.Status != "applied" {
		t.Fatalf("progress add = %+v, want applied", progressAddRes)
	}
	progressFields := func() map[string]any {
		return map[string]any{"profileId": profile.String(), "deleted": true}
	}
	progressCases := []struct {
		name   string
		mutate func(*PushOp)
		code   string
	}{
		{"top deleted true, fields.deleted false", func(op *PushOp) {
			op.Fields["deleted"] = false
		}, CodeDeleteOpInvalid},
		{"top deleted false, fields.deleted true", func(op *PushOp) {
			op.Deleted = ptr(false)
		}, CodeDeleteOpInvalid},
		{"missing row", func(op *PushOp) {
			op.EntityKey = composite(profile.String(), "movie", 999, 0, 0)
		}, CodeEntityNotFound},
		{"wrong profileId", func(op *PushOp) {
			op.Fields["profileId"] = newUUID().String()
		}, CodeEntityUnknown},
		{"intent add", func(op *PushOp) {
			op.Intent = "add"
		}, CodeDeleteOpInvalid},
		{"revive", func(op *PushOp) {
			op.Revive = ptr(true)
		}, CodeDeleteOpInvalid},
	}
	for _, tc := range progressCases {
		t.Run("progress/"+tc.name, func(t *testing.T) {
			op := mkADRProgressDelete(profile, tmdbID, progressFields())
			tc.mutate(&op)
			r := pushOne(t, svc, account, op)
			if r.Status != "rejected" || r.Code != tc.code {
				t.Fatalf("progress %s = %+v, want rejected %s", tc.name, r, tc.code)
			}
			var deleted bool
			var seq int64
			if err := testPool.QueryRow(ctx,
				`SELECT deleted, seq FROM user_progress
				 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $3`,
				account, profile, tmdbID).Scan(&deleted, &seq); err != nil {
				t.Fatal(err)
			}
			if deleted || seq != progressAddRes.Seq {
				t.Fatalf("progress %s changed row: deleted=%v seq=%d, want false/%d", tc.name, deleted, seq, progressAddRes.Seq)
			}
		})
	}
	if r := pushOne(t, svc, account, mkADRProgressDelete(profile, tmdbID, progressFields())); r.Status != "applied" {
		t.Fatalf("valid progress delete = %+v, want applied", r)
	}
	var progressDelSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM user_progress WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $3`,
		account, profile, tmdbID).Scan(&progressDelSeq); err != nil {
		t.Fatal(err)
	}
	repeatProgressDel := mkADRProgressDelete(profile, tmdbID, progressFields())
	if r := pushOne(t, svc, account, repeatProgressDel); r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("repeat progress delete = %+v, want rejected %s", r, CodeTombstoned)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT deleted, seq FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = $3`,
		account, profile, tmdbID).Scan(&deleted, &seq); err != nil {
		t.Fatal(err)
	}
	if !deleted || seq != progressDelSeq {
		t.Fatalf("repeat progress delete changed tombstone: deleted=%v seq=%d, want true/%d", deleted, seq, progressDelSeq)
	}
}

func TestHistoryDeviceNameCanonicalADR039(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)

	accepted := []struct {
		name  string
		input any
		want  string
	}{
		{"trim", "  Phone  ", "Phone"},
		{"unicode spaces trim", "\u00a0Phone\u00a0", "Phone"},
		{"NFC", "  Cafe\u0301  ", "Café"},
		{"one rune", "a", "a"},
		{"100 runes", strings.Repeat("я", 100), strings.Repeat("я", 100)},
		{"inner spaces and case", "  Living   Room TV  ", "Living   Room TV"},
		{"emoji preserved", " Мой TV 😀 ", "Мой TV 😀"},
		{"empty string is NULL", "", ""},
		{"whitespace only is NULL", " \t ", ""},
		{"explicit null is NULL", nil, ""},
	}
	for _, tc := range accepted {
		t.Run("accepted/"+tc.name, func(t *testing.T) {
			eventID, op := mkADRHistoryOp(profile)
			op.Fields["deviceName"] = tc.input
			r := pushOne(t, svc, account, op)
			if r.Status != "applied" {
				t.Fatalf("deviceName %s = %+v, want applied", tc.name, r)
			}
			var stored *string
			if err := testPool.QueryRow(ctx,
				`SELECT device_name FROM user_history WHERE account_id = $1 AND id = $2`,
				account, eventID).Scan(&stored); err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if stored != nil {
					t.Fatalf("deviceName %s stored as %q, want NULL", tc.name, *stored)
				}
				return
			}
			if stored == nil || *stored != tc.want {
				var got any = nil
				if stored != nil {
					got = *stored
				}
				t.Fatalf("deviceName %s = %v, want %q", tc.name, got, tc.want)
			}
		})
	}

	rejected := []struct {
		name  string
		input any
	}{
		{"non-string", float64(1)},
		{"101 runes", strings.Repeat("я", 101)},
		{"C0 NUL", "Bad\x00Name"},
		{"C0 tab inside", "Bad\tName"},
		{"C0 newline inside", "Bad\nName"},
		{"DEL", "Bad\x7fName"},
		{"C1 NEL", "Bad\u0085Name"},
		{"C1 009F", "Bad\u009fName"},
	}
	for _, tc := range rejected {
		t.Run("rejected/"+tc.name, func(t *testing.T) {
			eventID, op := mkADRHistoryOp(profile)
			op.Fields["deviceName"] = tc.input
			r := pushOne(t, svc, account, op)
			if r.Status != "rejected" || r.Code != CodeDeviceNameInvalid {
				t.Fatalf("deviceName %s = %+v, want rejected %s", tc.name, r, CodeDeviceNameInvalid)
			}
			var n int
			if err := testPool.QueryRow(ctx,
				`SELECT count(*) FROM user_history WHERE account_id = $1 AND id = $2`,
				account, eventID).Scan(&n); err != nil {
				t.Fatal(err)
			}
			if n != 0 {
				t.Fatalf("rejected deviceName %s left %d history rows, want 0", tc.name, n)
			}
		})
	}
}

func TestProgressDeleteAndLWWRevivalADR039(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	_, profile := seedProfile(t, svc, account, nil)

	addOp := mkADRProgressOp(profile, 550)
	addRes := pushOne(t, svc, account, addOp)
	if addRes.Status != "applied" {
		t.Fatalf("progress add = %+v, want applied", addRes)
	}

	baseFields := func() map[string]any {
		return map[string]any{"profileId": profile.String(), "deleted": true}
	}
	// Malformed delete ops.
	mismatch := mkADRProgressDelete(profile, 550, baseFields())
	mismatch.Fields["deleted"] = false
	if r := pushOne(t, svc, account, mismatch); r.Status != "rejected" || r.Code != CodeDeleteOpInvalid {
		t.Fatalf("progress delete mismatch = %+v, want rejected %s", r, CodeDeleteOpInvalid)
	}
	noFieldsDelete := mkADRProgressDelete(profile, 550, map[string]any{"profileId": profile.String()})
	if r := pushOne(t, svc, account, noFieldsDelete); r.Status != "rejected" || r.Code != CodeDeleteOpInvalid {
		t.Fatalf("progress delete no fields.deleted = %+v, want rejected %s", r, CodeDeleteOpInvalid)
	}
	addIntent := mkADRProgressDelete(profile, 550, baseFields())
	addIntent.Intent = "add"
	if r := pushOne(t, svc, account, addIntent); r.Status != "rejected" || r.Code != CodeDeleteOpInvalid {
		t.Fatalf("progress delete add intent = %+v, want rejected %s", r, CodeDeleteOpInvalid)
	}
	revive := mkADRProgressDelete(profile, 550, baseFields())
	revive.Revive = ptr(true)
	if r := pushOne(t, svc, account, revive); r.Status != "rejected" || r.Code != CodeDeleteOpInvalid {
		t.Fatalf("progress delete revive = %+v, want rejected %s", r, CodeDeleteOpInvalid)
	}
	wrongProfile := mkADRProgressDelete(profile, 550, map[string]any{"profileId": newUUID().String(), "deleted": true})
	if r := pushOne(t, svc, account, wrongProfile); r.Status != "rejected" || r.Code != CodeEntityUnknown {
		t.Fatalf("progress delete wrong profile = %+v, want rejected %s", r, CodeEntityUnknown)
	}
	stale := mkADRProgressDelete(profile, 550, baseFields())
	stale.BaseSeq = ptr(addRes.Seq + 9)
	if r := pushOne(t, svc, account, stale); r.Status != "conflict" || r.Server == nil {
		t.Fatalf("progress delete stale baseSeq = %+v, want conflict", r)
	}

	// Valid delete preserves all fields and sets deleted=true.
	del := mkADRProgressDelete(profile, 550, map[string]any{
		"profileId": profile.String(), "positionMs": float64(1), "durationMs": float64(2),
		"completed": true, "deleted": true,
	})
	del.BaseSeq = ptr(addRes.Seq)
	delRes := pushOne(t, svc, account, del)
	if delRes.Status != "applied" {
		t.Fatalf("progress delete = %+v, want applied", delRes)
	}
	var position int64
	var completed, deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT position_ms, completed, deleted FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&position, &completed, &deleted); err != nil {
		t.Fatal(err)
	}
	if position != 7000 || completed || !deleted {
		t.Fatalf("after progress delete = position %d completed %v deleted %v, want 7000/false/true",
			position, completed, deleted)
	}
	second := mkADRProgressDelete(profile, 550, baseFields())
	if r := pushOne(t, svc, account, second); r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("second progress delete = %+v, want rejected %s", r, CodeTombstoned)
	}
	missing := mkADRProgressDelete(profile, 999, baseFields())
	// key is derived from tmdbID; fix profile fields consistent with key
	if r := pushOne(t, svc, account, missing); r.Status != "rejected" || r.Code != CodeEntityNotFound {
		t.Fatalf("missing progress delete = %+v, want rejected %s", r, CodeEntityNotFound)
	}

	// LWW revival: stale baseSeq -> conflict with tombstone; matching baseSeq revives.
	reviveStale := PushOp{
		OpID: uuid.NewString(), Entity: "progress", EntityKey: addOp.EntityKey,
		BaseSeq: ptr(addRes.Seq),
		Fields: map[string]any{
			"profileId": profile.String(), "positionMs": float64(8000),
			"durationMs": float64(60000), "completed": false,
		},
		ProfileDataEpoch: ptr("1"),
	}
	if r := pushOne(t, svc, account, reviveStale); r.Status != "conflict" {
		t.Fatalf("progress revival stale baseSeq = %+v, want conflict", r)
	} else if r.Server["deleted"] != true {
		t.Fatalf("progress revival conflict server deleted = %v, want true", r.Server["deleted"])
	}
	reviveOK := reviveStale
	reviveOK.OpID = uuid.NewString()
	reviveOK.BaseSeq = ptr(delRes.Seq)
	reviveOK.Fields["positionMs"] = float64(9000)
	reviveRes := pushOne(t, svc, account, reviveOK)
	if reviveRes.Status != "applied" {
		t.Fatalf("progress revival = %+v, want applied", reviveRes)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT position_ms, deleted, seq FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 550`,
		account, profile).Scan(&position, &deleted, &reviveRes.Seq); err != nil {
		t.Fatal(err)
	}
	if position != 9000 || deleted {
		t.Fatalf("after revival = position %d deleted %v, want 9000/false", position, deleted)
	}

	// Delete without baseSeq, then revive without baseSeq also works by LWW.
	add2 := mkADRProgressOp(profile, 551)
	if r := pushOne(t, svc, account, add2); r.Status != "applied" {
		t.Fatalf("second progress add = %+v, want applied", r)
	}
	if r := pushOne(t, svc, account, mkADRProgressDelete(profile, 551, baseFields())); r.Status != "applied" {
		t.Fatalf("second progress delete = %+v, want applied", r)
	}
	revive2 := mkADRProgressOp(profile, 551)
	revive2.Fields["positionMs"] = float64(1234)
	if r := pushOne(t, svc, account, revive2); r.Status != "applied" {
		t.Fatalf("second progress revival = %+v, want applied", r)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT position_ms, deleted FROM user_progress
		 WHERE account_id = $1 AND profile_id = $2 AND tmdb_id = 551`,
		account, profile).Scan(&position, &deleted); err != nil {
		t.Fatal(err)
	}
	if position != 1234 || deleted {
		t.Fatalf("second revival = position %d deleted %v, want 1234/false", position, deleted)
	}

	// Stale epoch delete is rejected.
	otherAccount := newUUID()
	_, otherProfile := seedProfile(t, svc, otherAccount, nil)
	otherAdd := mkADRProgressOp(otherProfile, 550)
	if r := pushOne(t, svc, otherAccount, otherAdd); r.Status != "applied" {
		t.Fatalf("stale-epoch progress add = %+v, want applied", r)
	}
	mustExec(t, `UPDATE profiles SET data_epoch = 2 WHERE account_id = $1 AND profile_id = $2`,
		otherAccount, otherProfile)
	staleEpoch := mkADRProgressDelete(otherProfile, 550, baseDeleteFieldsFor(otherProfile))
	if r := pushOne(t, svc, otherAccount, staleEpoch); r.Status != "rejected" || r.Code != CodeStaleEpoch {
		t.Fatalf("stale epoch progress delete = %+v, want rejected %s", r, CodeStaleEpoch)
	}
}
