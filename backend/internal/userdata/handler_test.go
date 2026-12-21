package userdata

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
	// pairing + the IP limiters back the /v1/pairing/* surface
	// (task 4.8 poll now; start/preview/approve routes in task 5).
	// pollLimiter/cancelLimiter landed with the PR #61 Greptile finding.
	pairing        *PairingService
	startLimiter   *IPLimiter
	previewLimiter *IPLimiter
	approveLimiter *IPLimiter
	pollLimiter    *IPLimiter
	cancelLimiter  *IPLimiter
	// devices backs the /v1/devices surface (task 6).
	devices *DeviceRegistry
}

func newTestServer(t *testing.T, pushLimit int) *testServer {
	return newTestServerLimits(t, pushLimit, DefaultBootstrapLimitPerMin, DefaultWipeLimitPerMin)
}

func newTestServerLimits(t *testing.T, pushLimit, bootstrapLimit, wipeLimit int) *testServer {
	t.Helper()
	svc := NewService(testPool)
	auditor := NewMemoryDeletionAuditor()
	svc.SetDeletionAuditor(auditor)
	// Pairing service over the shared test DB with a fixed 32-byte test key
	// and the real clock (poll tests backdate rows instead of injecting time).
	pairingSvc, err := NewPairingService(testPool, bytes.Repeat([]byte{0x42}, 32), time.Now)
	if err != nil {
		t.Fatalf("NewPairingService: %v", err)
	}
	ts := &testServer{
		sessions: NewSessionStore(),
		auditor:  auditor,
		svc:      svc,
		hub:      NewHub(),
		pairing:  pairingSvc,
		devices:  NewDeviceRegistry(testPool),
		// Limits per the plan Global Constraints (start 5/min/IP, preview
		// 10/min/IP, approve 10/min/account; poll/cancel 5/min/IP per the
		// PR #61 Greptile finding); task 5 wires the routes.
		startLimiter:   NewIPLimiter(5, time.Minute),
		previewLimiter: NewIPLimiter(10, time.Minute),
		approveLimiter: NewIPLimiter(10, time.Minute),
		pollLimiter:    NewIPLimiter(DefaultPollLimitPerIP, time.Minute),
		cancelLimiter:  NewIPLimiter(DefaultCancelLimitPerIP, time.Minute),
	}
	h := NewHandler(svc, ts.sessions,
		NewPushLimiter(pushLimit, time.Minute),
		NewPushLimiter(bootstrapLimit, time.Minute),
		NewPushLimiter(wipeLimit, time.Minute),
		// ADR-030 phase 3 (owner decision 5): the register budget is
		// 10/min per account; TestHandleDeviceRegisterRateLimited pins
		// exactly this window.
		NewPushLimiter(10, time.Minute),
		ts.hub, ts.pairing, ts.startLimiter, ts.previewLimiter, ts.approveLimiter,
		ts.pollLimiter, ts.cancelLimiter, ts.devices)
	ts.handler = h
	ts.srv = httptest.NewServer(h)
	t.Cleanup(ts.srv.Close)
	return ts
}

