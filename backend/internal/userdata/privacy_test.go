// Task 4.4 scope (privacy): the DELETE /v1/userdata wipe, the durable
// in-transaction deletion audit sink and the log-hygiene guard. Owner
// decisions pinned here (plan 4.4 register): sync_seq resets to (0,0) and
// the response carries cursorReset (clients re-bootstrap); device entities
// are NOT wiped (data wipe != device revocation); deletion_audit is
// append-only and survives the wipe; audit rows carry account/entity/seq/
// timestamp only - never personal data.
package userdata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Distinctive probe values for the log-hygiene and seed tests: none of
// these can collide with seq counters or random UUIDs in practice.
const (
	testInfohash  = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
	testTmdbID    = 8675309
	testProfileNm = "СекретныйПрофиль-9f3a1b"
)

// wipeAssertTables is the explicit wipe contract: the 11 account-scoped
// data tables of migrations/0002 plus the opId idempotence log. Kept as a
// literal list (not derived from the implementation) so the test pins the
// contract independently. Deliberately absent: sync_seq (reset, not
// removed), devices/device_tokens/device_pairings (owner decision) and
// deletion_audit (append-only, survives).
var wipeAssertTables = []string{
	"profiles", "user_progress", "user_history", "user_watchlist",
	"user_favorites", "user_ratings", "user_lists", "user_list_items",
	"user_prefs", "torrents", "torrent_media_links", "sync_ops",
}

func mustExec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := testPool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

func countRows(t *testing.T, table string, account uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		fmt.Sprintf(`SELECT count(*) FROM %s WHERE account_id = $1`, table), account).Scan(&n); err != nil {
		t.Fatalf("count %s: %v", table, err)
	}
	return n
}

// seedWipeTables inserts one minimal row into every wipe-table (ordered:
// torrents before torrent_media_links, which has an FK on it) and sets the
// sync_seq horizon to (7, 3).
func seedWipeTables(t *testing.T, account, profile uuid.UUID) {
	t.Helper()
	listID, histID := newUUID(), newUUID()

	mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, seq) VALUES ($1, $2, 'Seed Profile', 'adult', 1)`, account, profile)
	mustExec(t, `INSERT INTO user_progress (account_id, profile_id, media_type, tmdb_id, position_ms, duration_ms, seq) VALUES ($1, $2, 'movie', $3, 0, 100, 1)`, account, profile, testTmdbID)
	mustExec(t, `INSERT INTO user_history (account_id, id, profile_id, media_type, tmdb_id, position_ms, duration_ms, started_at, seq) VALUES ($1, $2, $3, 'movie', $4, 0, 100, now(), 1)`, account, histID, profile, testTmdbID)
	mustExec(t, `INSERT INTO user_watchlist (account_id, profile_id, media_type, tmdb_id, added_at, seq) VALUES ($1, $2, 'movie', $3, now(), 1)`, account, profile, testTmdbID)
	mustExec(t, `INSERT INTO user_favorites (account_id, profile_id, media_type, tmdb_id, added_at, seq) VALUES ($1, $2, 'movie', $3, now(), 1)`, account, profile, testTmdbID)
	mustExec(t, `INSERT INTO user_ratings (account_id, profile_id, media_type, tmdb_id, value, seq) VALUES ($1, $2, 'movie', $3, 5, 1)`, account, profile, testTmdbID)
	mustExec(t, `INSERT INTO user_lists (account_id, list_id, profile_id, name, created_at, seq) VALUES ($1, $2, $3, 'Seed List', now(), 1)`, account, listID, profile)
	mustExec(t, `INSERT INTO user_list_items (account_id, list_id, media_type, tmdb_id, added_at, seq) VALUES ($1, $2, 'movie', $3, now(), 1)`, account, listID, testTmdbID)
	mustExec(t, `INSERT INTO user_prefs (account_id, profile_id, pref_key, value_json, seq) VALUES ($1, $2, 'seed', '{}'::jsonb, 1)`, account, profile)
	mustExec(t, `INSERT INTO torrents (account_id, infohash, title, size_bytes, added_at, seq) VALUES ($1, $2, 'Seed Torrent', 1, now(), 1)`, account, testInfohash)
	mustExec(t, `INSERT INTO torrent_media_links (account_id, infohash, media_type, tmdb_id, added_at, seq) VALUES ($1, $2, 'movie', $3, now(), 1)`, account, testInfohash, testTmdbID)
	mustExec(t, `INSERT INTO sync_ops (account_id, op_id, applied_seq) VALUES ($1, $2, 1)`, account, newUUID())
	mustExec(t, `INSERT INTO sync_seq (account_id, last_seq, retained_seq) VALUES ($1, 7, 3)`, account)
}

// scanSeq reads the account's sync_seq horizon; ok is false when no row
// exists.
func scanSeq(t *testing.T, account uuid.UUID) (last, retained int64, ok bool) {
	t.Helper()
	err := testPool.QueryRow(context.Background(),
		`SELECT last_seq, retained_seq FROM sync_seq WHERE account_id = $1`, account).Scan(&last, &retained)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, 0, false
	}
	if err != nil {
		t.Fatalf("scan sync_seq: %v", err)
	}
	return last, retained, true
}

func auditRowCount(t *testing.T, account uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM deletion_audit WHERE account_id = $1`, account).Scan(&n); err != nil {
		t.Fatalf("count deletion_audit: %v", err)
	}
	return n
}

