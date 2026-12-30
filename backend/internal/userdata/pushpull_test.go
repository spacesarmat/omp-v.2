package userdata

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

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
	pull, err := svc.Pull(ctx, account, 0, 10, 0)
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
	pull2, err := svc.Pull(ctx, account, 2, 10, 0)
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

// A cursor beyond last_seq signals full resync, NOT an empty page: every
// server-issued cursor is <= last_seq and last_seq only drops on a privacy
// wipe, so an ahead cursor means a pre-wipe device (which would otherwise
// keep deleted local rows and miss post-wipe revisions) or a broken client
// - both must bootstrap (Greptile PR #46 P1; replaces the old empty-page
// contract). A cursor AT last_seq still gets the empty page.
func TestPullCursorBeyondLastSeqFullResync(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	if _, err := svc.Push(ctx, account, PushRequest{
		Ops: []PushOp{mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 3), 3, 1)},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Pull(ctx, account, 999, 10, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("pull beyond last_seq = %v, want ErrFullResyncRequired", err)
	}
	// Boundary: cursor == last_seq proceeds with an empty page.
	pull, err := svc.Pull(ctx, account, 1, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pull.Changes) != 0 || pull.HasMore || pull.NextCursor != 1 {
		t.Fatalf("pull at last_seq = %+v, want empty page at the given cursor", pull)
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
	if rows[0]["seq"] != int64(2) {
		t.Fatalf("bootstrap watchlist seq = %v, want 2 (revival binding)", rows[0]["seq"])
	}
	// Cursor 2: the two watchlist ops only - the server-side first-profile
	// guarantee was removed (ADR-030 phase 2), so nothing else commits.
	if bs.Cursor != 2 {
		t.Fatalf("bootstrap cursor = %d, want 2 (the 2 watchlist ops)", bs.Cursor)
	}
}

// ---- CodeRabbit PR #42 regressions (one test per Major finding) ----

// Finding 1: pull/bootstrap must emit the client key fields - history rows
// are keyed by eventId and prefs rows by key (schema.ts keyPath); without
// them the client apply transaction aborts.
func TestPullWireFieldsEventIdAndPrefsKey(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	eventID := newUUID()
	histOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "history",
		EntityKey: eventID.String(),
		Fields: map[string]any{
			"profileId":  profile.String(),
			"mediaType":  "movie",
			"tmdbId":     float64(123),
			"season":     float64(0),
			"episode":    float64(0),
			"positionMs": float64(1000),
			"durationMs": float64(60000),
			"completed":  false,
			"startedAt":  float64(1),
			"deviceId":   "dev-1",
		},
		ProfileDataEpoch: ptr("1"),
	}
	prefOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "prefs",
		EntityKey: composite(profile.String(), "theme"),
		Fields:    map[string]any{"value": map[string]any{"mode": "dark"}},
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{histOp, prefOp}}); err != nil {
		t.Fatal(err)
	}

	pull, err := svc.Pull(ctx, account, 0, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var hist, prefs map[string]any
	for _, ch := range pull.Changes {
		switch ch.Entity {
		case "history":
			hist = ch.Fields
		case "prefs":
			prefs = ch.Fields
		}
	}
	if hist == nil || prefs == nil {
		t.Fatalf("pull changes = %+v, want history and prefs rows", pull.Changes)
	}
	if got := hist["eventId"]; got != eventID.String() {
		t.Fatalf("history fields.eventId = %v, want %q (client keys the store by eventId)", got, eventID.String())
	}
	if _, ok := hist["id"]; ok {
		t.Fatal("history fields leak the column name id")
	}
	if hist["deviceId"] != "dev-1" {
		t.Fatalf("history fields.deviceId = %v, want dev-1", hist["deviceId"])
	}
	if got := prefs["key"]; got != "theme" {
		t.Fatalf("prefs fields.key = %v, want theme (client keys the store by [profileId, key])", got)
	}
	if _, ok := prefs["prefKey"]; ok {
		t.Fatal("prefs fields leak the column name prefKey")
	}
}

// Finding 10: nullable columns (profile avatar/maturity_rating/pin_hash,
// history ended_at/device_id) must be absent from the wire when NULL - a
// typed nil is not a nil interface and must never surface as "<nil>".
func TestNullablesOmittedFromWire(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	profOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields:    map[string]any{"name": "Main", "kind": "adult"},
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{profOp}}); err != nil {
		t.Fatal(err)
	}
	pull, err := svc.Pull(ctx, account, 0, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var prof map[string]any
	for _, ch := range pull.Changes {
		if ch.Entity == "profile" {
			prof = ch.Fields
		}
	}
	if prof == nil {
		t.Fatal("profile row not delivered")
	}
	for _, absent := range []string{"avatar", "maturityRating", "pinHash"} {
		if _, ok := prof[absent]; ok {
			t.Fatalf("NULL profile.%s present on the wire: %v", absent, prof[absent])
		}
	}
	if prof["name"] != "Main" || prof["kind"] != "adult" {
		t.Fatalf("profile fields = %+v, want name/kind present", prof)
	}
}

// Finding 10 (read path, nullable columns): rows stored with SQL NULL in
// history ended_at/device_id and torrent category/last_used_at deliver those
// fields as ABSENT - the scan must not fail on NULL and must not surface
// "<nil>". Seeded directly so the assertion covers the scan path (the push
// write path is a separate concern).
func TestNullableHistoryAndTorrentColumnsAbsentFromWire(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	eventID := newUUID()

	// A history row with NULL ended_at and device_id (an event that has not
	// ended yet - both are optional on the client).
	if _, err := testPool.Exec(ctx,
		`INSERT INTO user_history (account_id, id, profile_id, media_type, tmdb_id, season, episode,
		  position_ms, duration_ms, completed, started_at, ended_at, device_id, data_epoch, seq)
		 VALUES ($1, $2, $3, 'movie', 550, 0, 0, 1000, 60000, false, now(), NULL, NULL, 1, 1)`,
		account, eventID, profile); err != nil {
		t.Fatal(err)
	}
	// A torrent row with NULL category and last_used_at.
	if _, err := testPool.Exec(ctx,
		`INSERT INTO torrents (account_id, infohash, title, size_bytes, category, metadata_conflict,
		  added_at, last_used_at, deleted, seq)
		 VALUES ($1, 'seedhash', 'T', 1024, NULL, false, now(), NULL, false, 2)`,
		account); err != nil {
		t.Fatal(err)
	}

	pull, err := svc.Pull(ctx, account, 0, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var hist, torrent map[string]any
	for _, ch := range pull.Changes {
		switch ch.Entity {
		case "history":
			hist = ch.Fields
		case "torrent":
			torrent = ch.Fields
		}
	}
	if hist == nil || torrent == nil {
		t.Fatalf("pull changes = %+v, want history and torrent rows", pull.Changes)
	}
	for _, absent := range []string{"endedAt", "deviceId"} {
		if _, ok := hist[absent]; ok {
			t.Fatalf("NULL history.%s present on the wire: %v (%T)", absent, hist[absent], hist[absent])
		}
	}
	if hist["eventId"] != eventID.String() {
		t.Fatalf("history fields.eventId = %v, want %q", hist["eventId"], eventID.String())
	}
	if _, ok := hist["startedAt"]; !ok {
		t.Fatal("non-NULL startedAt missing from the wire fields")
	}
	for _, absent := range []string{"category", "lastUsedAt"} {
		if _, ok := torrent[absent]; ok {
			t.Fatalf("NULL torrent.%s present on the wire: %v (%T)", absent, torrent[absent], torrent[absent])
		}
	}
	if torrent["title"] != "T" {
		t.Fatalf("torrent fields.title = %v, want T", torrent["title"])
	}
}

// Finding 2: noncanonical entity keys are rejected per-op (spec rule 7),
// never handed to PostgreSQL as a whole-batch error that rolls back valid ops.
func TestNoncanonicalKeyRejectedPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	mk := func(opID, entityKey string, fields map[string]any) PushOp {
		return PushOp{OpID: opID, Entity: "watchlist", EntityKey: entityKey, Fields: fields}
	}
	badUUID := mk(uuid.NewString(), composite("not-a-uuid", "movie", 7),
		map[string]any{"mediaType": "movie", "tmdbId": float64(7)})
	badMedia := mk(uuid.NewString(), composite(profile.String(), "book", 7),
		map[string]any{"mediaType": "book", "tmdbId": float64(7)})
	badStrID := mk(uuid.NewString(), composite(profile.String(), "movie", "7"),
		map[string]any{"mediaType": "movie", "tmdbId": float64(7)})
	badOverflow := mk(uuid.NewString(), composite(profile.String(), "movie", 3000000000),
		map[string]any{"mediaType": "movie", "tmdbId": float64(3000000000)})
	good := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 7), 7, 100)

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{badUUID, badMedia, badStrID, badOverflow, good}})
	if err != nil {
		t.Fatalf("push with noncanonical keys must not fail the batch: %v", err)
	}
	results := resp.Results
	if len(results) != 5 {
		t.Fatalf("results = %d, want 5", len(results))
	}
	for i, r := range results[:4] {
		if r.Status != "rejected" || r.Code != CodeEntityUnknown {
			t.Fatalf("bad op %d = %+v, want rejected %s", i, r, CodeEntityUnknown)
		}
	}
	if results[4].Status != "applied" || results[4].Seq != 1 {
		t.Fatalf("valid op = %+v, want applied seq 1 (batch not rolled back)", results[4])
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("watchlist rows = %d, want 1", rows)
	}
}

