package userdata

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

// ---- test scaffolding for the /v1/sync/* HTTP surface (task 4.3) ----

type testServer struct {
	srv      *httptest.Server
	handler  *Handler
	sessions *SessionStore
	auditor  *MemoryDeletionAuditor
	svc      *Service
	hub      *Hub
}

func newTestServer(t *testing.T, pushLimit int) *testServer {
	return newTestServerLimits(t, pushLimit, DefaultBootstrapLimitPerMin, DefaultWipeLimitPerMin)
}

func newTestServerLimits(t *testing.T, pushLimit, bootstrapLimit, wipeLimit int) *testServer {
	t.Helper()
	svc := NewService(testPool)
	auditor := NewMemoryDeletionAuditor()
	svc.SetDeletionAuditor(auditor)
	ts := &testServer{
		sessions: NewSessionStore(),
		auditor:  auditor,
		svc:      svc,
		hub:      NewHub(),
	}
	h := NewHandler(svc, ts.sessions,
		NewPushLimiter(pushLimit, time.Minute),
		NewPushLimiter(bootstrapLimit, time.Minute),
		NewPushLimiter(wipeLimit, time.Minute),
		ts.hub)
	ts.handler = h
	ts.srv = httptest.NewServer(h)
	t.Cleanup(ts.srv.Close)
	return ts
}

func (ts *testServer) token(t *testing.T, account uuid.UUID) string {
	t.Helper()
	tok, err := ts.sessions.Issue(account, "dev-test")
	if err != nil {
		t.Fatalf("issue session: %v", err)
	}
	return tok
}

func (ts *testServer) post(t *testing.T, path, token string, body any) *http.Response {
	t.Helper()
	buf, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, ts.srv.URL+path, bytes.NewReader(buf))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

func (ts *testServer) get(t *testing.T, path, token string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ts.srv.URL+path, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

func pushBodyWithForeignAccount(t *testing.T, op PushOp, foreign uuid.UUID) map[string]any {
	t.Helper()
	return map[string]any{
		"deviceId":   "dev-test",
		"cursor":     0,
		"ops":        []PushOp{op},
		"accountId":  foreign.String(),
		"account_id": foreign.String(),
	}
}

// Request without a session (and with an invalid one) must be rejected with
// 401 on every sync surface, including the WS handshake.
func TestSyncSurfacesRequireSession(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	ctx := context.Background()

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/v1/sync/push"},
		{http.MethodGet, "/v1/sync/pull?cursor=0"},
		{http.MethodPost, "/v1/sync/bootstrap"},
		{http.MethodGet, "/v1/sync/state"},
		{http.MethodGet, "/v1/events"},
	} {
		req, err := http.NewRequest(tc.method, ts.srv.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s %s without session = %d, want 401", tc.method, tc.path, resp.StatusCode)
		}
	}

	// Invalid token: also 401.
	resp := ts.post(t, "/v1/sync/push", "not-a-real-token", map[string]any{"ops": []PushOp{}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("push with invalid token = %d, want 401", resp.StatusCode)
	}
	_ = ctx
}

// A foreign account id smuggled into the push body must be IGNORED: the op
// commits under the session account only (ADR-005).
func TestPushIgnoresForeignAccountIdInBody(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	ctx := context.Background()
	accountA := newUUID()
	accountB := newUUID()
	profile := newUUID()
	tokenA := ts.token(t, accountA)

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 42), 42, 1000)
	resp := ts.post(t, "/v1/sync/push", tokenA, pushBodyWithForeignAccount(t, op, accountB))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("push status = %d, want 200", resp.StatusCode)
	}
	var pushResp PushResponse
	if err := json.NewDecoder(resp.Body).Decode(&pushResp); err != nil {
		t.Fatal(err)
	}
	if len(pushResp.Results) != 1 || pushResp.Results[0].Status != "applied" {
		t.Fatalf("push results = %+v, want one applied op", pushResp.Results)
	}

	// The row lives under account A...
	pullA, err := ts.svc.Pull(ctx, accountA, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pullA.Changes) != 1 {
		t.Fatalf("account A changes = %d, want 1", len(pullA.Changes))
	}
	// ...and account B sees nothing.
	pullB, err := ts.svc.Pull(ctx, accountB, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pullB.Changes) != 0 {
		t.Fatalf("account B changes = %d, want 0 (foreign accountId must be ignored)", len(pullB.Changes))
	}
}

