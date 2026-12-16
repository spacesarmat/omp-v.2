// Follow-up to PR #46 (ADR-029): the per-account wipe generation counter.
// The counter is monotonic and raised ONLY by a real wipe (an idempotent
// repeat does not bump it); sync requests carry the last-seen generation and
// a mismatch triggers FULL_RESYNC_REQUIRED. This file pins the bump side
// (Task 1); the gate side lands with the sync tests (Task 2).
package userdata

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// scanWipeGeneration reads sync_seq.wipe_generation; ok is false when the
// account has no sync_seq row.
func scanWipeGeneration(t *testing.T, account uuid.UUID) (int64, bool) {
	t.Helper()
	var gen int64
	err := testPool.QueryRow(context.Background(),
		`SELECT wipe_generation FROM sync_seq WHERE account_id = $1`, account).Scan(&gen)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false
	}
	if err != nil {
		t.Fatalf("scan wipe_generation: %v", err)
	}
	return gen, true
}

// TestWipeBumpsGenerationExactlyOnce: a real wipe raises wipe_generation
// from 0 to 1 exactly once; the idempotent repeat neither bumps it again
// nor records a second audit row.
func TestWipeBumpsGenerationExactlyOnce(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()
	seedWipeTables(t, account, profile)

	res, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe: %v", err)
	}
	if res.Generation != 1 {
		t.Fatalf("first wipe generation = %d, want 1", res.Generation)
	}
	if gen, ok := scanWipeGeneration(t, account); !ok || gen != 1 {
		t.Fatalf("post-wipe wipe_generation = (%d,%v), want (1,true)", gen, ok)
	}
	// The seq horizon is still reset to (0,0) (4.4 behavior preserved).
	if last, retained, ok := scanSeq(t, account); !ok || last != 0 || retained != 0 {
		t.Fatalf("post-wipe sync_seq = (%d,%d,%v), want (0,0,true)", last, retained, ok)
	}

	// Idempotent repeat: no second bump, no second audit row.
	res2, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("repeat wipe: %v", err)
	}
	if res2.Generation != 1 {
		t.Fatalf("repeat wipe generation = %d, want 1 (unchanged)", res2.Generation)
	}
	if gen, _ := scanWipeGeneration(t, account); gen != 1 {
		t.Fatalf("post-repeat wipe_generation = %d, want 1", gen)
	}
	if n := auditRowCount(t, account); n != 1 {
		t.Fatalf("deletion_audit rows after repeat = %d, want 1", n)
	}
}

// TestWipeEmptyAccountNoBump: wiping a fresh account (no sync_seq row, no
// data) must NOT create a sync_seq row and must report generation 0.
func TestWipeEmptyAccountNoBump(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	res, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe empty account: %v", err)
	}
	if res.Generation != 0 {
		t.Fatalf("empty-account wipe generation = %d, want 0", res.Generation)
	}
	if n := countRows(t, "sync_seq", account); n != 0 {
		t.Fatalf("sync_seq rows created for empty account = %d, want 0", n)
	}
}

// TestWipeAfterPostWipePushBumpsAgain: every real wipe is a new event - a
// wipe following post-wipe pushes (last_seq climbing back up, the PR #46
// residual-window scenario) raises the generation again (1 -> 2).
func TestWipeAfterPostWipePushBumpsAgain(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	// Pre-wipe state: two pushes allocate seq 1..2 (distinct keys, no LWW).
	op1 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 42), 42, 1000)
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op1}}); err != nil {
		t.Fatalf("push 1: %v", err)
	}
	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 43), 43, 1001)
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op2}}); err != nil {
		t.Fatalf("push 2: %v", err)
	}

	// Wipe #1: generation 0 -> 1.
	res, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe 1: %v", err)
	}
	if res.Generation != 1 {
		t.Fatalf("wipe 1 generation = %d, want 1", res.Generation)
	}

	// Post-wipe push from another device (generation-aware): last_seq
	// climbs back up - the residual-window scenario of PR #46.
	op3 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 44), 44, 1002)
	if _, err := svc.Push(ctx, account, PushRequest{Generation: 1, Ops: []PushOp{op3}}); err != nil {
		t.Fatalf("post-wipe push: %v", err)
	}

	// Wipe #2: a real wipe again -> generation 1 -> 2.
	res2, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe 2: %v", err)
	}
	if res2.Generation != 2 {
		t.Fatalf("wipe 2 generation = %d, want 2", res2.Generation)
	}
	if gen, _ := scanWipeGeneration(t, account); gen != 2 {
		t.Fatalf("post-wipe-2 wipe_generation = %d, want 2", gen)
	}
}

// ---- Task 2: generation gates in the sync service ----