// Finding 3: the stored owner is resolved from the key parts for
// profile-scoped entities and validated by value - a family-profile key part
// is rejected even when fields.profileId is omitted; an unparseable payload
// owner (history) is a per-op rejection.
func TestFamilyOwnerFromKeyPart(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// watchlist keyed under the family profile, no fields.profileId.
	famOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "watchlist",
		EntityKey: composite(FamilyProfileID.String(), "movie", 5),
		Fields:    map[string]any{"mediaType": "movie", "tmdbId": float64(5), "addedAt": float64(1)},
	}
	// history with an unparseable payload owner.
	badHist := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "history",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId": "not-a-uuid", "mediaType": "movie",
			"tmdbId": float64(0), "season": float64(0), "episode": float64(0),
			"positionMs": float64(0), "durationMs": float64(0),
			"completed": false, "startedAt": float64(1),
		},
		ProfileDataEpoch: ptr("1"),
	}
	good := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 5), 5, 1)

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{famOp, badHist, good}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeFamilyReadOnly {
		t.Fatalf("family key part = %+v, want rejected %s", r, CodeFamilyReadOnly)
	}
	if r := resp.Results[1]; r.Status != "rejected" || r.Code != CodeEntityUnknown {
		t.Fatalf("unparseable history owner = %+v, want rejected %s", r, CodeEntityUnknown)
	}
	if r := resp.Results[2]; r.Status != "applied" {
		t.Fatalf("valid op = %+v, want applied", r)
	}
}

// Finding 4: the epoch is parsed and validated up front; a stale-epoch replay
// is rejected PROFILE_DATA_STALE_EPOCH even when the opId is cached (rule 2
// exception); the validated epoch - never a default - is what gets stored.
func TestEpochStaleBeforeCachedResult(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// Create the profile row (data_epoch defaults to 1).
	profOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields:    map[string]any{"name": "Main", "kind": "adult"},
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{profOp}}); err != nil {
		t.Fatal(err)
	}

	progressKey := composite(profile.String(), "movie", 550, 0, 0)
	mkProgress := func(opID, epoch string) PushOp {
		return PushOp{
			OpID:      opID,
			Entity:    "progress",
			EntityKey: progressKey,
			Fields: map[string]any{
				"positionMs": float64(5000), "durationMs": float64(60000), "completed": false,
			},
			ProfileDataEpoch: ptr(epoch),
		}
	}

	// Invalid epochs are rejected up front.
	for _, bad := range []string{"", "abc", "0", "-3"} {
		resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{mkProgress(uuid.NewString(), bad)}})
		if err != nil {
			t.Fatal(err)
		}
		if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeEpochRequired {
			t.Fatalf("epoch %q = %+v, want rejected %s", bad, r, CodeEpochRequired)
		}
	}

	// Current epoch applied; the validated value lands in the row.
	op := mkProgress(uuid.NewString(), "1")
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("epoch 1 op = %+v, want applied", resp.Results[0])
	}
	var stored int64
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch FROM user_progress WHERE account_id = $1 AND tmdb_id = 550`,
		account).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != 1 {
		t.Fatalf("stored data_epoch = %d, want 1", stored)
	}

	// Profile deletion bumps the generation IN THE COMMIT ITSELF (re-review:
	// the client sends its existing dataEpoch with the delete, so the server
	// must not keep it). Replay of the CACHED op is now stale and must be
	// rejected, not acknowledged (rule 2 exception).
	delProf := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields:    map[string]any{"name": "Main", "kind": "adult", "dataEpoch": "1"},
		Deleted:   ptr(true),
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{delProf}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("profile delete = %+v, want applied", resp.Results[0])
	}
	var epochAfterDelete int64
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&epochAfterDelete); err != nil {
		t.Fatal(err)
	}
	if epochAfterDelete != 2 {
		t.Fatalf("epoch after delete = %d, want 2 (client copy 1 + server bump)", epochAfterDelete)
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeStaleEpoch {
		t.Fatalf("stale replay = %+v, want rejected %s (cached result must not win)", r, CodeStaleEpoch)
	}
	// A fresh op on the same stale epoch is stale too.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{mkProgress(uuid.NewString(), "1")}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeStaleEpoch {
		t.Fatalf("fresh stale op = %+v, want rejected %s", r, CodeStaleEpoch)
	}
	// The current generation (the bumped one) is accepted and stored.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{mkProgress(uuid.NewString(), "2")}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("epoch 2 op = %+v, want applied", resp.Results[0])
	}
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch FROM user_progress WHERE account_id = $1 AND tmdb_id = 550`,
		account).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != 2 {
		t.Fatalf("stored data_epoch = %d, want the validated 2", stored)
	}
}

