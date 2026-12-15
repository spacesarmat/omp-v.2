// Follow-up to PR #46 (ADR-029): the per-account wipe generation counter.
// The counter is monotonic and raised ONLY by a real wipe (an idempotent
// repeat does not bump it); sync requests carry the last-seen generation and
// a mismatch triggers FULL_RESYNC_REQUIRED. This file pins the bump side
// (Task 1); the gate side lands with the sync tests (Task 2).
package userdata

import (
	"context"
	"errors"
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

	// Post-wipe push from another device: last_seq climbs back up.
	op3 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 44), 44, 1002)
	if _, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op3}}); err != nil {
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