// TestResidualWindowClosedByGeneration is the key end-to-end of the PR #46
// residual window: after a wipe, post-wipe pushes climb last_seq back ABOVE
// a stale device cursor, so the cursor gate alone would pass silently. The
// generation gate must catch the stale device (its generation predates the
// wipe) while a generation-aware device proceeds and receives the post-wipe
// revisions.
func TestResidualWindowClosedByGeneration(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	// Pre-wipe: three pushes allocate seq 1..3; device B's cursor ends at 3.
	for i := 1; i <= 3; i++ {
		op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, i), i, int64(1000+i))
		if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}}); err != nil {
			t.Fatalf("pre-wipe push %d: %v", i, err)
		}
	}

	// Wipe: generation 0 -> 1, last_seq -> 0.
	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}

	// Post-wipe device C pushes one batch of 4 ops: last_seq climbs to 4,
	// ABOVE the stale cursor 3 - the cursor gate alone would pass now.
	ops := make([]PushOp, 0, 4)
	for i := 4; i <= 7; i++ {
		ops = append(ops, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, i), i, int64(1000+i)))
	}
	if _, err := svc.Push(ctx, account, PushRequest{Generation: 1, Ops: ops}); err != nil {
		t.Fatalf("post-wipe push: %v", err)
	}
	if last, _, ok := scanSeq(t, account); !ok || last != 4 {
		t.Fatalf("post-residual-push last_seq = (%d,%v), want 4", last, ok)
	}

	// Stale device B (cursor 3, generation 0 - predates the wipe): the
	// cursor gate passes (3 <= 4) but the generation gate must fire.
	if _, err := svc.Pull(ctx, account, 3, 10, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("stale-generation pull err = %v, want ErrFullResyncRequired", err)
	}

	// Generation-aware device: the same cursor proceeds and receives the
	// post-wipe revision (seq 4).
	resp, err := svc.Pull(ctx, account, 3, 10, 1)
	if err != nil {
		t.Fatalf("current-generation pull: %v", err)
	}
	if len(resp.Changes) != 1 || resp.Changes[0].Seq != 4 {
		t.Fatalf("pull changes = %+v, want one change at seq 4", resp.Changes)
	}
	if resp.Generation != 1 {
		t.Fatalf("pull response generation = %d, want 1", resp.Generation)
	}
}

// TestPushStaleGenerationRejected: after a wipe, a push carrying a stale
// generation (0) is rejected WHOLE - no op is applied - while the
// generation-aware push proceeds.
func TestPushStaleGenerationRejected(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 7), 7, 1000)
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}}); err != nil {
		t.Fatalf("pre-wipe push: %v", err)
	}
	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}

	// Stale generation: whole-batch rejection, nothing lands.
	stale := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 8), 8, 1001)
	if _, err := svc.Push(ctx, account, PushRequest{Generation: 0, Ops: []PushOp{stale}}); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("stale-generation push err = %v, want ErrFullResyncRequired", err)
	}
	if n := countRows(t, "user_watchlist", account); n != 0 {
		t.Fatalf("stale-generation push applied %d watchlist rows, want 0", n)
	}

	// Current generation: proceeds and the response carries it back.
	fresh := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 9), 9, 1002)
	resp, err := svc.Push(ctx, account, PushRequest{Generation: 1, Ops: []PushOp{fresh}})
	if err != nil {
		t.Fatalf("current-generation push: %v", err)
	}
	if resp.Generation != 1 {
		t.Fatalf("push response generation = %d, want 1", resp.Generation)
	}
	if n := countRows(t, "user_watchlist", account); n != 1 {
		t.Fatalf("current-generation push applied %d watchlist rows, want 1", n)
	}
}

// TestGenerationZeroBackwardCompat: an account with no wipe behaves exactly
// as before the change for clients that send no generation (0). After a
// wipe, the same generation-0 client gets the full-resync signal.
func TestGenerationZeroBackwardCompat(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 5), 5, 1000)
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("generation-less push: %v", err)
	}
	if resp.Generation != 0 {
		t.Fatalf("pre-wipe push response generation = %d, want 0", resp.Generation)
	}
	if _, err := svc.Pull(ctx, account, 0, 10, 0); err != nil {
		t.Fatalf("generation-less pull: %v", err)
	}

	if _, err := svc.WipeUserData(ctx, account); err != nil {
		t.Fatalf("wipe: %v", err)
	}
	if _, err := svc.Pull(ctx, account, 0, 10, 0); !errors.Is(err, ErrFullResyncRequired) {
		t.Fatalf("post-wipe generation-less pull err = %v, want ErrFullResyncRequired", err)
	}
}