// Finding 5: revival is gated against the CURRENT tombstone independently of
// the generic row state: a revive without a matching live tombstone (absent,
// live, or a stale baseSeq) is STALE_REVIVAL, and add never bypasses a
// tombstone. Revival is an explicit re-add WITHIN intent "add": any other
// intent stays TOMBSTONED even with a matching baseSeq.
func TestReviveGating(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// Key A: add -> delete -> revive bound to the tombstone seq.
	keyA := watchlistKey(profile, 21)
	addA := mkWatchlistOp(uuid.NewString(), keyA, 21, 100)
	delA := mkWatchlistOp(uuid.NewString(), keyA, 21, 200)
	delA.Deleted = ptr(true)
	delA.BaseSeq = ptr(int64(1))
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{addA, delA}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" || resp.Results[1].Status != "applied" {
		t.Fatalf("add/delete results = %+v, want both applied", resp.Results)
	}
	tombSeq := resp.Results[1].Seq

	// Stale baseSeq -> STALE_REVIVAL.
	revStale := mkWatchlistOp(uuid.NewString(), keyA, 21, 300)
	revStale.Revive = ptr(true)
	revStale.BaseSeq = ptr(tombSeq - 1)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revStale}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeStaleRevival {
		t.Fatalf("revive with stale baseSeq = %+v, want rejected %s", r, CodeStaleRevival)
	}

	// Revive without baseSeq -> STALE_REVIVAL (unbound).
	revNoBase := mkWatchlistOp(uuid.NewString(), keyA, 21, 400)
	revNoBase.Revive = ptr(true)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revNoBase}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeStaleRevival {
		t.Fatalf("revive without baseSeq = %+v, want rejected %s", r, CodeStaleRevival)
	}

	// Revive on a key with no row -> STALE_REVIVAL (independent of hasRow).
	revAbsent := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 22), 22, 500)
	revAbsent.Revive = ptr(true)
	revAbsent.BaseSeq = ptr(int64(99))
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revAbsent}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeStaleRevival {
		t.Fatalf("revive on absent key = %+v, want rejected %s", r, CodeStaleRevival)
	}

	// Revive with a non-add intent is not an explicit re-add: even bound to
	// the current tombstone it stays TOMBSTONED (re-review: revival only
	// within intent "add").
	revUpdate := mkWatchlistOp(uuid.NewString(), keyA, 21, 550)
	revUpdate.Revive = ptr(true)
	revUpdate.Intent = "update"
	revUpdate.BaseSeq = ptr(tombSeq)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revUpdate}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("revive with update intent = %+v, want rejected %s", r, CodeTombstoned)
	}

	// Correct revive: explicit add bound to the tombstone seq -> applied,
	// row live again.
	revOK := mkWatchlistOp(uuid.NewString(), keyA, 21, 600)
	revOK.Revive = ptr(true)
	revOK.Intent = "add"
	revOK.BaseSeq = ptr(tombSeq)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revOK}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("valid revive = %+v, want applied", resp.Results[0])
	}
	var deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT deleted FROM user_watchlist WHERE account_id = $1 AND tmdb_id = 21`,
		account).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	if deleted {
		t.Fatal("revived row still deleted")
	}

	// Key B: add -> delete; a second add must hit TOMBSTONED, never create.
	keyB := watchlistKey(profile, 23)
	resp, err = svc.Push(ctx, account, PushRequest{
		Ops: []PushOp{mkWatchlistOp(uuid.NewString(), keyB, 23, 700)},
	})
	if err != nil {
		t.Fatal(err)
	}
	addSeqB := resp.Results[0].Seq
	delB := mkWatchlistOp(uuid.NewString(), keyB, 23, 800)
	delB.Deleted = ptr(true)
	delB.BaseSeq = ptr(addSeqB)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{delB}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("delete B = %+v, want applied", resp.Results[0])
	}
	addB2 := mkWatchlistOp(uuid.NewString(), keyB, 23, 900)
	addB2.Intent = "add"
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{addB2}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("add over tombstone = %+v, want rejected %s (add never bypasses it)", r, CodeTombstoned)
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 2 {
		t.Fatalf("watchlist rows = %d, want 2 (revived A + tombstoned B)", rows)
	}
}

// Finding 7: intent gates against the state at commit time - add is an
// atomic create-if-absent (conflict over a live record), update never creates
// (ENTITY_NOT_FOUND); the torrent entities keep their documented exceptions.
func TestIntentGates(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	key := watchlistKey(profile, 31)
	addOp := mkWatchlistOp(uuid.NewString(), key, 31, 100)
	addOp.Intent = "add"
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{addOp}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("add = %+v, want applied", resp.Results[0])
	}

	// add over a live record -> conflict (create-if-absent).
	add2 := mkWatchlistOp(uuid.NewString(), key, 31, 200)
	add2.Intent = "add"
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{add2}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" {
		t.Fatalf("add over live record = %+v, want conflict", r)
	}

	// update over an absent entity -> ENTITY_NOT_FOUND.
	missing := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 32), 32, 100)
	missing.Intent = "update"
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{missing}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeEntityNotFound {
		t.Fatalf("update over absent entity = %+v, want rejected %s", r, CodeEntityNotFound)
	}

	// update over an existing entity -> applied.
	upd := mkWatchlistOp(uuid.NewString(), key, 31, 300)
	upd.Intent = "update"
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{upd}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("update over live record = %+v, want applied", resp.Results[0])
	}

	// Torrent entities are not gated: an update to an absent torrent is an
	// accepted upsert (ADR-019 merge path, plan task 4.6).
	torrentOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrent",
		EntityKey: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Intent:    "update",
		Fields: map[string]any{
			"title": "T", "sizeBytes": float64(10), "addedAt": float64(1),
		},
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{torrentOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("torrent update over absent = %+v, want applied (not gated)", r)
	}

	// torrentMediaLinks likewise: update over an absent link is applied.
	linkOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrentMediaLinks",
		EntityKey: composite("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "movie", 550, 0, 0),
		Intent:    "update",
		Fields: map[string]any{
			"fileIndex": float64(0), "preferred": false, "addedAt": float64(1),
		},
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{linkOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("link update over absent = %+v, want applied (not gated)", r)
	}
}

// Finding 8: history is append-only - a second op with the same eventId
// conflicts with the winner instead of overwriting it (rule 4).
func TestHistoryAppendOnlyConflict(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	eventID := newUUID()
	mkEvent := func(opID string, pos float64) PushOp {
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
				"positionMs": pos,
				"durationMs": float64(60000),
				"completed":  false,
				"startedAt":  float64(1),
			},
			ProfileDataEpoch: ptr("1"),
		}
	}

	first := mkEvent(uuid.NewString(), 1000)
	second := mkEvent(uuid.NewString(), 2000)
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{first, second}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("first event = %+v, want applied", resp.Results[0])
	}
	r := resp.Results[1]
	if r.Status != "conflict" || r.Server == nil {
		t.Fatalf("second event = %+v, want conflict with the winner state", r)
	}
	if got := toNum(r.Server["positionMs"]); got != 1000 {
		t.Fatalf("winner positionMs = %v, want the first event's 1000", got)
	}
	var rows int
	var stored int64
	if err := testPool.QueryRow(ctx,
		`SELECT count(*), max(position_ms) FROM user_history WHERE account_id = $1`, account).
		Scan(&rows, &stored); err != nil {
		t.Fatal(err)
	}
	if rows != 1 || stored != 1000 {
		t.Fatalf("history rows = %d, position_ms = %d, want 1 row holding the winner 1000", rows, stored)
	}
}

// Finding 6: concurrent pushes of the same opId serialize on the per-account
// advisory lock: both deliveries resolve to the SAME applied seq and the row
// is written once (no sync_ops PK violation, no double revision).
func TestConcurrentSameOpIdPush(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 41)
	// sync_ops.op_id is a uuid column (client generates UUID opIds), so the
	// fixed id shared by both deliveries must be a valid UUID.
	op := mkWatchlistOp(newUUID().String(), key, 41, 100)

	const n = 2
	results := make([]PushResultItem, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
			if err != nil {
				errs[i] = err
				return
			}
			results[i] = resp.Results[0]
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("concurrent push did not finish (advisory lock deadlock?)")
	}
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("push %d: %v", i, errs[i])
		}
	}
	if results[0].Status != "applied" || results[1].Status != "applied" {
		t.Fatalf("results = %+v, want both applied", results)
	}
	if results[0].Seq != results[1].Seq {
		t.Fatalf("seqs differ: %d vs %d, want the same applied seq", results[0].Seq, results[1].Seq)
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("watchlist rows = %d, want 1 (single revision)", rows)
	}
}

// Finding 9: paged pull over the snapshot transaction still delivers pages
// in ascending seq order with a correct NextCursor/HasMore.
func TestPullPagingAscending(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	ops := make([]PushOp, 0, 3)
	for i, tmdb := range []int{51, 52, 53} {
		ops = append(ops, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, tmdb), tmdb, int64(100+i)))
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: ops}); err != nil {
		t.Fatal(err)
	}

	page1, err := svc.Pull(ctx, account, 0, 2, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page1.Changes) != 2 || !page1.HasMore || page1.NextCursor != 2 {
		t.Fatalf("page1 = %+v, want 2 changes, hasMore, cursor 2", page1)
	}
	if page1.Changes[0].Seq != 1 || page1.Changes[1].Seq != 2 {
		t.Fatalf("page1 seqs = %d,%d, want 1,2", page1.Changes[0].Seq, page1.Changes[1].Seq)
	}
	page2, err := svc.Pull(ctx, account, page1.NextCursor, 2, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page2.Changes) != 1 || page2.HasMore || page2.NextCursor != 3 {
		t.Fatalf("page2 = %+v, want 1 change, no more, cursor 3", page2)
	}
	if page2.Changes[0].Seq != 3 {
		t.Fatalf("page2 seq = %d, want 3", page2.Changes[0].Seq)
	}
}

// Finding 12: bootstrap snapshot rows for torrent/torrentMediaLinks carry
// the server seq INSIDE the row - the client applies bootstrap rows as-is,
// and revival binds to the tombstone seq it saw (rule 11).
func TestBootstrapTorrentRowsCarrySeq(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	torrentOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrent",
		EntityKey: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		Intent:    "add",
		Fields: map[string]any{
			"title": "T", "sizeBytes": float64(1024), "addedAt": float64(1),
		},
	}
	linkOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrentMediaLinks",
		EntityKey: composite("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "movie", 550, 0, 0),
		Intent:    "add",
		Fields: map[string]any{
			"fileIndex": float64(0), "preferred": false, "addedAt": float64(1),
		},
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{torrentOp, linkOp}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" || resp.Results[1].Status != "applied" {
		t.Fatalf("push results = %+v, want both applied", resp.Results)
	}

	bs, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	rows := bs.Snapshot["torrents"]
	if len(rows) != 1 {
		t.Fatalf("snapshot torrents = %d rows, want 1", len(rows))
	}
	if got, ok := rows[0]["seq"].(int64); !ok || got != resp.Results[0].Seq {
		t.Fatalf("torrent bootstrap seq = %v (%T), want %d", rows[0]["seq"], rows[0]["seq"], resp.Results[0].Seq)
	}
	lrows := bs.Snapshot["torrentMediaLinks"]
	if len(lrows) != 1 {
		t.Fatalf("snapshot torrentMediaLinks = %d rows, want 1", len(lrows))
	}
	if got, ok := lrows[0]["seq"].(int64); !ok || got != resp.Results[1].Seq {
		t.Fatalf("link bootstrap seq = %v (%T), want %d", lrows[0]["seq"], lrows[0]["seq"], resp.Results[1].Seq)
	}
}

// Re-review (YRCW-C): the profile data generation is server-owned - an edit
// never replaces data_epoch or progress_history_wiped (a device queuing an
// edit with an older epoch copy must not lower the stored generation); the
// INSERT path keeps the client's values.
func TestProfileEditKeepsServerEpoch(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// Insert path keeps the client's values.
	profOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields: map[string]any{
			"name": "Main", "kind": "adult",
			"dataEpoch": "3", "progressHistoryWiped": false,
		},
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{profOp}}); err != nil {
		t.Fatal(err)
	}
	var storedEpoch int64
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&storedEpoch); err != nil {
		t.Fatal(err)
	}
	if storedEpoch != 3 {
		t.Fatalf("inserted data_epoch = %d, want the client's 3", storedEpoch)
	}

	// Simulate the server generation ahead of this device's copy: a
	// deletion bumped it elsewhere (the shipped client does not raise
	// epochs yet, so the edit below carries a stale copy).
	if _, err := testPool.Exec(ctx,
		`UPDATE profiles SET data_epoch = 7, progress_history_wiped = true
		 WHERE account_id = $1 AND profile_id = $2`, account, profile); err != nil {
		t.Fatal(err)
	}

	// A visibility edit with the OLD epoch applies but must not lower the
	// stored generation or clear the wipe marker.
	edit := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields: map[string]any{
			"name": "Renamed", "kind": "adult", "familyVisible": false,
			"dataEpoch": "1", "progressHistoryWiped": false,
		},
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{edit}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("profile edit = %+v, want applied", resp.Results[0])
	}
	var (
		epoch   int64
		wiped   bool
		name    string
		visible bool
	)
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch, progress_history_wiped, name, family_visible
		 FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&epoch, &wiped, &name, &visible); err != nil {
		t.Fatal(err)
	}
	if epoch != 7 {
		t.Fatalf("stored data_epoch = %d, want 7 (server-owned, an edit must not lower it)", epoch)
	}
	if !wiped {
		t.Fatal("progress_history_wiped was cleared by the edit; want true (server-owned)")
	}
	if name != "Renamed" || visible {
		t.Fatalf("edit not applied: name=%q familyVisible=%v", name, visible)
	}
}

// CodeRabbit EaUYn/EaUYt: committing a profile deletion must, in the SAME
// transaction, (a) wipe the profile's progress and history rows so later
// pull/bootstrap never redeliver pre-deletion data, (b) bump the data
// epoch, and (c) persist the wipe marker. The marker is server-owned, so a
// later revival keeps it: a device that pulls only after the revival still
// sees progressHistoryWiped=true and schedules the local wipe.
func TestProfileDeletionWipesProgressHistory(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// A profile at epoch 1 with committed progress and history.
	profOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields: map[string]any{
			"name": "Main", "kind": "adult", "dataEpoch": "1",
		},
	}
	progOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "progress",
		EntityKey: composite(profile.String(), "movie", 550, 0, 0),
		Fields: map[string]any{
			"positionMs": float64(5000), "durationMs": float64(60000),
			"completed": false,
		},
		ProfileDataEpoch: ptr("1"),
	}
	histOp := PushOp{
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
	}
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{profOp, progOp, histOp}}); err != nil {
		t.Fatal(err)
	}
	countRows := func(table string) int {
		var n int
		if err := testPool.QueryRow(ctx,
			"SELECT count(*) FROM "+table+" WHERE account_id = $1 AND profile_id = $2",
			account, profile).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := countRows("user_progress"); n != 1 {
		t.Fatalf("user_progress rows before deletion = %d, want 1", n)
	}
	if n := countRows("user_history"); n != 1 {
		t.Fatalf("user_history rows before deletion = %d, want 1", n)
	}

	// Commit the profile tombstone (the shipped client sends its own
	// stale dataEpoch with the delete).
	del := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Deleted:   ptr(true),
		Fields: map[string]any{
			"name": "Main", "kind": "adult", "dataEpoch": "1",
		},
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{del}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("profile deletion = %+v, want applied", resp.Results[0])
	}
	tombSeq := resp.Results[0].Seq

	// The wipe happened in the same transaction: no rows survive.
	if n := countRows("user_progress"); n != 0 {
		t.Fatalf("user_progress rows after deletion = %d, want 0 (wiped)", n)
	}
	if n := countRows("user_history"); n != 0 {
		t.Fatalf("user_history rows after deletion = %d, want 0 (wiped)", n)
	}
	// The epoch bumped and the wipe marker persisted on the tombstone.
	var epoch int64
	var wiped, deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch, progress_history_wiped, deleted
		 FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&epoch, &wiped, &deleted); err != nil {
		t.Fatal(err)
	}
	if epoch != 2 {
		t.Fatalf("data_epoch = %d, want 2 (bumped by the deletion)", epoch)
	}
	if !wiped {
		t.Fatal("progress_history_wiped = false, want true (wipe marker persisted)")
	}
	if !deleted {
		t.Fatal("deleted = false, want true (tombstone)")
	}

	// Bootstrap never redelivers the wiped rows; the profile tombstone
	// carries the marker. ONE profile row: the tombstone only - the
	// server-side first-profile generation was removed (ADR-030 phase 2),
	// so a tombstone-only account delivers its tombstone as-is. Identify
	// the tombstone by profileId, not by position.
	bs, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	if len(bs.Snapshot["progress"]) != 0 {
		t.Fatalf("bootstrap progress rows = %d, want 0 (wiped)", len(bs.Snapshot["progress"]))
	}
	if len(bs.Snapshot["history"]) != 0 {
		t.Fatalf("bootstrap history rows = %d, want 0 (wiped)", len(bs.Snapshot["history"]))
	}
	profRows := bs.Snapshot["profiles"]
	if len(profRows) != 1 {
		t.Fatalf("bootstrap profile rows = %d, want 1 (tombstone only - nothing recreated)", len(profRows))
	}
	var tombstone map[string]any
	for _, row := range profRows {
		if row["profileId"] == profile.String() {
			tombstone = row
		}
	}
	if tombstone == nil {
		t.Fatal("bootstrap snapshot lost the profile tombstone")
	}
	if tombstone["progressHistoryWiped"] != true {
		t.Fatalf("bootstrap profile progressHistoryWiped = %v, want true",
			tombstone["progressHistoryWiped"])
	}

	// Revival: an explicit re-add WITHIN intent "add" bound to the
	// tombstone seq. The revived profile keeps the bumped epoch and the
	// wipe marker (server-owned); the wiped rows stay gone.
	revive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(tombSeq),
		Fields: map[string]any{
			"name": "Main", "kind": "adult", "dataEpoch": "1",
		},
	}
	resp2, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{revive}})
	if err != nil {
		t.Fatal(err)
	}
	if resp2.Results[0].Status != "applied" {
		t.Fatalf("revival = %+v, want applied", resp2.Results[0])
	}
	if err := testPool.QueryRow(ctx,
		`SELECT data_epoch, progress_history_wiped, deleted
		 FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&epoch, &wiped, &deleted); err != nil {
		t.Fatal(err)
	}
	if deleted {
		t.Fatal("revived profile still deleted")
	}
	if epoch != 2 {
		t.Fatalf("data_epoch after revival = %d, want 2 (server-owned, the deletion bump survives)", epoch)
	}
	if !wiped {
		t.Fatal("progress_history_wiped cleared by the revival; want true (server-owned)")
	}
	if n := countRows("user_progress"); n != 0 {
		t.Fatalf("user_progress rows after revival = %d, want 0 (stays wiped)", n)
	}
	if n := countRows("user_history"); n != 0 {
		t.Fatalf("user_history rows after revival = %d, want 0 (stays wiped)", n)
	}

	// A device that pulls after BOTH commits gets the live profile with
	// the marker (LWW by seq: the revival revision is the latest), so it
	// still schedules the local wipe.
	pull, err := svc.Pull(ctx, account, 0, 20, 0)
	if err != nil {
		t.Fatal(err)
	}
	var latest *PullChange
	for i := range pull.Changes {
		c := &pull.Changes[i]
		if c.Entity != "profile" {
			continue
		}
		if latest == nil || c.Seq > latest.Seq {
			latest = c
		}
	}
	if latest == nil {
		t.Fatal("pull delivered no profile change")
	}
	if latest.Deleted {
		t.Fatal("latest profile change is still the tombstone after revival")
	}
	if latest.Fields["progressHistoryWiped"] != true {
		t.Fatalf("pulled profile progressHistoryWiped = %v, want true (device learns about the wipe)",
			latest.Fields["progressHistoryWiped"])
	}
}