func TestWipeUserDataClearsAllTablesAndResetsSeq(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile, other := newUUID(), newUUID(), newUUID()
	seedWipeTables(t, account, profile)
	// Another account's row must survive the wipe (account scoping).
	mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, seq) VALUES ($1, $2, 'Other', 'adult', 1)`, other, newUUID())

	for _, table := range wipeAssertTables {
		if n := countRows(t, table, account); n != 1 {
			t.Fatalf("seed %s rows = %d, want 1", table, n)
		}
	}
	if last, retained, ok := scanSeq(t, account); !ok || last != 7 || retained != 3 {
		t.Fatalf("seed sync_seq = (%d,%d,%v), want (7,3,true)", last, retained, ok)
	}

	res, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe: %v", err)
	}
	if !res.Deleted || !res.CursorReset {
		t.Fatalf("wipe result = %+v, want {deleted:true cursorReset:true}", res)
	}

	for _, table := range wipeAssertTables {
		if n := countRows(t, table, account); n != 0 {
			t.Fatalf("wipe left %d rows in %s, want 0", n, table)
		}
	}
	if last, retained, ok := scanSeq(t, account); !ok || last != 0 || retained != 0 {
		t.Fatalf("post-wipe sync_seq = (%d,%d,%v), want (0,0,true)", last, retained, ok)
	}

	// Exactly one audit row: entity userdata, seq = the pre-wipe horizon.
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows = %d, want 1", n)
	}
	var entity string
	var seq int64
	if err := testPool.QueryRow(ctx,
		`SELECT entity, seq FROM deletion_audit WHERE account_id = $1`, account).Scan(&entity, &seq); err != nil {
		t.Fatal(err)
	}
	if entity != AuditEntityUserData || seq != 7 {
		t.Fatalf("audit row = (%q,%d), want (%q,7)", entity, seq, AuditEntityUserData)
	}

	// Pull stays empty after the wipe (any cursor; the pull carries the
	// post-wipe generation - a stale one is a 409, tested in
	// generation_test.go). Bootstrap is NO LONGER empty: the task 4.5
	// guarantee recreates the first personal profile («Мой профиль») in its
	// own transaction before the snapshot, so the wipe left exactly that one
	// live profile at seq 1.
	pull, err := svc.Pull(ctx, account, 0, 100, 1)
	if err != nil {
		t.Fatalf("pull after wipe: %v", err)
	}
	if len(pull.Changes) != 0 {
		t.Fatalf("pull after wipe returned %d changes, want 0", len(pull.Changes))
	}
	bs, _, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("bootstrap after wipe: %v", err)
	}
	total := 0
	for _, rows := range bs.Snapshot {
		total += len(rows)
	}
	if total != 1 || bs.Cursor != 1 {
		t.Fatalf("bootstrap after wipe = %d rows cursor %d, want 1/1 (only the recreated first profile)", total, bs.Cursor)
	}
	profRows := bs.Snapshot["profiles"]
	if len(profRows) != 1 || profRows[0]["name"] != FirstProfileName {
		t.Fatalf("bootstrap after wipe profiles = %v, want exactly the recreated %q", profRows, FirstProfileName)
	}

	// The other account is untouched.
	if n := countRows(t, "profiles", other); n != 1 {
		t.Fatalf("other account profiles = %d, want 1", n)
	}
}

func TestWipeUserDataIdempotent(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()
	seedWipeTables(t, account, profile)

	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("first wipe: %v", err)
	}
	res, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("second wipe: %v", err)
	}
	if !res.Deleted || !res.CursorReset {
		t.Fatalf("second wipe result = %+v, want {true,true}", res)
	}
	// Nothing changed: no second audit row, state stays wiped.
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows after repeat wipe = %d, want 1", n)
	}
	for _, table := range wipeAssertTables {
		if n := countRows(t, table, account); n != 0 {
			t.Fatalf("repeat wipe: %s has %d rows, want 0", table, n)
		}
	}
	if last, retained, ok := scanSeq(t, account); !ok || last != 0 || retained != 0 {
		t.Fatalf("repeat wipe sync_seq = (%d,%d,%v), want (0,0,true)", last, retained, ok)
	}
}

// TestWipeUserDataAuditRollsBackWholeWipe: when the audit insert fails
// mid-transaction (simulated with a CHECK constraint rejecting the wipe
// entity), NOTHING may survive: no deleted rows, no seq reset, no audit.
func TestWipeUserDataAuditRollsBackWholeWipe(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()
	seedWipeTables(t, account, profile)

	// NOT VALID: earlier tests in this container left audit rows for OTHER
	// accounts; the constraint only needs to reject NEW wipe inserts.
	mustExec(t, `ALTER TABLE deletion_audit ADD CONSTRAINT deletion_audit_block_wipe CHECK (entity <> 'userdata') NOT VALID`)
	t.Cleanup(func() {
		mustExec(t, `ALTER TABLE deletion_audit DROP CONSTRAINT IF EXISTS deletion_audit_block_wipe`)
	})

	if _, err := svc.WipeUserData(ctx, account); err == nil {
		t.Fatal("wipe with failing audit insert = nil error, want failure")
	}
	// Full rollback: data intact, seq horizon intact, no audit row.
	for _, table := range wipeAssertTables {
		if n := countRows(t, table, account); n != 1 {
			t.Fatalf("after failed wipe %s rows = %d, want 1 (rollback)", table, n)
		}
	}
	if last, retained, ok := scanSeq(t, account); !ok || last != 7 || retained != 3 {
		t.Fatalf("after failed wipe sync_seq = (%d,%d,%v), want (7,3,true) (rollback)", last, retained, ok)
	}
	if n := auditRowCount(t, account); n != 0 {
		t.Fatalf("deletion_audit rows after failed wipe = %d, want 0", n)
	}

	// With the constraint removed the same wipe succeeds and records exactly
	// once. (Explicit drop BEFORE the retry - a deferred drop would run too
	// late; the cleanup above is the safety net for early test failures.)
	mustExec(t, `ALTER TABLE deletion_audit DROP CONSTRAINT IF EXISTS deletion_audit_block_wipe`)
	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe after constraint removed: %v", err)
	}
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows after retry = %d, want 1", n)
	}
}

// TestWipeKeepsDeviceEntities pins owner decision p.8: a data wipe is NOT
// a device revocation - devices/device_tokens/device_pairings survive.
func TestWipeKeepsDeviceEntities(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()
	seedWipeTables(t, account, profile)

	deviceID, tokenID, pairingID := newUUID(), newUUID(), newUUID()
	mustExec(t, `INSERT INTO devices (id, account_id, name, platform) VALUES ($1, $2, 'TV', 'tizen')`, deviceID, account)
	mustExec(t, `INSERT INTO device_tokens (id, device_id, token_hash, status) VALUES ($1, $2, 'hash', 'active')`, tokenID, deviceID)
	mustExec(t, `INSERT INTO device_pairings (pairing_id, account_id, user_code, device_name, platform, status, expires_at, poll_secret_hash) VALUES ($1, $2, $3, 'TV', 'tizen', 'pending', now() + interval '15 minutes', 'secret')`,
		pairingID, account, uuid.NewString())

	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}

	var devices, tokens, pairings int
	if err := testPool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE account_id = $1`, account).Scan(&devices); err != nil {
		t.Fatal(err)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_tokens dt JOIN devices d ON d.id = dt.device_id WHERE d.account_id = $1`, account).Scan(&tokens); err != nil {
		t.Fatal(err)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_pairings WHERE account_id = $1`, account).Scan(&pairings); err != nil {
		t.Fatal(err)
	}
	if devices != 1 || tokens != 1 || pairings != 1 {
		t.Fatalf("device entities after wipe = (%d,%d,%d), want (1,1,1)", devices, tokens, pairings)
	}
	if n := countRows(t, "profiles", account); n != 0 {
		t.Fatalf("profiles after wipe = %d, want 0", n)
	}
}