// TestSyncResponsesCarryGeneration: all sync responses (and the wipe
// response) carry the account's current generation so clients keep their
// stored value fresh with every exchange.
func TestSyncResponsesCarryGeneration(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account, profile := newUUID(), newUUID()

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 6), 6, 1000)
	pushResp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("push: %v", err)
	}
	if pushResp.Generation != 0 {
		t.Fatalf("pre-wipe push generation = %d, want 0", pushResp.Generation)
	}

	wipeResp, err := svc.WipeUserData(ctx, account)
	if err != nil {
		t.Fatalf("wipe: %v", err)
	}
	if wipeResp.Generation != 1 {
		t.Fatalf("wipe generation = %d, want 1", wipeResp.Generation)
	}

	bootResp, _, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	if bootResp.Generation != 1 {
		t.Fatalf("bootstrap generation = %d, want 1", bootResp.Generation)
	}

	pullResp, err := svc.Pull(ctx, account, 0, 10, 1)
	if err != nil {
		t.Fatalf("pull: %v", err)
	}
	if pullResp.Generation != 1 {
		t.Fatalf("pull generation = %d, want 1", pullResp.Generation)
	}

	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 7), 7, 1001)
	pushResp2, err := svc.Push(ctx, account, PushRequest{Generation: 1, Ops: []PushOp{op2}})
	if err != nil {
		t.Fatalf("post-wipe push: %v", err)
	}
	if pushResp2.Generation != 1 {
		t.Fatalf("post-wipe push generation = %d, want 1", pushResp2.Generation)
	}
}

// ---- Task 3: HTTP surface of the generation contract ----

// TestPullGenerationQueryParam pins GET /v1/sync/pull?generation=N
// (ADR-029): the parameter is optional, absent means 0, and a garbage or
// negative value is a 400 invalid_generation - not a 500 and not a silent
// 0. The wipe response also carries the generation over the wire.
func TestPullGenerationQueryParam(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account, profile := newUUID(), newUUID()
	token := ts.token(t, account)

	do := func(method, path string, body any) *httptest.ResponseRecorder {
		t.Helper()
		var req *http.Request
		var err error
		if body != nil {
			buf, merr := json.Marshal(body)
			if merr != nil {
				t.Fatalf("marshal body: %v", merr)
			}
			req, err = http.NewRequest(method, path, strings.NewReader(string(buf)))
			if err == nil {
				req.Header.Set("Content-Type", "application/json")
			}
		} else {
			req, err = http.NewRequest(method, path, nil)
		}
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		ts.handler.ServeHTTP(w, req)
		return w
	}

	// Pre-wipe state: one push, then wipe the account (server gen -> 1).
	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 42), 42, 1000)
	if w := do(http.MethodPost, "/v1/sync/push", map[string]any{
		"deviceId": "dev-test", "cursor": 0, "ops": []PushOp{op},
	}); w.Code != http.StatusOK {
		t.Fatalf("push = %d, want 200", w.Code)
	}
	w := do(http.MethodDelete, "/v1/userdata", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("wipe = %d, want 200", w.Code)
	}
	var wipeRes WipeResult
	if err := json.Unmarshal(w.Body.Bytes(), &wipeRes); err != nil {
		t.Fatalf("decode wipe response: %v", err)
	}
	if wipeRes.Generation != 1 {
		t.Fatalf("wipe response generation = %d, want 1", wipeRes.Generation)
	}

	pull := func(query string) *httptest.ResponseRecorder {
		t.Helper()
		return do(http.MethodGet, "/v1/sync/pull?"+query, nil)
	}

	// Stale generation (and absent generation == 0): 409 FULL_RESYNC_REQUIRED.
	w = pull("cursor=0&generation=0")
	if w.Code != http.StatusConflict {
		t.Fatalf("pull generation=0 = %d, want 409", w.Code)
	}
	if !strings.Contains(w.Body.String(), "FULL_RESYNC_REQUIRED") {
		t.Fatalf("pull generation=0 body = %q, want FULL_RESYNC_REQUIRED", w.Body.String())
	}
	if w := pull("cursor=0"); w.Code != http.StatusConflict {
		t.Fatalf("pull without generation = %d, want 409", w.Code)
	}

	// Current generation: 200 and the response carries the generation back.
	w = pull("cursor=0&generation=1")
	if w.Code != http.StatusOK {
		t.Fatalf("pull generation=1 = %d, want 200", w.Code)
	}
	var pullRes PullResponse
	if err := json.Unmarshal(w.Body.Bytes(), &pullRes); err != nil {
		t.Fatalf("decode pull response: %v", err)
	}
	if pullRes.Generation != 1 {
		t.Fatalf("pull response generation = %d, want 1", pullRes.Generation)
	}

	// Garbage/negative generation: 400 invalid_generation, not 500/409.
	for _, q := range []string{"generation=abc", "generation=-1"} {
		w := pull(q)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("pull %s = %d, want 400", q, w.Code)
		}
		if !strings.Contains(w.Body.String(), "invalid_generation") {
			t.Fatalf("pull %s body = %q, want invalid_generation", q, w.Body.String())
		}
	}
}