// Re-review (YRCW-A): history/lists store the PARSED owner UUID - a
// urn:uuid: spelling must not fail the uuid column write (which would roll
// back the whole batch); the stored owner is the canonical UUID and pull
// delivers it in canonical form.
func TestHistoryAndListsOwnerUrnUuid(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	urn := "urn:uuid:" + profile.String()

	histOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "history",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId":  urn,
			"mediaType":  "movie",
			"tmdbId":     float64(603),
			"season":     float64(0),
			"episode":    float64(0),
			"positionMs": float64(1000),
			"durationMs": float64(60000),
			"completed":  false,
			"startedAt":  float64(1),
			"endedAt":    float64(2),
			"dataEpoch":  "1",
		},
		ProfileDataEpoch: ptr("1"),
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{histOp}})
	if err != nil {
		t.Fatalf("urn:uuid history push must not fail the batch: %v", err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("urn:uuid history op = %+v, want applied", resp.Results[0])
	}

	listOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId": urn,
			"name":      "Wishlist",
			"createdAt": float64(500),
		},
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{listOp}})
	if err != nil {
		t.Fatalf("urn:uuid lists push must not fail the batch: %v", err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("urn:uuid lists op = %+v, want applied", resp.Results[0])
	}

	// Both rows store the canonical owner UUID.
	var stored uuid.UUID
	if err := testPool.QueryRow(ctx,
		`SELECT profile_id FROM user_history WHERE account_id = $1`,
		account).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != profile {
		t.Fatalf("history owner = %s, want %s", stored, profile)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT profile_id FROM user_lists WHERE account_id = $1`,
		account).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != profile {
		t.Fatalf("lists owner = %s, want %s", stored, profile)
	}

	// Pull round-trip: the canonical owner reaches the wire.
	pull, err := svc.Pull(ctx, account, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	seenHistory, seenList := false, false
	for _, ch := range pull.Changes {
		switch ch.Entity {
		case "history":
			seenHistory = true
			if ch.Fields["profileId"] != profile.String() {
				t.Fatalf("pull history profileId = %v, want %s", ch.Fields["profileId"], profile.String())
			}
		case "lists":
			seenList = true
			if ch.Fields["profileId"] != profile.String() {
				t.Fatalf("pull lists profileId = %v, want %s", ch.Fields["profileId"], profile.String())
			}
		}
	}
	if !seenHistory || !seenList {
		t.Fatalf("pull delivered history=%v lists=%v, want both", seenHistory, seenList)
	}
}

// Re-review (YRCI): rule 6 - a cursor below retained_seq forces a full
// resync. Push rejects the WHOLE batch with ErrFullResyncRequired (nothing
// applied, no seq allocated); Pull signals inside its snapshot; a cursor
// equal to retained_seq proceeds on both. The purge job (rule 10) does not
// exist yet, so the test raises retained_seq directly.
func TestRetentionCursorGate(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	// One applied op: last_seq = 1, retention horizon still 0.
	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 41), 41, 100)
	resp, err := svc.Push(ctx, account, PushRequest{Cursor: 0, Ops: []PushOp{add}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("add = %+v, want applied", resp.Results[0])
	}

	// Purge simulation (rule 10): retained_seq rises to 1.
	if _, err := testPool.Exec(ctx,
		`UPDATE sync_seq SET retained_seq = 1 WHERE account_id = $1`, account); err != nil {
		t.Fatal(err)
	}

	// Push with a stale cursor applies NOTHING.
	stale := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 42), 42, 200)
	_, err = svc.Push(ctx, account, PushRequest{Cursor: 0, Ops: []PushOp{stale}})
	if !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("stale-cursor push err = %v, want ErrFullResyncRequired", err)
	}
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("watchlist rows = %d, want 1 (the stale push must apply nothing)", rows)
	}
	var lastSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT last_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&lastSeq); err != nil {
		t.Fatal(err)
	}
	if lastSeq != 1 {
		t.Fatalf("last_seq = %d, want 1 (the stale push must not allocate a seq)", lastSeq)
	}

	// Push with cursor == retained_seq proceeds.
	resp, err = svc.Push(ctx, account, PushRequest{Cursor: 1, Ops: []PushOp{stale}})
	if err != nil {
		t.Fatalf("cursor == retained_seq push must proceed: %v", err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("cursor == retained_seq push = %+v, want applied", resp.Results[0])
	}

	// Pull below the horizon -> full resync; at the horizon -> normal page.
	if _, err := svc.Pull(ctx, account, 0, 100, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("stale-cursor pull err = %v, want ErrFullResyncRequired", err)
	}
	pull, err := svc.Pull(ctx, account, 1, 100, 0)
	if err != nil {
		t.Fatalf("cursor == retained_seq pull must proceed: %v", err)
	}
	if len(pull.Changes) == 0 {
		t.Fatal("pull at retained_seq returned no changes, want the newer revision")
	}
}

func ptr[T any](v T) *T { return &v }

// Greptile P2 (security): a pull page is capped at MaxPushOps however large
// the requested limit is - one request can never load the whole account.
func TestPullLimitCappedAtMaxPushOps(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()

	const total = MaxPushOps + 50 // two pages: 200 + 50
	ops := make([]PushOp, 0, total)
	for i := 1; i <= total; i++ {
		ops = append(ops, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, i), i, int64(1000+i)))
	}

	first, err := svc.Push(ctx, account, PushRequest{Ops: ops[:MaxPushOps]})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range first.Results {
		if r.Status != "applied" {
			t.Fatalf("batch 1 result = %+v, want applied", r)
		}
	}
	second, err := svc.Push(ctx, account, PushRequest{Cursor: first.Cursor, Ops: ops[MaxPushOps:]})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range second.Results {
		if r.Status != "applied" {
			t.Fatalf("batch 2 result = %+v, want applied", r)
		}
	}

	// A deliberately absurd limit is capped: the page holds exactly
	// MaxPushOps rows and flags hasMore for the remaining 50.
	page, err := svc.Pull(ctx, account, 0, MaxPushOps*5000, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Changes) != MaxPushOps {
		t.Fatalf("page size = %d, want capped at %d", len(page.Changes), MaxPushOps)
	}
	if !page.HasMore {
		t.Fatal("hasMore = false with 50 rows left, want true")
	}

	// The backlog completes through nextCursor (limit 0 -> the default page).
	rest, err := svc.Pull(ctx, account, page.NextCursor, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rest.Changes) != total-MaxPushOps {
		t.Fatalf("second page = %d changes, want %d", len(rest.Changes), total-MaxPushOps)
	}
	if rest.HasMore {
		t.Fatal("hasMore = true on the last page, want false")
	}
}

// Greptile P2 / CodeRabbit YRCW: an op that omits an OPTIONAL timestamp
// (history endedAt - an event that has not ended yet; torrent lastUsedAt)
// stores SQL NULL and the wire omits it; a REQUIRED timestamp (history
// startedAt, NOT NULL) keeps the unchanged server-clock default. The server
// must never fabricate a time for an absent OPTIONAL timestamp.
func TestMissingTimestampsStoredAsNull(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()
	profile := newUUID()
	eventID := newUUID()

	histOp := PushOp{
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
			"startedAt":  float64(1),
			// endedAt and deviceId intentionally absent.
		},
		ProfileDataEpoch: ptr("1"),
	}
	torrentOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrent",
		EntityKey: "abcdef0123456789abcdef0123456789abcdef01",
		Intent:    "update",
		Fields: map[string]any{
			"title": "T", "sizeBytes": float64(1024), "addedAt": float64(2),
			// category and lastUsedAt intentionally absent.
		},
	}
	// A history event that omits the REQUIRED startedAt: the NOT NULL
	// column keeps the unchanged server-clock default (YRCW: "required
	// timestamp defaults unchanged") instead of failing the write.
	noStartOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "history",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId":  profile.String(),
			"mediaType":  "movie",
			"tmdbId":     float64(551),
			"season":     float64(0),
			"episode":    float64(0),
			"positionMs": float64(1),
			"durationMs": float64(60000),
			"completed":  false,
			// startedAt intentionally absent (NOT NULL column).
		},
		ProfileDataEpoch: ptr("1"),
	}
	pushStart := time.Now().UTC()
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{histOp, torrentOp, noStartOp}})
	pushEnd := time.Now().UTC()
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range resp.Results {
		if r.Status != "applied" {
			t.Fatalf("result = %+v, want applied", r)
		}
	}

	// The database stores NULL, not a fabricated clock value.
	var endedNull, deviceNull bool
	if err := testPool.QueryRow(ctx,
		`SELECT ended_at IS NULL, device_id IS NULL FROM user_history WHERE account_id = $1`,
		account).Scan(&endedNull, &deviceNull); err != nil {
		t.Fatal(err)
	}
	if !endedNull || !deviceNull {
		t.Fatalf("history ended_at/device_id NULL = %v/%v, want true/true", endedNull, deviceNull)
	}
	var lastUsedNull bool
	if err := testPool.QueryRow(ctx,
		`SELECT last_used_at IS NULL FROM torrents WHERE account_id = $1`,
		account).Scan(&lastUsedNull); err != nil {
		t.Fatal(err)
	}
	if !lastUsedNull {
		t.Fatal("torrent last_used_at NULL = false, want true")
	}
	// The required startedAt of the third op got the SERVER-CLOCK default:
	// read the stored timestamp and require it inside a window around the
	// Push call. IS NOT NULL alone would also accept a fabricated
	// Unix-epoch-zero value (CodeRabbit EaUYl).
	var started time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT started_at FROM user_history WHERE account_id = $1 AND tmdb_id = 551`,
		account).Scan(&started); err != nil {
		t.Fatal(err)
	}
	if started.Before(pushStart.Add(-10*time.Second)) || started.After(pushEnd.Add(10*time.Second)) {
		t.Fatalf("history.startedAt = %v, want the server clock inside the Push window [%v, %v]",
			started, pushStart, pushEnd)
	}

	// And the wire omits the NULLs while delivering the present timestamps.
	pull, err := svc.Pull(ctx, account, 0, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, ch := range pull.Changes {
		seen[ch.Entity] = true
		switch ch.Entity {
		case "history":
			for _, absent := range []string{"endedAt", "deviceId"} {
				if _, ok := ch.Fields[absent]; ok {
					t.Fatalf("NULL history.%s present on the wire: %v", absent, ch.Fields[absent])
				}
			}
			if _, ok := ch.Fields["startedAt"]; !ok {
				t.Fatal("non-NULL startedAt missing from the wire fields")
			}
		case "torrent":
			for _, absent := range []string{"category", "lastUsedAt"} {
				if _, ok := ch.Fields[absent]; ok {
					t.Fatalf("NULL torrent.%s present on the wire: %v", absent, ch.Fields[absent])
				}
			}
			if _, ok := ch.Fields["addedAt"]; !ok {
				t.Fatal("non-NULL addedAt missing from the wire fields")
			}
		}
	}
	if !seen["history"] || !seen["torrent"] {
		t.Fatalf("pull changes = %+v, want history and torrent rows", pull.Changes)
	}
}

func TestServiceCurrentSeq(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Fresh account: no sync_seq row yet -> the cursor is 0.
	got, err := svc.CurrentSeq(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	if got != 0 {
		t.Fatalf("CurrentSeq fresh account = %d, want 0", got)
	}

	// After a push batch the cursor equals the committed last_seq.
	profile := newUUID()
	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 11), 11, 1000)
	pushResp, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 0, Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	got, err = svc.CurrentSeq(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	if got != pushResp.Cursor || got <= 0 {
		t.Fatalf("CurrentSeq after push = %d, want push cursor %d (> 0)", got, pushResp.Cursor)
	}
}

// ---- ADR-030 phase 3 (task 3): push deviceId verification ----
//
// The verification gate is version-gated (D5.2/F4): ACTIVE only when the
// Service carries a minimum version AND the push declares X-Client-Version
// >= it. Dark launch: no client sends the header yet, so the gate is off by
// default and every existing push test stays green untouched. Under an
// active gate an unregistered/malformed deviceId - or a device-token
// principal pushing under someone else's deviceId (owner decision 3) -
// holds EVERY op of the batch with DEVICE_UNKNOWN: nothing commits, the
// response renders the current cursor/generation, and the client keeps the
// ops in its outbox (hold semantics, ADR-030 F4).

func TestVersionAtLeast(t *testing.T) {
	for _, tc := range []struct {
		client string
		min    string
		want   bool
	}{
		{"1.0.0", "1.0.0", true},
		{"1.2.0", "1.1.9", true},
		{"1.1.0", "1.2.0", false},
		{"", "1.0.0", false},
		{"abc", "1.0.0", false},
		{"1.0.0", "", false},
	} {
		if got := versionAtLeast(tc.client, tc.min); got != tc.want {
			t.Errorf("versionAtLeast(%q, %q) = %v, want %v", tc.client, tc.min, got, tc.want)
		}
	}
}

// TestPushDeviceVerifyGateDisabledByDefault: the gate is OFF unless
// SetDeviceVerifyMinVersion was called - an unregistered OR empty deviceId
// pushes as before (legacy; Review Focus 3). This is the dark-launch
// invariant every existing push test relies on.
func TestPushDeviceVerifyGateDisabledByDefault(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t) // no SetDeviceVerifyMinVersion: gate OFF
	account := newUUID()
	profile := newUUID()

	// Unregistered deviceId: applied (legacy).
	op1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 41), 41, 1700000000)
	resp1, err := svc.Push(ctx, account, PushRequest{
		DeviceID: newUUID().String(),
		Ops:      []PushOp{op1},
	})
	if err != nil {
		t.Fatalf("legacy unregistered push: %v", err)
	}
	if len(resp1.Results) != 1 || resp1.Results[0].Status != "applied" {
		t.Fatalf("legacy unregistered result = %+v, want applied", resp1.Results)
	}

	// Empty deviceId: applied too (legacy).
	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 42), 42, 1700000001)
	resp2, err := svc.Push(ctx, account, PushRequest{
		DeviceID: "",
		Cursor:   resp1.Cursor,
		Ops:      []PushOp{op2},
	})
	if err != nil {
		t.Fatalf("legacy empty-deviceId push: %v", err)
	}
	if len(resp2.Results) != 1 || resp2.Results[0].Status != "applied" {
		t.Fatalf("legacy empty-deviceId result = %+v, want applied", resp2.Results)
	}
}