func TestDurableAuditSinkRecordsInTx(t *testing.T) {
	ctx := context.Background()
	svc := NewService(testPool)
	svc.SetDeletionAuditor(NewPGDeletionAuditor(testPool))
	account, profile := newUUID(), newUUID()
	key := watchlistKey(profile, testTmdbID)

	add := mkWatchlistOp(uuid.NewString(), key, testTmdbID, 1000)
	if _, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 0, Ops: []PushOp{add}}); err != nil {
		t.Fatalf("add push: %v", err)
	}
	if n := auditRowCount(t, account); n != 0 {
		t.Fatalf("deletion_audit rows after add = %d, want 0", n)
	}

	del := mkWatchlistOp(uuid.NewString(), key, testTmdbID, 2000)
	del.Deleted = ptr(true)
	resp, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 1, Ops: []PushOp{del}})
	if err != nil {
		t.Fatalf("delete push: %v", err)
	}
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows after delete = %d, want 1", n)
	}
	var entity string
	var seq int64
	if err := testPool.QueryRow(ctx,
		`SELECT entity, seq FROM deletion_audit WHERE account_id = $1`, account).Scan(&entity, &seq); err != nil {
		t.Fatal(err)
	}
	if entity != "watchlist" || seq != resp.Results[0].Seq {
		t.Fatalf("audit row = (%q,%d), want (watchlist,%d)", entity, seq, resp.Results[0].Seq)
	}

	// A non-deletion push records nothing.
	add2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, testTmdbID+1), testTmdbID+1, 3000)
	if _, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: resp.Cursor, Ops: []PushOp{add2}}); err != nil {
		t.Fatalf("add2 push: %v", err)
	}
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows after add2 = %d, want 1", n)
	}
}