// Push rate limit: over the per-account window the server answers 429 with
// Retry-After instead of committing.
func TestPushRateLimitReturns429(t *testing.T) {
	ts := newTestServer(t, 2)
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	for i := 0; i < 2; i++ {
		op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, i+1), i+1, int64(1000+i))
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push %d status = %d, want 200", i+1, resp.StatusCode)
		}
	}

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 3), 3, 3000)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("push over limit = %d, want 429", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After header")
	}

	// A different account has its own window and is NOT limited.
	other := newUUID()
	otherToken := ts.token(t, other)
	resp2 := ts.post(t, "/v1/sync/push", otherToken, map[string]any{"ops": []PushOp{
		mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 9), 9, 9000),
	}})
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("other account push = %d, want 200 (limit is per account)", resp2.StatusCode)
	}
}

// After a successful push the WS subscribers of the account receive exactly
// one userdata.changed {seq} notification (spec: WS carries only the notice).
func TestWSEventAfterSuccessfulPush(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.CloseNow()

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 77), 77, 7000)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("push status = %d, want 200", resp.StatusCode)
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	typ, data, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("ws read: %v", err)
	}
	if typ != websocket.MessageText {
		t.Fatalf("ws message type = %v, want text", typ)
	}
	var ev Event
	if err := json.Unmarshal(data, &ev); err != nil {
		t.Fatalf("ws frame is not the sync event: %v (%s)", err, data)
	}
	if ev.Event != EventUserDataChanged {
		t.Fatalf("ws event = %q, want %q", ev.Event, EventUserDataChanged)
	}
	if ev.Seq != 1 {
		t.Fatalf("ws seq = %d, want 1 (the committed seq)", ev.Seq)
	}
}

// WS handshake without a session must fail with 401 before any upgrade.
func TestWSEventRequiresSession(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"
	dialCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, resp, err := websocket.Dial(dialCtx, wsURL, nil)
	if err == nil {
		t.Fatal("ws dial without session must fail")
	}
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("ws dial without session status = %v, want 401", resp)
	}
}

// Deletions produce an audit entry carrying account/entity/seq only - never
// personal data (privacy rule; the durable sink lands with task 4.4).
func TestDeletionAuditCarriesNoPersonalData(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 5), 5, 500)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{add}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add push = %d, want 200", resp.StatusCode)
	}
	if entries := ts.auditor.Entries(); len(entries) != 0 {
		t.Fatalf("audit entries after add = %d, want 0", len(entries))
	}

	del := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 5), 5, 600)
	del.Deleted = ptr(true)
	resp = ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{del}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete push = %d, want 200", resp.StatusCode)
	}

	entries := ts.auditor.Entries()
	if len(entries) != 1 {
		t.Fatalf("audit entries after delete = %d, want 1", len(entries))
	}
	entry := entries[0]
	if entry.AccountID != account || entry.Entity != "watchlist" || entry.Seq != 2 {
		t.Fatalf("audit entry = %+v, want account/entity/watchlist seq 2", entry)
	}
	buf, err := json.Marshal(entry)
	if err != nil {
		t.Fatal(err)
	}
	// NOTE: no bare-number probes here - a random account UUID can legitimately
	// contain them. The forbidden probes are structural: the profile UUID and
	// the composite entity key (which embeds it) must never appear.
	for _, forbidden := range []string{profile.String(), watchlistKey(profile, 5), "tmdbId", "entityKey", "fields"} {
		if strings.Contains(string(buf), forbidden) {
			t.Fatalf("audit entry leaks %q: %s", forbidden, buf)
		}
	}
}