// TestPushDeviceVerifyUnknownDeviceHoldsAllOps: under an active gate a push
// from an UNREGISTERED deviceId holds every op with DEVICE_UNKNOWN;
// sync_ops does not grow, the response carries the CURRENT cursor/
// generation, and no data row is written (Review Focus 4).
func TestPushDeviceVerifyUnknownDeviceHoldsAllOps(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	profile := newUUID()
	key := watchlistKey(profile, 51)

	// Baseline: one applied op pins the account's current cursor/seq and
	// gives sync_ops one cached row to compare against.
	base := mkWatchlistOp(uuid.NewString(), key, 51, 1700000000)
	respBase, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{base}})
	if err != nil {
		t.Fatalf("baseline push: %v", err)
	}
	if len(respBase.Results) != 1 || respBase.Results[0].Status != "applied" {
		t.Fatalf("baseline result = %+v, want applied", respBase.Results)
	}
	cursorBefore := respBase.Cursor
	var opsBefore int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM sync_ops WHERE account_id = $1`, account).Scan(&opsBefore); err != nil {
		t.Fatal(err)
	}
	if opsBefore != 1 {
		t.Fatalf("sync_ops rows before hold = %d, want 1 (the baseline op)", opsBefore)
	}

	// The gated push from an unregistered device: TWO ops, both held.
	held1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 52), 52, 1700000001)
	held2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 53), 53, 1700000002)
	resp, err := svc.Push(ctx, account, PushRequest{
		DeviceID:      newUUID().String(),
		clientVersion: "1.0.0",
		Cursor:        cursorBefore,
		Ops:           []PushOp{held1, held2},
	})
	if err != nil {
		t.Fatalf("hold push must answer, not error: %v", err)
	}
	if len(resp.Results) != 2 {
		t.Fatalf("hold results = %+v, want exactly 2", resp.Results)
	}
	for i, want := range []string{held1.OpID, held2.OpID} {
		r := resp.Results[i]
		if r.OpID != want || r.Status != "rejected" || r.Code != CodeDeviceUnknown {
			t.Fatalf("held result %d = %+v, want rejected %s for op %s", i, r, CodeDeviceUnknown, want)
		}
		if r.Seq != 0 {
			t.Fatalf("held result %d carries seq %d, want none", i, r.Seq)
		}
	}
	// Review Focus 4: nothing committed - the response renders the CURRENT
	// cursor/generation and no row was written.
	if resp.Cursor != cursorBefore {
		t.Fatalf("hold cursor = %d, want the current %d (nothing committed)", resp.Cursor, cursorBefore)
	}
	if resp.Generation != respBase.Generation {
		t.Fatalf("hold generation = %d, want the current %d", resp.Generation, respBase.Generation)
	}
	var opsAfter int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM sync_ops WHERE account_id = $1`, account).Scan(&opsAfter); err != nil {
		t.Fatal(err)
	}
	if opsAfter != opsBefore {
		t.Fatalf("sync_ops rows after hold = %d, want %d (held ops must not be cached)", opsAfter, opsBefore)
	}
	var wlRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&wlRows); err != nil {
		t.Fatal(err)
	}
	if wlRows != 1 {
		t.Fatalf("watchlist rows after hold = %d, want 1 (only the baseline op)", wlRows)
	}
}