func (ts *testServer) token(t *testing.T, account uuid.UUID) string {
	t.Helper()
	tok, err := ts.sessions.Issue(context.Background(), account, "dev-test")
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

	if err := ts.sessions.Revoke(dialCtx, token); err != nil {
		t.Fatalf("sessions.Revoke: %v", err)
	}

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

// ADR-030 phase 2: bootstrap CREATES nothing, so it never owes a
// userdata.changed notice - not on a fresh account, not on a repeat. The
// push-path publishes are covered by their own tests. Hub-subscription-only
// (no WS dial): Hub.Publish enqueues before the HTTP response is written, so
// the negative checks are deterministic.
func TestBootstrapPublishesNothing(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()

	for i := 1; i <= 2; i++ {
		resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("bootstrap %d = %d, want 200", i, resp.StatusCode)
		}
		select {
		case ev := <-hubSub:
			t.Fatalf("hub enqueued %+v after bootstrap %d, want nothing", ev, i)
		default:
		}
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

// ---- ADR-030 phase 3: POST /v1/devices/register (HTTP layer, task 2) ----

// assertRegisterError checks the register wire-error contract: status +
// {"error": <code>} body (readRespBody closes the body, so it is read once).
func assertRegisterError(t *testing.T, resp *http.Response, wantStatus int, wantCode string) {
	t.Helper()
	body := readRespBody(t, resp)
	if resp.StatusCode != wantStatus {
		t.Fatalf("status = %d, want %d (body: %s)", resp.StatusCode, wantStatus, body)
	}
	var errBody map[string]string
	if err := json.Unmarshal([]byte(body), &errBody); err != nil {
		t.Fatalf("decode error body %q: %v", body, err)
	}
	if errBody["error"] != wantCode {
		t.Fatalf("error code = %q, want %q (body: %s)", errBody["error"], wantCode, body)
	}
}

// A user session registers a fresh device UUID: 200 {status, deviceId}, the
// devices row is created under the SESSION account (never a body field -
// ADR-005) and GET /v1/devices lists it.
func TestHandleDeviceRegisterOK(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID := newUUID()
	cleanupDevice(t, deviceID)

	resp := ts.post(t, "/v1/devices/register", ts.token(t, account), map[string]any{
		"deviceId": deviceID.String(),
		"name":     "Living Room TV",
		"platform": "tizen",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("register status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body struct {
		Status   string `json:"status"`
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Status != "registered" || body.DeviceID != deviceID.String() {
		t.Fatalf("body = %+v, want {registered %s}", body, deviceID)
	}

	// The row is created under the session account...
	var owner uuid.UUID
	if err := testPool.QueryRow(context.Background(),
		`SELECT account_id FROM devices WHERE id = $1`, deviceID).Scan(&owner); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if owner != account {
		t.Fatalf("owner = %v, want the session account %v", owner, account)
	}
	// ...and the list surface sees it.
	listResp := ts.get(t, "/v1/devices", ts.token(t, account))
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list status = %d, want 200", listResp.StatusCode)
	}
	if listBody := readRespBody(t, listResp); !strings.Contains(listBody, deviceID.String()) {
		t.Fatalf("GET /v1/devices does not list the registered device: %s", listBody)
	}
}

// Malformed JSON, a null literal and empty fields answer 400 invalid_body;
// a non-UUID deviceId answers 400 invalid_device_id. None of the rejected
// bodies reaches the DB.
func TestHandleDeviceRegisterInvalidBody(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	token := ts.token(t, account)

	// Malformed JSON / null literal -> invalid_body (the pointer-decode
	// discipline: the null literal must not pass as a valid request).
	assertRegisterError(t, rawPost(t, ts, "/v1/devices/register", token, `{"deviceId":`),
		http.StatusBadRequest, "invalid_body")
	assertRegisterError(t, rawPost(t, ts, "/v1/devices/register", token, `null`),
		http.StatusBadRequest, "invalid_body")

	// Missing / empty fields -> invalid_body (decision 5: the wire code for
	// the body's form, empty fields included).
	for _, body := range []map[string]any{
		{"name": "TV", "platform": "tizen"},                   // no deviceId
		{"deviceId": newUUID().String(), "platform": "tizen"}, // no name
		{"deviceId": newUUID().String(), "name": "TV"},        // no platform
		{"deviceId": "", "name": "TV", "platform": "tizen"},   // empty deviceId
	} {
		assertRegisterError(t, ts.post(t, "/v1/devices/register", token, body),
			http.StatusBadRequest, "invalid_body")
	}

	// Non-UUID deviceId -> invalid_device_id (no DB hit).
	assertRegisterError(t, ts.post(t, "/v1/devices/register", token, map[string]any{
		"deviceId": "not-a-uuid", "name": "TV", "platform": "tizen",
	}), http.StatusBadRequest, "invalid_device_id")

	// Nothing was created by the rejected bodies.
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE account_id = $1`, account).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("devices rows = %d, want 0 (rejected bodies must not register)", rows)
	}
}

// A register wire body over the 4 KiB cap fails in Decode with
// *http.MaxBytesError: the handler must answer 413 body_too_large, not
// 400 invalid_body - the SIZE cap trips BEFORE the rune-count field
// validation (a 5000-char name would otherwise answer 400 invalid_name),
// the same size-before-parse discipline as the approve body (Greptile
// PR #43). No devices row is created.
func TestHandleDeviceRegisterBodyTooLarge(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID := newUUID()
	cleanupDevice(t, deviceID)

	resp := ts.post(t, "/v1/devices/register", ts.token(t, account), map[string]any{
		"deviceId": deviceID.String(),
		"name":     strings.Repeat("a", 5000),
		"platform": "tizen",
	})
	assertRegisterError(t, resp, http.StatusRequestEntityTooLarge, "body_too_large")

	// The cap rejects before any DB work: no row for the body's UUID.
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE id = $1`, deviceID).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("devices rows = %d, want 0 (an over-cap body must not register)", rows)
	}
}

// Over-limit name/platform answer the decision-5 wire codes (the registry
// sentinels errRegisterNameInvalid / errRegisterPlatformInvalid mapped by
// the handler); rejected inputs never reach the DB.
func TestHandleDeviceRegisterValidation(t *testing.T) {
	ts := newTestServer(t, 1000)
	token := ts.token(t, newUUID())

	for _, tc := range []struct {
		name     string
		deviceID uuid.UUID
		body     map[string]any
		wantCode string
	}{
		{
			name:     "name over 100 runes",
			deviceID: newUUID(),
			body: map[string]any{
				"name":     strings.Repeat("я", MaxDeviceNameRunes+1),
				"platform": "tizen",
			},
			wantCode: "invalid_name",
		},
		{
			name:     "platform over 50 runes",
			deviceID: newUUID(),
			body: map[string]any{
				"name":     "TV",
				"platform": strings.Repeat("я", MaxDevicePlatformRunes+1),
			},
			wantCode: "invalid_platform",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Cleanup BEFORE the request: an unexpected success must not
			// leak the row (the devices_test.go fix-round pattern).
			tc.body["deviceId"] = tc.deviceID.String()
			cleanupDevice(t, tc.deviceID)
			assertRegisterError(t, ts.post(t, "/v1/devices/register", token, tc.body),
				http.StatusBadRequest, tc.wantCode)
			var rows int
			if err := testPool.QueryRow(context.Background(),
				`SELECT count(*) FROM devices WHERE id = $1`, tc.deviceID).Scan(&rows); err != nil {
				t.Fatal(err)
			}
			if rows != 0 {
				t.Fatalf("devices rows = %d, want 0 (rejected register must not create)", rows)
			}
		})
	}
}

// Registration is session-scope only (owner decision): a device-token
// principal answers 403 forbidden - BEFORE the body is read (a malformed
// body with a device token still answers 403, never 400) - and no DB work
// happens: no row for the body's UUID, the device's own token stays active.
func TestHandleDeviceRegisterDeviceTokenForbidden(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)
	freshID := newUUID()
	cleanupDevice(t, freshID)

	assertRegisterError(t, ts.post(t, "/v1/devices/register", plain, map[string]any{
		"deviceId": freshID.String(),
		"name":     "Cloned TV",
		"platform": "tizen",
	}), http.StatusForbidden, "forbidden")

	// The 403 precedes the body parse: a malformed body never turns into 400.
	assertRegisterError(t, rawPost(t, ts, "/v1/devices/register", plain, `not-json`),
		http.StatusForbidden, "forbidden")

	// No DB work happened.
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE id = $1`, freshID).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatal("device-token register created a row despite the 403")
	}
	if n := countActiveTokens(t, deviceID); n != 1 {
		t.Fatalf("device's own tokens = %d active, want 1 (forbidden register must not rotate)", n)
	}
}

// A UUID owned by ANOTHER account answers 409 device_account_conflict
// (decision 1, fail-closed: transfer only via re-pairing) and the foreign
// row stays untouched.
func TestHandleDeviceRegisterCrossAccountConflict(t *testing.T) {
	ts := newTestServer(t, 1000)
	accountA := newUUID()
	accountB := newUUID()
	deviceID := seedDevice(t, accountA, "Family TV", "tizen", nil)

	assertRegisterError(t, ts.post(t, "/v1/devices/register", ts.token(t, accountB), map[string]any{
		"deviceId": deviceID.String(),
		"name":     "Hijacked",
		"platform": "webos",
	}), http.StatusConflict, "device_account_conflict")

	// Account A's row is unchanged: owner, name and platform all intact.
	var (
		owner    uuid.UUID
		name     string
		platform string
	)
	if err := testPool.QueryRow(context.Background(),
		`SELECT account_id, name, platform FROM devices WHERE id = $1`, deviceID).
		Scan(&owner, &name, &platform); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if owner != accountA || name != "Family TV" || platform != "tizen" {
		t.Fatalf("row = %v/%q/%q, want account A's original values untouched", owner, name, platform)
	}
}

// Register rate limit: 10/min per account (owner decision 5) - over the
// window the server answers 429 rate_limited + Retry-After (the push
// rate-limit test pattern).
func TestHandleDeviceRegisterRateLimited(t *testing.T) {
	ts := newTestServer(t, 1000)
	token := ts.token(t, newUUID())

	register := func() *http.Response {
		t.Helper()
		deviceID := newUUID()
		cleanupDevice(t, deviceID)
		return ts.post(t, "/v1/devices/register", token, map[string]any{
			"deviceId": deviceID.String(),
			"name":     "TV",
			"platform": "tizen",
		})
	}

	// The first 10 calls of the window succeed (the fixture wires the
	// register budget at exactly 10/min per the plan).
	for i := 1; i <= 10; i++ {
		resp := register()
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("register %d status = %d, want 200", i, resp.StatusCode)
		}
	}
	// The 11th call over the window is rejected (headers stay readable
	// after assertRegisterError closed the body).
	resp := register()
	assertRegisterError(t, resp, http.StatusTooManyRequests, "rate_limited")
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After header")
	}
}

// Re-registration over HTTP stays idempotent and integrates with the Task 1
// registry semantics: the row updates (one row), the device's tokens are
// ROTATED (D3.4 - the seeded token stops verifying) and no new token is
// issued (decision 2: only pairing approve issues tokens).
func TestHandleDeviceRegisterIdempotent(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)
	token := ts.token(t, account)

	register := func(name string) {
		t.Helper()
		resp := ts.post(t, "/v1/devices/register", token, map[string]any{
			"deviceId": deviceID.String(),
			"name":     name,
			"platform": "tizen",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("register %q status = %d, want 200 (body: %s)", name, resp.StatusCode, readRespBody(t, resp))
		}
		var body struct {
			Status   string `json:"status"`
			DeviceID string `json:"deviceId"`
		}
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if body.Status != "registered" || body.DeviceID != deviceID.String() {
			t.Fatalf("body = %+v, want {registered %s}", body, deviceID)
		}
	}

	register("TV One (re-registered)")
	// D3.4 rotation through the HTTP layer: the seeded token is revoked.
	if n := countActiveTokens(t, deviceID); n != 0 {
		t.Fatalf("active tokens after register = %d, want 0 (rotation missing)", n)
	}
	if _, err := ts.devices.VerifyToken(context.Background(), plain); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken after register = %v, want errDeviceTokenInvalid", err)
	}

	register("TV One again")
	// One row, and the token count stays at the seeded one: register never
	// issues a new token and never resurrects a revoked one.
	var (
		rows   int
		tokens int
	)
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE id = $1`, deviceID).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("devices rows = %d, want exactly 1 (idempotent upsert)", rows)
	}
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM device_tokens WHERE device_id = $1`, deviceID).Scan(&tokens); err != nil {
		t.Fatal(err)
	}
	if tokens != 1 {
		t.Fatalf("device_tokens rows = %d, want 1 (register never issues a token)", tokens)
	}
}
