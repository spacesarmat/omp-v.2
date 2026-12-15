package userdata

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// ---- helpers mirroring the client wire shapes (types.ts compositeKey) ----

func composite(parts ...any) string {
	buf, err := json.Marshal(parts)
	if err != nil {
		panic(err)
	}
	return string(buf)
}

func watchlistKey(profileID uuid.UUID, tmdbID int) string {
	return composite(profileID.String(), "movie", tmdbID)
}

func mkWatchlistOp(opID string, entityKey string, tmdbID int, addedAt int64) PushOp {
	return PushOp{
		OpID:      opID,
		Entity:    "watchlist",
		EntityKey: entityKey,
		Fields: map[string]any{
			"profileId": strings.Split(entityKey, "\",\"")[0][1:],
			"mediaType": "movie",
			"tmdbId":    float64(tmdbID),
			"addedAt":   float64(addedAt),
		},
	}
}

func newSvc(t *testing.T) *Service {
	t.Helper()
	return NewService(testPool)
}

func TestPushOpIdIdempotence(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 7)

	op := mkWatchlistOp(uuid.NewString(), key, 7, 1000)
	resp, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 0, Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("push: %v", err)
	}
	if len(resp.Results) != 1 || resp.Results[0].Status != "applied" || resp.Results[0].Seq != 1 {
		t.Fatalf("first push result = %+v, want applied seq 1", resp.Results)
	}
	if resp.Cursor != 1 {
		t.Fatalf("push cursor = %d, want 1", resp.Cursor)
	}

	// Retry of the SAME opId: cached result, no second revision (rule 2).
	resp2, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 1, Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("retry push: %v", err)
	}
	if resp2.Results[0].Status != "applied" || resp2.Results[0].Seq != resp.Results[0].Seq {
		t.Fatalf("retry result = %+v, want the cached applied seq", resp2.Results[0])
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("watchlist rows = %d, want 1 (no second revision)", rows)
	}
}

func TestPushLwwBySeq(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 9)

	// Device A adds (seq 1).
	opA1 := mkWatchlistOp(uuid.NewString(), key, 9, 100)
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{opA1}}); err != nil {
		t.Fatal(err)
	}
	// Device B updates bound to seq 1 -> applied (seq 2).
	opB := mkWatchlistOp(uuid.NewString(), key, 9, 200)
	opB.BaseSeq = ptr(int64(1))
	respB, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{opB}})
	if err != nil {
		t.Fatal(err)
	}
	if respB.Results[0].Status != "applied" || respB.Results[0].Seq != 2 {
		t.Fatalf("B result = %+v, want applied seq 2", respB.Results[0])
	}
	// Device A updates with a STALE baseSeq=1 -> conflict, server = B's state.
	opA2 := mkWatchlistOp(uuid.NewString(), key, 9, 300)
	opA2.BaseSeq = ptr(int64(1))
	respA, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{opA2}})
	if err != nil {
		t.Fatal(err)
	}
	r := respA.Results[0]
	if r.Status != "conflict" {
		t.Fatalf("stale update status = %q, want conflict", r.Status)
	}
	if r.Server == nil {
		t.Fatal("conflict without server state")
	}
	if got := toNum(r.Server["addedAt"]); got != 200 {
		t.Fatalf("server addedAt = %v, want the winning 200", got)
	}
}

func TestHistoryAppendOnly(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	epoch := "1"

	mkEvent := func(opID string) PushOp {
		eventID := newUUID()
		return PushOp{
			OpID:      opID,
			Entity:    "history",
			EntityKey: eventID.String(),
			Fields: map[string]any{
				"profileId":  profile.String(),
				"mediaType":  "movie",
				"tmdbId":     float64(0),
				"season":     float64(0),
				"episode":    float64(0),
				"positionMs": float64(1000),
				"durationMs": float64(60000),
				"completed":  false,
				"startedAt":  float64(1),
				"deviceId":   "dev-1",
			},
			ProfileDataEpoch: &epoch,
		}
	}
	op1, op2 := mkEvent(uuid.NewString()), mkEvent(uuid.NewString())
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op1, op2}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" || resp.Results[1].Status != "applied" {
		t.Fatalf("history results = %+v, want both applied", resp.Results)
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_history WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 2 {
		t.Fatalf("history rows = %d, want 2 (append-only, one per event)", rows)
	}
	// Re-pushing op1 is idempotent: no third row, same seq.
	resp2, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op1}})
	if err != nil {
		t.Fatal(err)
	}
	if resp2.Results[0].Seq != resp.Results[0].Seq {
		t.Fatalf("history retry seq = %d, want cached %d", resp2.Results[0].Seq, resp.Results[0].Seq)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_history WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 2 {
		t.Fatalf("history rows after retry = %d, want 2", rows)
	}
}

