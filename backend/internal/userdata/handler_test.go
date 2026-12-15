package userdata

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

// ---- test scaffolding for the /v1/sync/* HTTP surface (task 4.3) ----

type testServer struct {
	srv      *httptest.Server
	sessions *SessionStore
	auditor  *MemoryDeletionAuditor
	svc      *Service
	hub      *Hub
}

func newTestServer(t *testing.T, pushLimit int) *testServer {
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
	h := NewHandler(svc, ts.sessions, NewPushLimiter(pushLimit, time.Minute), ts.hub)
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
	pullA, err := ts.svc.Pull(ctx, accountA, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(pullA.Changes) != 1 {
		t.Fatalf("account A changes = %d, want 1", len(pullA.Changes))
	}
	// ...and account B sees nothing.
	pullB, err := ts.svc.Pull(ctx, accountB, 0, 100)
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