// TestPushDeviceVerifyRegisteredDeviceApplies: the same gate, but the
// deviceId IS a registered device of the account: the ops apply and get a
// seq (the register-then-sync happy path).
func TestPushDeviceVerifyRegisteredDeviceApplies(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	profile := newUUID()
	deviceID := seedDevice(t, account, "Phone", "android", nil)

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 61), 61, 1700000000)
	resp, err := svc.Push(ctx, account, PushRequest{
		DeviceID:      deviceID.String(),
		clientVersion: "2.0.0", // above the minimum: gate active, device registered
		Ops:           []PushOp{op},
	})
	if err != nil {
		t.Fatalf("registered push: %v", err)
	}
	if len(resp.Results) != 1 || resp.Results[0].Status != "applied" || resp.Results[0].Seq != 1 {
		t.Fatalf("registered result = %+v, want applied seq 1", resp.Results)
	}
}

// TestPushDeviceVerifyLegacyClientsNotVerified: with the threshold set, a
// client that sends NO version or an OLD one keeps the legacy behavior -
// even an unregistered deviceId is accepted (D5.2 clients-first; Review
// Focus 3).
func TestPushDeviceVerifyLegacyClientsNotVerified(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	profile := newUUID()

	// No header at all (empty clientVersion): legacy.
	op1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 71), 71, 1700000000)
	resp1, err := svc.Push(ctx, account, PushRequest{
		DeviceID:      newUUID().String(),
		clientVersion: "",
		Ops:           []PushOp{op1},
	})
	if err != nil {
		t.Fatalf("no-version push: %v", err)
	}
	if len(resp1.Results) != 1 || resp1.Results[0].Status != "applied" {
		t.Fatalf("no-version result = %+v, want applied (legacy)", resp1.Results)
	}

	// Old client below the threshold: legacy too.
	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 72), 72, 1700000001)
	resp2, err := svc.Push(ctx, account, PushRequest{
		DeviceID:      newUUID().String(),
		clientVersion: "0.9.0",
		Cursor:        resp1.Cursor,
		Ops:           []PushOp{op2},
	})
	if err != nil {
		t.Fatalf("old-version push: %v", err)
	}
	if len(resp2.Results) != 1 || resp2.Results[0].Status != "applied" {
		t.Fatalf("old-version result = %+v, want applied (legacy)", resp2.Results)
	}
}