// Rule 6 transport contract (plan 4.3): ErrFullResyncRequired surfaces as
// HTTP 409 + code FULL_RESYNC_REQUIRED on BOTH push and pull - the exact
// client contract string (modules/userdata/src/errors.ts
// UserDataErrorCode; isFullResyncRequired in sync/pull.ts accepts any error
// carrying it). A stale-cursor push applies nothing; cursor == retained_seq
// proceeds on both surfaces.
func TestFullResyncRequiredMapsTo409(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	ctx := context.Background()
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 61), 61, 100)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{add}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add push = %d, want 200", resp.StatusCode)
	}

	// Purge simulation (rule 10): the retention horizon rises to 1.
	if _, err := testPool.Exec(ctx,
		`UPDATE sync_seq SET retained_seq = 1 WHERE account_id = $1`, account); err != nil {
		t.Fatal(err)
	}

	assertFullResync := func(r *http.Response, what string) {
		t.Helper()
		defer r.Body.Close()
		if r.StatusCode != http.StatusConflict {
			t.Fatalf("%s status = %d, want 409", what, r.StatusCode)
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["error"] != "FULL_RESYNC_REQUIRED" {
			t.Fatalf("%s error body = %v, want FULL_RESYNC_REQUIRED", what, body)
		}
	}

	// Stale-cursor push: the whole batch is rejected...
	stale := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 62), 62, 200)
	assertFullResync(ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{stale}}), "stale push")

	// ...and nothing was applied.
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("watchlist rows = %d, want 1 (the 409 push must apply nothing)", rows)
	}

	// Stale-cursor pull signals the same.
	get := func(query string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, ts.srv.URL+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	assertFullResync(get("/v1/sync/pull?cursor=0"), "stale pull")

	// cursor == retained_seq proceeds on both surfaces.
	fresh := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 63), 63, 300)
	resp = ts.post(t, "/v1/sync/push", token, map[string]any{"cursor": 1, "ops": []PushOp{fresh}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cursor == retained_seq push = %d, want 200", resp.StatusCode)
	}
	r2 := get("/v1/sync/pull?cursor=1")
	r2.Body.Close()
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("cursor == retained_seq pull = %d, want 200", r2.StatusCode)
	}
}

// ---- Greptile PR #43 follow-ups: audit rollback safety, WS lifecycle,
// push body validation, bootstrap rate limit ----

// failingAuditor fails the failAt-th Record call (1-based) and keeps the
// entries it accepted.
type failingAuditor struct {
	mu      sync.Mutex
	calls   int
	failAt  int
	entries []DeletionAuditEntry
}

func (f *failingAuditor) Record(e DeletionAuditEntry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.calls == f.failAt {
		return errors.New("audit sink down")
	}
	f.entries = append(f.entries, e)
	return nil
}

func (f *failingAuditor) recorded() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.entries)
}

// The deletion audit must NEVER claim a deletion that was not committed
// (Greptile PR #43 P2): entries are buffered inside the push transaction and
// flushed only after the commit. A sink failing mid-flush cannot leave
// records of rolled-back deletions - every recorded entry corresponds to a
// committed deletion.
func TestDeletionAuditNeverRecordsUncommittedDeletions(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	sink := &failingAuditor{failAt: 2}
	ts.svc.SetDeletionAuditor(sink)
	ctx := context.Background()
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	add1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 11), 11, 100)
	add2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 12), 12, 200)
	for _, op := range []PushOp{add1, add2} {
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("add push = %d, want 200", resp.StatusCode)
		}
	}

	del1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 11), 11, 300)
	del1.Deleted = ptr(true)
	del2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 12), 12, 400)
	del2.Deleted = ptr(true)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{del1, del2}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("push with failing audit sink = %d, want 500", resp.StatusCode)
	}

	// Both deletions ARE committed: the flush runs AFTER the commit, so the
	// sink failure cannot roll them back.
	var deletedCount int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1 AND deleted`,
		account).Scan(&deletedCount); err != nil {
		t.Fatal(err)
	}
	if deletedCount != 2 {
		t.Fatalf("deleted tombstones = %d, want 2 (commit precedes the audit flush)", deletedCount)
	}
	// The audit holds exactly the entry recorded before the sink failed -
	// never a record of a rollback.
	if n := sink.recorded(); n != 1 {
		t.Fatalf("audit entries = %d, want 1 (only committed deletions are recorded)", n)
	}
}

// A sink failing on its FIRST call: the commit still succeeded (the flush is
// post-commit), the push reports the error, and NO audit entry is recorded -
// the audit stays incomplete, never false. The transactional durable sink
// closes this gap (task 4.4).
func TestDeletionAuditSinkDownLeavesNoFalseRecords(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	sink := &failingAuditor{failAt: 1}
	ts.svc.SetDeletionAuditor(sink)
	ctx := context.Background()
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 21), 21, 100)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{add}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add push = %d, want 200", resp.StatusCode)
	}

	del := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 21), 21, 200)
	del.Deleted = ptr(true)
	resp = ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{del}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("delete push with down sink = %d, want 500", resp.StatusCode)
	}

	var deletedCount int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1 AND deleted`,
		account).Scan(&deletedCount); err != nil {
		t.Fatal(err)
	}
	if deletedCount != 1 {
		t.Fatalf("deleted tombstones = %d, want 1 (the commit stands)", deletedCount)
	}
	if n := sink.recorded(); n != 0 {
		t.Fatalf("audit entries = %d, want 0 (no false records)", n)
	}
}