// failingTxAuditor fails the failAt-th in-transaction Record call and
// otherwise writes through the real insert helper (so the test observes
// rollback state in the table itself).
type failingTxAuditor struct {
	failAt int
	calls  int
}

func (f *failingTxAuditor) Record(entry DeletionAuditEntry) error { return nil }

func (f *failingTxAuditor) RecordInTx(ctx context.Context, tx pgx.Tx, entry DeletionAuditEntry) error {
	f.calls++
	if f.calls == f.failAt {
		return errors.New("audit sink down")
	}
	return insertDeletionAudit(ctx, tx, entry)
}

// TestDurableAuditSinkFailureRollsBackPush: with an in-transaction sink, a
// sink failure rolls the WHOLE push back - no tombstones, no audit rows,
// and no *PostCommitAuditError (nothing committed, so nothing to report as
// committed). This closes the task-4.3 residual gap.
func TestDurableAuditSinkFailureRollsBackPush(t *testing.T) {
	ctx := context.Background()
	svc := NewService(testPool)
	sink := &failingTxAuditor{failAt: 2}
	svc.SetDeletionAuditor(sink)
	account, profile := newUUID(), newUUID()
	k1, k2 := watchlistKey(profile, testTmdbID), watchlistKey(profile, testTmdbID+1)

	add1 := mkWatchlistOp(uuid.NewString(), k1, testTmdbID, 1000)
	del1 := mkWatchlistOp(uuid.NewString(), k1, testTmdbID, 2000)
	del1.Deleted = ptr(true)
	add2 := mkWatchlistOp(uuid.NewString(), k2, testTmdbID+1, 3000)
	del2 := mkWatchlistOp(uuid.NewString(), k2, testTmdbID+1, 4000)
	del2.Deleted = ptr(true)

	_, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 0, Ops: []PushOp{add1, del1, add2, del2}})
	if err == nil {
		t.Fatal("push with failing in-tx audit sink = nil error, want failure")
	}
	var pce *PostCommitAuditError
	if errors.As(err, &pce) {
		t.Fatal("in-tx sink failure surfaced as *PostCommitAuditError, want plain error (nothing committed)")
	}
	if sink.calls != 2 {
		t.Fatalf("sink calls = %d, want 2", sink.calls)
	}
	if n := auditRowCount(t, account); n != 0 {
		t.Fatalf("deletion_audit rows = %d, want 0 (rollback)", n)
	}
	if n := countRows(t, "user_watchlist", account); n != 0 {
		t.Fatalf("watchlist rows = %d, want 0 (rollback discarded the adds too)", n)
	}
}