// TestPushDeviceVerifyMalformedDeviceIDHolds: under an active gate a
// malformed (or empty) deviceId fails closed as unknown - DEVICE_UNKNOWN
// hold, never a 500 (D7.4; Review Focus 7).
func TestPushDeviceVerifyMalformedDeviceIDHolds(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	profile := newUUID()

	for _, deviceID := range []string{"not-a-uuid", ""} {
		op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 81), 81, 1700000000)
		resp, err := svc.Push(ctx, account, PushRequest{
			DeviceID:      deviceID,
			clientVersion: "1.0.0",
			Ops:           []PushOp{op},
		})
		if err != nil {
			t.Fatalf("deviceId %q: hold push must answer, not error: %v", deviceID, err)
		}
		if len(resp.Results) != 1 || resp.Results[0].Status != "rejected" || resp.Results[0].Code != CodeDeviceUnknown {
			t.Fatalf("deviceId %q result = %+v, want rejected %s (fail closed)", deviceID, resp.Results, CodeDeviceUnknown)
		}
	}
}

// TestPushDeviceVerifyDeviceTokenMismatchHolds: owner decision 3 - a
// device-token principal must push under its OWN token's device. A body
// deviceId that differs from the token's device holds with DEVICE_UNKNOWN
// even when it IS a registered device of the same account (attribution D5 +
// consent rule 15; Review Focus 5). The matching push applies.
func TestPushDeviceVerifyDeviceTokenMismatchHolds(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	profile := newUUID()
	// Both devices registered - the mismatch is about WHICH device the
	// token belongs to, not about registration.
	tokenDevice := seedDevice(t, account, "TV One", "tizen", nil)
	bodyDevice := seedDevice(t, account, "Phone", "android", nil)

	// Mismatch: the token belongs to tokenDevice, the body claims bodyDevice.
	mismatch := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 91), 91, 1700000000)
	resp1, err := svc.Push(ctx, account, PushRequest{
		DeviceID:          bodyDevice.String(),
		clientVersion:     "1.0.0",
		principalDeviceID: &tokenDevice,
		Ops:               []PushOp{mismatch},
	})
	if err != nil {
		t.Fatalf("mismatch push must answer, not error: %v", err)
	}
	if len(resp1.Results) != 1 || resp1.Results[0].Status != "rejected" || resp1.Results[0].Code != CodeDeviceUnknown {
		t.Fatalf("mismatch result = %+v, want rejected %s", resp1.Results, CodeDeviceUnknown)
	}

	// Match: the body declares the token's own device - applied.
	match := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 92), 92, 1700000001)
	resp2, err := svc.Push(ctx, account, PushRequest{
		DeviceID:          tokenDevice.String(),
		clientVersion:     "1.0.0",
		principalDeviceID: &tokenDevice,
		Cursor:            resp1.Cursor,
		Ops:               []PushOp{match},
	})
	if err != nil {
		t.Fatalf("match push: %v", err)
	}
	if len(resp2.Results) != 1 || resp2.Results[0].Status != "applied" {
		t.Fatalf("match result = %+v, want applied", resp2.Results)
	}
}