func rawPost(t *testing.T, ts *testServer, path, token, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, ts.srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

// The push body must be exactly ONE JSON object: trailing bytes (garbage or
// a second object) are rejected instead of silently ignored - they would
// escape the size cap and slip past validation (Greptile PR #43 P2).
func TestPushRejectsTrailingBody(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	ctx := context.Background()
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 31), 31, 100)
	valid, err := json.Marshal(map[string]any{"ops": []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}

	for _, bad := range []string{string(valid) + "garbage", string(valid) + `{"ops":[]}`} {
		resp := rawPost(t, ts, "/v1/sync/push", token, bad)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("push with trailing content = %d, want 400", resp.StatusCode)
		}
	}
	// Nothing was applied by the rejected bodies.
	var rows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("watchlist rows = %d, want 0 (trailing-body pushes must apply nothing)", rows)
	}

	// Trailing whitespace is still exactly one object: accepted.
	resp := rawPost(t, ts, "/v1/sync/push", token, string(valid)+"  ")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("push with trailing whitespace = %d, want 200", resp.StatusCode)
	}
}

// A wire body over the 256 KiB cap fails in Decode with *http.MaxBytesError:
// the handler must answer 413 body_too_large, not 400 invalid_body (Greptile
// PR #43 P2).
func TestPushOversizedBodyIs413(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	big := strings.Repeat("a", MaxPushBodyBytes+64*1024)
	body := `{"ops":[{"opId":"ov1","entity":"profile","entityKey":"` + profile.String() + `","fields":{"avatar":"` + big + `"}}]}`
	resp := rawPost(t, ts, "/v1/sync/push", token, body)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized push = %d, want 413", resp.StatusCode)
	}
	var errBody map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&errBody); err != nil {
		t.Fatal(err)
	}
	if errBody["error"] != "body_too_large" {
		t.Fatalf("oversized push error = %v, want body_too_large", errBody)
	}
}

// Bootstrap is a full-account snapshot read: it is rate limited like push
// (stricter budget) - over the window the server answers 429 + Retry-After
// (Greptile PR #43 P2).
func TestBootstrapRateLimitReturns429(t *testing.T) {
	ts := newTestServerLimits(t, DefaultPushLimitPerMin, 2, DefaultWipeLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)

	for i := 0; i < 2; i++ {
		resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("bootstrap %d = %d, want 200", i+1, resp.StatusCode)
		}
	}
	resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("bootstrap over limit = %d, want 429", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("bootstrap 429 without Retry-After header")
	}
}

// Session revocation must end the LIVE socket (Greptile PR #43 P1/P2):
// logout / token rotation closes the events channel, not just future
// handshakes. The revoked client's subscription must disappear from the hub
// and its connection must end.
func TestWSEventsSocketClosesOnSessionRevoke(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"
	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.CloseNow()

	ts.sessions.Revoke(token)

	// Wait for the server to tear the socket down (watcher -> cancel ->
	// handler return -> defer unsub): the account must lose its hub slot.
	deadline := time.Now().Add(5 * time.Second)
	for {
		ts.hub.mu.Lock()
		n := len(ts.hub.subs[account])
		ts.hub.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("revoked socket still subscribed in the hub after 5s")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// The client connection ends: the next read must fail.
	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	if _, _, err := conn.Read(readCtx); err == nil {
		t.Fatal("ws read after revoke must fail (socket closed), got a frame")
	}
}

// The hub caps live WS sockets per account (and server-wide) BEFORE the
// upgrade (Greptile PR #43 P2): one token cannot exhaust the server with
// sockets. The over-cap handshake is rejected with 503.
func TestWSEventsConnectionCap(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"

	dial := func() (*websocket.Conn, *http.Response, error) {
		dialCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
		})
	}

	conns := make([]*websocket.Conn, 0, hubMaxConnsPerAccount)
	defer func() {
		for _, c := range conns {
			c.CloseNow()
		}
	}()
	for i := 0; i < hubMaxConnsPerAccount; i++ {
		conn, _, err := dial()
		if err != nil {
			t.Fatalf("dial %d within cap: %v", i+1, err)
		}
		conns = append(conns, conn)
	}

	_, resp, err := dial()
	if err == nil {
		t.Fatal("connection over the per-account cap must fail")
	}
	if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("over-cap dial status = %v, want 503", resp)
	}
}