// captureHandler collects every log record as one string per record.
// Bound attributes are PRESERVED: WithAttrs returns a derived handler
// carrying them and Handle emits them alongside the record's own attrs, so
// the privacy guard cannot be blinded by slog.With(...) logging (Greptile
// PR #46 P2: a guard that drops bound attributes passes silently while
// personal data flows through With).
type captureHandler struct {
	state *captureState
	attrs []slog.Attr
	group string // accumulated "g1.g2." key prefix ("" = no group)
}

// captureState is the shared line buffer behind every derived handler.
type captureState struct {
	mu    sync.Mutex
	lines []string
}

func newCaptureHandler() *captureHandler {
	return &captureHandler{state: &captureState{}}
}

func (c *captureHandler) Enabled(context.Context, slog.Level) bool { return true }
func (c *captureHandler) Handle(_ context.Context, r slog.Record) error {
	var sb strings.Builder
	sb.WriteString(r.Message)
	writeAttr := func(key string, v any) {
		sb.WriteString(" ")
		sb.WriteString(c.group)
		sb.WriteString(key)
		sb.WriteString("=")
		sb.WriteString(fmt.Sprint(v))
	}
	for _, a := range c.attrs {
		writeAttr(a.Key, a.Value.Any())
	}
	r.Attrs(func(a slog.Attr) bool {
		writeAttr(a.Key, a.Value.Any())
		return true
	})
	c.state.mu.Lock()
	c.state.lines = append(c.state.lines, sb.String())
	c.state.mu.Unlock()
	return nil
}
func (c *captureHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return c
	}
	merged := make([]slog.Attr, 0, len(c.attrs)+len(attrs))
	merged = append(merged, c.attrs...)
	merged = append(merged, attrs...)
	return &captureHandler{state: c.state, attrs: merged, group: c.group}
}
func (c *captureHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return c
	}
	return &captureHandler{state: c.state, attrs: c.attrs, group: c.group + name + "."}
}