// postPushWithClientVersion posts a push body carrying an explicit
// X-Client-Version header (the push version-gate contract, ADR-030 phase
// 3). An empty clientVersion sends NO header - the legacy-client shape.
func postPushWithClientVersion(t *testing.T, ts *testServer, token, clientVersion string, body any) *http.Response {
	t.Helper()
	buf, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, ts.srv.URL+"/v1/sync/push", bytes.NewReader(buf))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	if clientVersion != "" {
		req.Header.Set(clientVersionHeader, clientVersion)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

// TestHandlePushReadsClientVersionHeader: the handler integration - the
// X-Client-Version header actually reaches the gated Service. Without the
// header the push stays legacy (unregistered deviceId applied); with a
// header at/above the minimum the same push is held with DEVICE_UNKNOWN.
func TestHandlePushReadsClientVersionHeader(t *testing.T) {
	ts := newTestServer(t, 1000)
	ts.svc.SetDeviceVerifyMinVersion("1.0.0")
	account := newUUID()
	session := ts.token(t, account)
	profile := newUUID()

	// No header: legacy - the unregistered deviceId applies.
	op1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 101), 101, 1700000000)
	resp1 := ts.post(t, "/v1/sync/push", session, map[string]any{
		"deviceId": newUUID().String(),
		"ops":      []PushOp{op1},
	})
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("no-header push status = %d (body: %s)", resp1.StatusCode, readRespBody(t, resp1))
	}
	var body1 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp1)), &body1); err != nil {
		t.Fatalf("decode no-header push: %v", err)
	}
	if len(body1.Results) != 1 || body1.Results[0].Status != "applied" {
		t.Fatalf("no-header result = %+v, want applied (legacy)", body1.Results)
	}

	// With the header: the gate activates - the same unregistered deviceId
	// is held, per-op, with the CURRENT cursor/generation rendered.
	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 102), 102, 1700000001)
	resp2 := postPushWithClientVersion(t, ts, session, "1.0.0", map[string]any{
		"deviceId": newUUID().String(),
		"ops":      []PushOp{op2},
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("gated push status = %d (body: %s), want 200 with per-op holds", resp2.StatusCode, readRespBody(t, resp2))
	}
	var body2 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &body2); err != nil {
		t.Fatalf("decode gated push: %v", err)
	}
	if len(body2.Results) != 1 || body2.Results[0].Status != "rejected" || body2.Results[0].Code != CodeDeviceUnknown {
		t.Fatalf("gated result = %+v, want rejected %s", body2.Results, CodeDeviceUnknown)
	}
	if body2.Cursor != body1.Cursor {
		t.Fatalf("gated cursor = %d, want the current %d (nothing committed)", body2.Cursor, body1.Cursor)
	}
}

// TestHandlePushDeviceTokenMismatchHeldEndToEnd: the HTTP-level wiring of
// owner decision 3 (ADR-030 phase 3) - handlePush threads the token's OWN
// device into PushRequest.principalDeviceID for device principals. Case 1:
// a device-token push whose body deviceId DIFFERS from the token's device
// (both registered on the account) is held per-op with DEVICE_UNKNOWN and
// nothing commits. Case 2: the matching push (body declares the token's own
// device) applies - the guard does not blanket-reject device tokens.
// Without this end-to-end coverage, moving the assignment outside the
// authKindDevice guard or dropping it entirely would pass the suite (the
// service-level mismatch test constructs PushRequest directly).
func TestHandlePushDeviceTokenMismatchHeldEndToEnd(t *testing.T) {
	ts := newTestServer(t, 1000)
	ts.svc.SetDeviceVerifyMinVersion("1.0.0") // gate ACTIVE for >= 1.0.0
	account := newUUID()
	profile := seedPairingProfile(t, account)
	// The token belongs to tokenDevice; bodyDevice is ANOTHER registered
	// device of the same account - the mismatch is about WHICH device the
	// token belongs to, not about registration.
	tokenDevice, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)
	bodyDevice := seedDevice(t, account, "Phone", "android", nil)

	// Case 1: mismatch - held per-op, nothing committed (fresh account:
	// the hold renders cursor 0 and writes no data row).
	mismatch := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 111), 111, 1700000000)
	resp1 := postPushWithClientVersion(t, ts, devToken, "1.0.0", map[string]any{
		"deviceId": bodyDevice.String(),
		"ops":      []PushOp{mismatch},
	})
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("mismatch push status = %d (body: %s), want 200 with per-op holds", resp1.StatusCode, readRespBody(t, resp1))
	}
	var body1 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp1)), &body1); err != nil {
		t.Fatalf("decode mismatch push: %v", err)
	}
	if len(body1.Results) != 1 || body1.Results[0].Status != "rejected" || body1.Results[0].Code != CodeDeviceUnknown {
		t.Fatalf("mismatch result = %+v, want rejected %s", body1.Results, CodeDeviceUnknown)
	}
	if body1.Cursor != 0 {
		t.Fatalf("mismatch cursor = %d, want 0 (nothing committed)", body1.Cursor)
	}
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("watchlist rows after mismatch hold = %d, want 0 (held op must not write)", rows)
	}

	// Case 2: match - the body declares the token's OWN device: applied.
	match := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 112), 112, 1700000001)
	resp2 := postPushWithClientVersion(t, ts, devToken, "1.0.0", map[string]any{
		"deviceId": tokenDevice.String(),
		"ops":      []PushOp{match},
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("match push status = %d (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	var body2 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &body2); err != nil {
		t.Fatalf("decode match push: %v", err)
	}
	if len(body2.Results) != 1 || body2.Results[0].Status != "applied" || body2.Results[0].Seq != 1 {
		t.Fatalf("match result = %+v, want applied seq 1 (device tokens are not blanket-rejected)", body2.Results)
	}
}

// TestHandlePushGatedSessionRegisteredDeviceApplies pins the SESSION side
// of the principalDeviceID wiring (ADR-030 phase 3, owner decision 3): a
// user session has no principal device, so handlePush must leave
// PushRequest.principalDeviceID nil for sessions - the match rule only
// fires for device tokens. A gated session push declaring a REGISTERED
// device applies. If the handler ever set principalDeviceID for sessions
// (e.g. the assignment moved outside the authKindDevice guard, where it
// would be &uuid.Nil), this push would be held with DEVICE_UNKNOWN and the
// test fails.
func TestHandlePushGatedSessionRegisteredDeviceApplies(t *testing.T) {
	ts := newTestServer(t, 1000)
	ts.svc.SetDeviceVerifyMinVersion("1.0.0") // gate ACTIVE for >= 1.0.0
	account := newUUID()
	session := ts.token(t, account)
	profile := newUUID()
	deviceID := seedDevice(t, account, "Phone", "android", nil)

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 121), 121, 1700000000)
	resp := postPushWithClientVersion(t, ts, session, "1.0.0", map[string]any{
		"deviceId": deviceID.String(),
		"ops":      []PushOp{op},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("gated session push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode gated session push: %v", err)
	}
	if len(body.Results) != 1 || body.Results[0].Status != "applied" || body.Results[0].Seq != 1 {
		t.Fatalf("gated session result = %+v, want applied seq 1 (sessions have no principal device)", body.Results)
	}
}