// The keepalive ping must not drop a HEALTHY connection (and exercises the
// ping/pong path for real): coder/websocket answers pings from its READ
// path, so the client must be reading for pings to be ponged (CodeRabbit
// PR #43). A concurrent reader keeps the connection alive across many
// keepalive intervals, several ping/pong cycles are counted, and the
// connection still delivers events afterwards.
func TestWSKeepaliveKeepsHealthyConnectionAlive(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	ts.handler.wsKeepaliveInterval = 20 * time.Millisecond
	ts.handler.wsPongTimeout = 5 * time.Second
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"

	var pings int32
	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
		// Count pings to prove the cycles happened; returning true keeps
		// the library's automatic pong for every ping.
		OnPingReceived: func(ctx context.Context, payload []byte) bool {
			atomic.AddInt32(&pings, 1)
			return true
		},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.CloseNow()

	// Read continuously: pongs are sent from the read path, and the sync
	// event is forwarded to the test from here.
	readCtx, cancelRead := context.WithCancel(context.Background())
	defer cancelRead()
	events := make(chan Event, 4)
	go func() {
		for {
			typ, data, err := conn.Read(readCtx)
			if err != nil {
				return
			}
			if typ != websocket.MessageText {
				continue
			}
			var ev Event
			if err := json.Unmarshal(data, &ev); err != nil {
				continue
			}
			select {
			case events <- ev:
			default:
			}
		}
	}()

	// Wait for SEVERAL complete ping/pong cycles: the server pings every
	// keepalive interval and drops the socket when a pong is missing, so a
	// healthy connection keeps answering.
	deadline := time.Now().Add(5 * time.Second)
	for atomic.LoadInt32(&pings) < 3 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n := atomic.LoadInt32(&pings); n < 3 {
		t.Fatalf("keepalive pings answered = %d, want >= 3 (connection dropped?)", n)
	}

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 88), 88, 8000)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("push = %d, want 200", resp.StatusCode)
	}
	select {
	case ev := <-events:
		if ev.Event != EventUserDataChanged || ev.Seq != 1 {
			t.Fatalf("ws event = %+v, want userdata.changed seq 1", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no ws event after keepalive intervals")
	}
}

// ---- CodeRabbit PR #43 follow-ups ----

// The lazy window-map sweep is TIME-GATED (CodeRabbit PR #43): over the 4096
// threshold it runs at most once per window instead of on every request,
// expired windows are still reclaimed when it runs, and the per-account rate
// accounting is untouched.
func TestPushLimiterSweepIsTimeGated(t *testing.T) {
	l := NewPushLimiter(5, time.Minute)
	account := newUUID()
	expired := time.Now().Add(-time.Hour)

	stuffExpired := func() {
		for i := 0; i < 4097; i++ {
			l.windows[uuid.New()] = &pushWindow{resetAt: expired}
		}
	}

	// First Allow over the threshold: nextSweep is zero, so the sweep runs
	// and reclaims every expired window.
	stuffExpired()
	if ok, _ := l.Allow(account); !ok {
		t.Fatal("first Allow rejected")
	}
	if n := len(l.windows); n != 1 {
		t.Fatalf("windows after sweep = %d, want 1 (expired windows reclaimed)", n)
	}

	// Within the window the sweep is gated: a fresh batch of expired windows
	// survives Allow untouched.
	stuffExpired()
	if ok, _ := l.Allow(account); !ok {
		t.Fatal("second Allow rejected")
	}
	if n := len(l.windows); n != 4098 {
		t.Fatalf("windows after gated Allow = %d, want 4098 (sweep gated, nothing reclaimed)", n)
	}

	// Once the window elapses the sweep runs again and reclaims them.
	l.mu.Lock()
	l.nextSweep = time.Now().Add(-time.Second)
	l.mu.Unlock()
	if ok, _ := l.Allow(account); !ok {
		t.Fatal("third Allow rejected")
	}
	if n := len(l.windows); n != 1 {
		t.Fatalf("windows after elapsed-window sweep = %d, want 1", n)
	}
}

// A top-level JSON null is NOT a push object: decoding it into a struct would
// yield a zero-value request and a bogus 200 (CodeRabbit PR #43). The handler
// must reject it with 400 while an empty-ops object stays valid.
func TestPushRejectsNullBody(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	token := ts.token(t, newUUID())

	resp := rawPost(t, ts, "/v1/sync/push", token, `null`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("null body = %d, want 400", resp.StatusCode)
	}

	// An empty-ops object is still a valid (no-op) push.
	resp = ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("empty-ops push = %d, want 200", resp.StatusCode)
	}
}