// TestWipeAndPushNeverLogPersonalData is the task-4.4 log-hygiene guard:
// the userdata domain must NEVER log payloads (history, infohash, profile
// names, tmdb ids). The package logs nothing today - this test pins the
// invariant for the future: if slog output ever appears on the push/wipe
// paths, a sentinel probe fails the test. (Pairing paths join the guard
// when task 4.8 lands them.)
func TestWipeAndPushNeverLogPersonalData(t *testing.T) {
	cap := newCaptureHandler()
	old := slog.Default()
	slog.SetDefault(slog.New(cap))
	defer slog.SetDefault(old)

	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, testTmdbID), testTmdbID, 1000)
	profOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Fields:    map[string]any{"name": testProfileNm, "kind": "adult", "familyVisible": true},
	}
	if _, err := svc.Push(ctx, account, PushRequest{DeviceID: "dev", Cursor: 0, Ops: []PushOp{profOp, add}}); err != nil {
		t.Fatalf("push: %v", err)
	}
	// Seed a torrent row carrying the infohash sentinel directly (seeding is
	// not logged) so the wipe path sees it too.
	mustExec(t, `INSERT INTO torrents (account_id, infohash, title, size_bytes, added_at, seq) VALUES ($1, $2, 'T', 1, now(), 99)`, account, testInfohash)

	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}

	cap.state.mu.Lock()
	lines := append([]string(nil), cap.state.lines...)
	cap.state.mu.Unlock()
	probes := []string{testProfileNm, fmt.Sprint(testTmdbID), testInfohash, profile.String()}
	for _, line := range lines {
		for _, probe := range probes {
			if strings.Contains(line, probe) {
				t.Fatalf("log line leaks %q: %s", probe, line)
			}
		}
	}
}

func TestDeleteUserDataEndpoint(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)

	// No session -> 401.
	w := httptest.NewRecorder()
	ts.handler.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/v1/userdata", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("DELETE without session = %d, want 401", w.Code)
	}

	// Wrong method -> 405.
	w = httptest.NewRecorder()
	ts.handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/userdata", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /v1/userdata = %d, want 405", w.Code)
	}

	// Authenticated -> 200 with the exact contract body.
	req := httptest.NewRequest(http.MethodDelete, "/v1/userdata", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w = httptest.NewRecorder()
	ts.handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("DELETE = %d, want 200 (body %s)", w.Code, w.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if body["deleted"] != true || body["cursorReset"] != true {
		t.Fatalf("body = %v, want {deleted:true cursorReset:true}", body)
	}

	// Repeat call is idempotent: 200 again, nothing changes.
	req = httptest.NewRequest(http.MethodDelete, "/v1/userdata", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w = httptest.NewRecorder()
	ts.handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("repeat DELETE = %d, want 200", w.Code)
	}
}

// Wipe rate limit (Greptile PR #46 P2): every wipe opens a transaction,
// takes the account advisory lock and runs 13 DELETEs + the audit INSERT.
// Idempotence only prevents data damage - it does NOT protect the shared
// pgx pool, so one valid session must not be able to flood the endpoint
// (pool exhaustion would stall push/pull for every other account). Over
// the per-account budget the server answers 429 + Retry-After.
func TestWipeRateLimitReturns429(t *testing.T) {
	ts := newTestServerLimits(t, DefaultPushLimitPerMin, DefaultBootstrapLimitPerMin, 2)
	account := newUUID()
	token := ts.token(t, account)

	deleteReq := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodDelete, "/v1/userdata", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		ts.handler.ServeHTTP(w, req)
		return w
	}

	for i := 0; i < 2; i++ {
		if w := deleteReq(); w.Code != http.StatusOK {
			t.Fatalf("wipe %d = %d, want 200", i+1, w.Code)
		}
	}
	w := deleteReq()
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("wipe over limit = %d, want 429", w.Code)
	}
	if w.Header().Get("Retry-After") == "" {
		t.Fatal("wipe 429 without Retry-After header")
	}
}