func TestTombstoneDeliveredInPull(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 11)

	add := mkWatchlistOp(uuid.NewString(), key, 11, 100)
	del := mkWatchlistOp(uuid.NewString(), key, 11, 200)
	del.Deleted = ptr(true)
	del.BaseSeq = ptr(int64(1))
	pushResp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{add, del}})
	if err != nil {
		t.Fatal(err)
	}
	if pushResp.Results[0].Seq != 1 || pushResp.Results[1].Seq != 2 {
		t.Fatalf("push results = %+v, want applied seq 1 and 2", pushResp.Results)
	}

	// Typed tables store the CURRENT state per key: pull delivers the latest
	// revision (the tombstone), collapsing the intermediate add - equivalent
	// for the LWW client (rule 12: the highest seq wins either way).
	pull, err := svc.Pull(ctx, account, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(pull.Changes) != 1 {
		t.Fatalf("pull changes = %d, want 1 (latest state per key)", len(pull.Changes))
	}
	if !pull.Changes[0].Deleted {
		t.Fatal("tombstone not delivered: deleted=false")
	}
	if pull.NextCursor != 2 || pull.HasMore {
		t.Fatalf("pull page = cursor %d hasMore %v, want cursor 2, no more",
			pull.NextCursor, pull.HasMore)
	}
	// Wire shape: entity/entityKey/fields/deleted/seq.
	if pull.Changes[0].Entity != "watchlist" {
		t.Fatalf("entity = %q, want watchlist", pull.Changes[0].Entity)
	}
	if pull.Changes[0].EntityKey != key {
		t.Fatalf("entityKey = %q, want %q", pull.Changes[0].EntityKey, key)
	}
	if pull.Changes[0].Fields["deleted"] != true {
		t.Fatalf("tombstone fields.deleted = %v, want true", pull.Changes[0].Fields["deleted"])
	}
	// A cursor before the tombstone does not redeliver it.
	pull2, err := svc.Pull(ctx, account, 2, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(pull2.Changes) != 0 {
		t.Fatalf("second pull changes = %d, want 0 (cursor at the tombstone seq)", len(pull2.Changes))
	}
}

func TestUnknownEntityRejected(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	resp, err := svc.Push(ctx, newUUID(), PushRequest{Ops: []PushOp{{
		OpID: uuid.NewString(), Entity: "bogus", EntityKey: "k", Fields: map[string]any{},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Results[0]
	if r.Status != "rejected" || r.Code != CodeEntityUnknown {
		t.Fatalf("result = %+v, want rejected %s", r, CodeEntityUnknown)
	}
}

func TestProgressEpochRequired(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	profile := newUUID()
	key := composite(profile.String(), "movie", 550, 0, 0)
	op := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "progress",
		EntityKey: key,
		Fields: map[string]any{
			"positionMs": float64(5000), "durationMs": float64(60000), "completed": false,
		},
	}
	resp, err := svc.Push(ctx, newUUID(), PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Code != CodeEpochRequired {
		t.Fatalf("code = %q, want %s", resp.Results[0].Code, CodeEpochRequired)
	}
}

func TestFamilyProfileRejected(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	resp, err := svc.Push(ctx, newUUID(), PushRequest{Ops: []PushOp{{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: FamilyProfileID.String(),
		Fields:    map[string]any{"name": "Family"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Code != CodeFamilyReadOnly {
		t.Fatalf("code = %q, want %s", resp.Results[0].Code, CodeFamilyReadOnly)
	}
}

func TestPushBatchLimit(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	ops := make([]PushOp, MaxPushOps+1)
	for i := range ops {
		ops[i] = PushOp{OpID: uuid.NewString(), Entity: "prefs",
			EntityKey: composite(newUUID().String(), "k"), Fields: map[string]any{}}
	}
	if _, err := svc.Push(ctx, newUUID(), PushRequest{Ops: ops}); !errors.Is(err, ErrBatchTooLarge) {
		t.Fatalf("err = %v, want ErrBatchTooLarge", err)
	}
}

func TestPushBodyLimit(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	pad := strings.Repeat("x", 2000) // 200 ops x ~2 KiB > 256 KiB
	ops := make([]PushOp, MaxPushOps)
	for i := range ops {
		ops[i] = PushOp{OpID: uuid.NewString(), Entity: "prefs",
			EntityKey: composite(newUUID().String(), "k"),
			Fields:    map[string]any{"pad": pad}}
	}
	if _, err := svc.Push(ctx, newUUID(), PushRequest{Ops: ops}); !errors.Is(err, ErrBodyTooLarge) {
		t.Fatalf("err = %v, want ErrBodyTooLarge", err)
	}
}

func TestPullCursorBeyondLastSeqEmpty(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	if _, err := svc.Push(ctx, account, PushRequest{
		Ops: []PushOp{mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 3), 3, 1)},
	}); err != nil {
		t.Fatal(err)
	}
	pull, err := svc.Pull(ctx, account, 999, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(pull.Changes) != 0 || pull.HasMore || pull.NextCursor != 999 {
		t.Fatalf("pull = %+v, want empty page at the given cursor", pull)
	}
}

func TestBootstrapSnapshotLatestPerKey(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 13)

	add := mkWatchlistOp(uuid.NewString(), key, 13, 100)
	del := mkWatchlistOp(uuid.NewString(), key, 13, 200)
	del.Deleted = ptr(true)
	del.BaseSeq = ptr(int64(1))
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{add, del}}); err != nil {
		t.Fatal(err)
	}

	bs, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	rows := bs.Snapshot["watchlist"]
	if len(rows) != 1 {
		t.Fatalf("snapshot watchlist rows = %d, want 1 (latest per key)", len(rows))
	}
	if rows[0]["deleted"] != true {
		t.Fatalf("bootstrap latest deleted = %v, want true (tombstone is latest)", rows[0]["deleted"])
	}
	if bs.Cursor != 2 {
		t.Fatalf("bootstrap cursor = %d, want 2", bs.Cursor)
	}
}

func ptr[T any](v T) *T { return &v }