// Trailing bytes over the wire cap hit the SAME MaxBytesReader on the second
// decode: that is a size violation (413), not a malformed body (400)
// (CodeRabbit PR #43).
func TestPushTrailingOverflowIs413(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	token := ts.token(t, newUUID())

	// The first decode succeeds; the trailing spaces push the second decode
	// past the 256 KiB cap.
	body := `{"ops":[]}` + strings.Repeat(" ", MaxPushBodyBytes)
	resp := rawPost(t, ts, "/v1/sync/push", token, body)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("trailing overflow = %d, want 413", resp.StatusCode)
	}
	var errBody map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&errBody); err != nil {
		t.Fatal(err)
	}
	if errBody["error"] != "body_too_large" {
		t.Fatalf("trailing overflow error = %v, want body_too_large", errBody)
	}
}

// A sink failing AFTER the commit must not swallow the change notice
// (CodeRabbit PR #43): the deletions are durable, the push still answers
// 500, but the WS userdata.changed event is published.
func TestDeletionAuditSinkFailureStillPublishesNotice(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	sink := &failingAuditor{failAt: 1}
	ts.svc.SetDeletionAuditor(sink)
	account := newUUID()
	profile := newUUID()
	token := ts.token(t, account)

	// Seed one committed op BEFORE the socket exists: the delete push below
	// is the only event this connection must receive.
	add := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 41), 41, 100)
	resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{add}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add push = %d, want 200", resp.StatusCode)
	}

	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.CloseNow()

	del := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 41), 41, 200)
	del.Deleted = ptr(true)
	resp = ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{del}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("delete push with down sink = %d, want 500", resp.StatusCode)
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	typ, data, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("ws read after post-commit audit failure: %v", err)
	}
	if typ != websocket.MessageText {
		t.Fatalf("ws message type = %v, want text", typ)
	}
	var ev Event
	if err := json.Unmarshal(data, &ev); err != nil {
		t.Fatal(err)
	}
	if ev.Event != EventUserDataChanged || ev.Seq != 2 {
		t.Fatalf("ws event = %+v, want userdata.changed seq 2 (committed cursor)", ev)
	}
}

// ---- GET /v1/sync/state (follow-up после PR #48) ----

// The state endpoint answers with the account's current sync cursor, the
// number of live WS connections (devices) and the server time. It is
// informational: the cursor here is NOT what clients use for sync decisions.
func TestSyncStateResponseShape(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	acc := newUUID()
	token := ts.token(t, acc)

	resp := ts.get(t, "/v1/sync/state", token)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/sync/state = %d, want 200", resp.StatusCode)
	}
	var body struct {
		Cursor     int64  `json:"cursor"`
		Devices    int    `json:"devices"`
		ServerTime string `json:"serverTime"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Cursor != 0 {
		t.Fatalf("fresh account cursor = %d, want 0", body.Cursor)
	}
	if body.Devices != 0 {
		t.Fatalf("fresh account devices = %d, want 0", body.Devices)
	}
	if _, err := time.Parse(time.RFC3339, body.ServerTime); err != nil {
		t.Fatalf("serverTime %q not RFC3339: %v", body.ServerTime, err)
	}

	// After a push the state cursor equals the committed last_seq.
	profile := newUUID()
	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 21), 21, 1000)
	pushResp, err := ts.svc.Push(context.Background(), acc,
		PushRequest{DeviceID: "dev-test", Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	resp2 := ts.get(t, "/v1/sync/state", token)
	defer resp2.Body.Close()
	var body2 struct {
		Cursor  int64 `json:"cursor"`
		Devices int   `json:"devices"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&body2); err != nil {
		t.Fatal(err)
	}
	if body2.Cursor != pushResp.Cursor || body2.Cursor <= 0 {
		t.Fatalf("state cursor after push = %d, want push cursor %d (> 0)", body2.Cursor, pushResp.Cursor)
	}
}