// Stale-cursor signal after a wipe (Greptile PR #46 P1): server-issued
// cursors never exceed last_seq (seq is monotonic per account; only a
// privacy wipe lowers it). A device holding a pre-wipe cursor must NOT get
// an empty page at its stale cursor - it would keep the deleted local rows
// and silently miss every post-wipe revision numbered below its cursor -
// pull AND push must signal full resync instead.
func TestStaleCursorAfterWipeRequiresFullResync(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()
	seedWipeTables(t, account, profile) // sync_seq = (7, 3)

	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}

	// Pull with the pre-wipe cursor -> full resync, not an empty page
	// (stale cursor 7 exceeds the post-wipe last_seq 0; the stale
	// generation 0 differs from the server's 1 - either gate signals).
	if _, err := svc.Pull(ctx, account, 7, 10, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("pull at stale cursor after wipe = %v, want ErrFullResyncRequired", err)
	}
	// Push with the pre-wipe cursor -> the WHOLE batch is rejected.
	_, err := svc.Push(ctx, account, PushRequest{
		DeviceID: "dev", Cursor: 7,
		Ops: []PushOp{mkWatchlistOp(uuid.NewString(), watchlistKey(profile, testTmdbID), testTmdbID, 1000)},
	})
	if !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("push at stale cursor after wipe = %v, want ErrFullResyncRequired", err)
	}
	if n := countRows(t, "user_watchlist", account); n != 0 {
		t.Fatalf("watchlist rows = %d, want 0 (the stale push must not commit)", n)
	}

	// Boundary: a device AWARE of the wipe (cursor 0 == last_seq, current
	// generation 1) still proceeds - pull delivers the empty post-wipe
	// state and a fresh push commits.
	pull, err := svc.Pull(ctx, account, 0, 100, 1)
	if err != nil {
		t.Fatalf("pull at cursor 0 after wipe: %v", err)
	}
	if len(pull.Changes) != 0 {
		t.Fatalf("pull at cursor 0 after wipe = %d changes, want 0", len(pull.Changes))
	}
	resp, err := svc.Push(ctx, account, PushRequest{
		DeviceID: "dev", Cursor: 0, Generation: 1,
		Ops: []PushOp{mkWatchlistOp(uuid.NewString(), watchlistKey(profile, testTmdbID), testTmdbID, 1000)},
	})
	if err != nil {
		t.Fatalf("push at cursor 0 after wipe: %v", err)
	}
	if resp.Cursor != 1 {
		t.Fatalf("post-wipe push cursor = %d, want 1", resp.Cursor)
	}
}

// TestLogGuardCapturesBoundAttrs proves the guard is not blind to
// slog.With(...) / WithGroup: bound attributes and group-prefixed keys
// must reach the captured lines, else a future personal-data log through a
// child logger would pass the guard silently (Greptile PR #46 P2 +
// CodeRabbit PR #46 Minor). Both binding orders are covered: attribute
// bound BEFORE WithGroup and attribute bound AFTER WithGroup (CodeRabbit
// PR #46 round 2) - the group prefix must apply to every attribute of the
// derived handler regardless of when it was bound.
func TestLogGuardCapturesBoundAttrs(t *testing.T) {
	cap := newCaptureHandler()
	slog.New(cap).With("tmdbId", testTmdbID).Info("probe")
	slog.New(cap).With("tmdbId", testTmdbID).WithGroup("wipe").Info("probe-group-before")
	slog.New(cap).WithGroup("wipe").With("tmdbId", testTmdbID).Info("probe-group-after")

	cap.state.mu.Lock()
	lines := append([]string(nil), cap.state.lines...)
	cap.state.mu.Unlock()

	var sawBound, sawGroup bool
	for _, line := range lines {
		if strings.Contains(line, fmt.Sprint(testTmdbID)) {
			sawBound = true
		}
		if strings.Contains(line, "wipe.tmdbId="+fmt.Sprint(testTmdbID)) {
			sawGroup = true
		}
	}
	if !sawBound {
		t.Fatal("guard did not capture the bound attribute - the privacy check would be blind to slog.With logs")
	}
	if !sawGroup {
		t.Fatal("guard did not capture the group-prefixed attribute - the privacy check would be blind to WithGroup logs")
	}
}