// devices counts the account's live WS connections: it follows the hub
// subscription, not the session.
func TestSyncStateDevices(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	acc := newUUID()
	token := ts.token(t, acc)

	_, unsub, err := ts.hub.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}

	resp := ts.get(t, "/v1/sync/state", token)
	defer resp.Body.Close()
	var body struct {
		Devices int `json:"devices"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Devices != 1 {
		t.Fatalf("devices with one live WS sub = %d, want 1", body.Devices)
	}

	unsub()
	resp2 := ts.get(t, "/v1/sync/state", token)
	defer resp2.Body.Close()
	var body2 struct {
		Devices int `json:"devices"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&body2); err != nil {
		t.Fatal(err)
	}
	if body2.Devices != 0 {
		t.Fatalf("devices after unsub = %d, want 0", body2.Devices)
	}
}

// CodeRabbit PR #51: bootstrap that CREATED the account's first personal
// profile (fresh account, or the only profile was tombstoned) commits a new
// sync revision - the handler must publish userdata.changed, so a device
// that already consumed the deletion notice pulls the replacement instead
// of waiting for the periodic sync (default interval 5 min). An unchanged
// account (a live profile already exists) publishes nothing.
func TestBootstrapPublishesChangedWhenFirstProfileCreated(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"
	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.CloseNow()

	readCtx, cancelRead := context.WithCancel(context.Background())
	defer cancelRead()
	events := make(chan Event, 4)
	go func() {
		for {
			typ, data, err := conn.Read(readCtx)
			if err != nil {
				return
			}
			if typ != websocket.MessageText {
				continue
			}
			var ev Event
			if err := json.Unmarshal(data, &ev); err != nil {
				continue
			}
			select {
			case events <- ev:
			default:
			}
		}
	}()

	// Wait for the server to register the subscription BEFORE bootstrapping:
	// the publish is synchronous, an unregistered socket would silently drop
	// the notice and flake the test.
	deadline := time.Now().Add(5 * time.Second)
	for {
		ts.hub.mu.Lock()
		n := len(ts.hub.subs[account])
		ts.hub.mu.Unlock()
		if n > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("ws subscription not registered in time")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Fresh account: bootstrap creates the first profile -> notice owed.
	// Subscribe directly to the hub BEFORE the POST: Hub.Publish enqueues
	// before the HTTP response is written, so the non-blocking checks below
	// are deterministic - no delivery-latency race (CodeRabbit PR #51).
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()
	resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap = %d, want 200", resp.StatusCode)
	}
	select {
	case ev := <-events:
		if ev.Event != EventUserDataChanged || ev.Seq != 1 {
			t.Fatalf("ws event = %+v, want userdata.changed seq 1 (the created profile's seq)", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no userdata.changed notice after bootstrap created the first profile")
	}
	select {
	case <-hubSub:
	default:
		t.Fatal("hub did not enqueue the notice for the created profile")
	}

	// Second bootstrap: the profile exists -> nothing changed, no notice.
	resp2 := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap 2 = %d, want 200", resp2.StatusCode)
	}
	select {
	case ev := <-hubSub:
		t.Fatalf("hub enqueued an event after an unchanged bootstrap = %+v", ev)
	default:
	}
}

// Round-2 finding B (handler side): an attempt may COMMIT the first-profile
// creation (EnsureFirstProfile commits before the snapshot) and then fail.
// The committed seq is durable and other devices never observe it through
// this bootstrap, so handleBootstrap must still publish userdata.changed for
// it BEFORE answering the error (precedent: PostCommitAuditError in
// handlePush). The seam fake reproduces the failure deterministically.
func TestBootstrapPublishesCreationWhenSnapshotFails(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	// Subscribe BEFORE the POST: Hub.Publish enqueues before the HTTP
	// response is written, so the check below is deterministic.
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()
	ts.svc.bootstrapAttempt = func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
		return BootstrapResponse{}, ProfileCreation{Created: true, Seq: 1}, errors.New("snapshot boom")
	}

	resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("bootstrap = %d, want 500 (the snapshot failed)", resp.StatusCode)
	}
	var body map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if body["error"] != "internal" {
		t.Fatalf("error code = %q, want %q", body["error"], "internal")
	}
	select {
	case ev := <-hubSub:
		if ev.Event != EventUserDataChanged || ev.Seq != 1 {
			t.Fatalf("hub event = %+v, want userdata.changed seq 1 (the committed creation)", ev)
		}
	default:
		t.Fatal("hub did not enqueue the notice for the committed creation")
	}
}

// Round-2 finding D (handler side): ErrBootstrapNoLiveProfile (every attempt
// delivered only tombstones) maps to HTTP 503 + Retry-After - RETRYABLE, not
// a 200 with tombstones and not a generic 500. Nothing was created, so no
// notice is owed.
func TestBootstrapNoLiveProfileMapsTo503Retryable(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()
	ts.svc.bootstrapAttempt = func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
		return BootstrapResponse{}, ProfileCreation{}, ErrBootstrapNoLiveProfile
	}

	resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("bootstrap = %d, want 503 (retryable: no live profile)", resp.StatusCode)
	}
	retryAfter := resp.Header.Get("Retry-After")
	if seconds, err := strconv.Atoi(retryAfter); err != nil || seconds <= 0 {
		t.Fatalf("Retry-After = %q, want a positive number of seconds", retryAfter)
	}
	var body map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if body["error"] != "bootstrap_no_live_profile" {
		t.Fatalf("error code = %q, want %q", body["error"], "bootstrap_no_live_profile")
	}
	select {
	case ev := <-hubSub:
		t.Fatalf("hub enqueued an event although nothing was created = %+v", ev)
	default:
	}
}

// CodeRabbit PR #52 / Greptile PR #52 G3: the torrent conflict-raise path
// WRITES the server row (the metadata_conflict flag flip at a fresh seq) even
// though no op comes back "applied" - the hub must still get the
// userdata.changed notice so other devices pull the new revision. A repeat
// conflict changes nothing (flag already raised, no seq bump) and stays
// silent.
func TestPushTorrentConflictRaisePublishesChangedOnce(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	// Subscribe BEFORE the POSTs: Hub.Publish enqueues before the HTTP
	// response is written, so the checks below are deterministic (the
	// CodeRabbit PR #51 pattern).
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()

	push := func(op PushOp) PushResponse {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d, want 200", resp.StatusCode)
		}
		var pr PushResponse
		if err := json.NewDecoder(resp.Body).Decode(&pr); err != nil {
			t.Fatalf("decode push response: %v", err)
		}
		return pr
	}

	// 1. Applied push -> notice (baseline).
	pr := push(torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"))
	if len(pr.Results) != 1 || pr.Results[0].Status != "applied" {
		t.Fatalf("seed push = %+v, want applied", pr.Results)
	}
	select {
	case <-hubSub:
	default:
		t.Fatal("hub did not enqueue the notice for the applied push")
	}

	// 2. Conflict raise flips the server-owned flag -> notice owed.
	conflictOp := torrentOp(uuid.NewString(), hashA, torrentFields("X", 999), "add")
	pr = push(conflictOp)
	if len(pr.Results) != 1 || pr.Results[0].Status != "conflict" ||
		pr.Results[0].Code != CodeTorrentMetadataMismatch {
		t.Fatalf("mismatched push = %+v, want conflict %s", pr.Results, CodeTorrentMetadataMismatch)
	}
	select {
	case <-hubSub:
	default:
		t.Fatal("hub did not enqueue the notice for the conflict raise that wrote the server row")
	}

	// 3. Repeat conflict (same op retried): silent.
	pr = push(conflictOp)
	if len(pr.Results) != 1 || pr.Results[0].Status != "conflict" {
		t.Fatalf("repeat push = %+v, want conflict", pr.Results)
	}
	select {
	case ev := <-hubSub:
		t.Fatalf("hub enqueued a notice for a repeat conflict: %+v", ev)
	default:
	}
}
