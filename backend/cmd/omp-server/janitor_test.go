package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spacesarmat/omp-v.2/backend/internal/auth"
)

// deadPool builds a pool over an unreachable DSN without pinging it, so any
// query against it fails fast with a connection error (port 1 is reserved and
// nothing listens there).
func deadPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig("postgres://omp:dummy@127.0.0.1:1/none")
	if err != nil {
		t.Fatalf("parse dead DSN: %v", err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("new pool: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// TestSweepOnceDeadPool: with an unreachable database sweepOnce must return
// an error and must not panic.
func TestSweepOnceDeadPool(t *testing.T) {
	pool := deadPool(t)
	store := auth.NewStore(pool)

	codes, sessions, err := sweepOnce(context.Background(), store, pool)
	if err == nil {
		t.Fatal("sweepOnce against dead pool: expected error, got nil")
	}
	if codes != 0 || sessions != 0 {
		t.Errorf("sweepOnce counts = (%d, %d), want (0, 0) on failure", codes, sessions)
	}
}

// TestJanitorLoopStopsOnCtx: an already-cancelled context makes the loop
// return immediately.
func TestJanitorLoopStopsOnCtx(t *testing.T) {
	pool := deadPool(t)
	store := auth.NewStore(pool)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	done := make(chan struct{})
	go func() {
		janitorLoop(ctx, store, pool, time.Hour)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("janitorLoop did not return on cancelled context")
	}
}

// TestJanitorLoopSurvivesFailedTicks: with an always-failing sweeper the
// loop must survive failing sweeps (log and continue) and keep ticking until
// the context is cancelled. Synchronisation is via sweep NOTIFICATIONS, not a
// fixed sleep: a fixed sleep rejects correct code when the worker starts
// after the sleep on a slow CI runner (CodeRabbit PR #66). Waiting for the
// second notification catches a loop that returned after its first failed
// sweep, and the non-blocking done check before cancel catches a loop that
// exited without ever being cancelled.
func TestJanitorLoopSurvivesFailedTicks(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	swept := make(chan struct{}, 64)
	sweep := func(context.Context) (int, int, error) {
		select {
		case swept <- struct{}{}:
		default: // never block the loop if the test stops reading
		}
		return 0, 0, errors.New("sweep boom")
	}

	done := make(chan struct{})
	go func() {
		janitorTick(ctx, sweep, 10*time.Millisecond)
		close(done)
	}()

	// Wait for two failing sweeps (bounded): a loop that returned after the
	// first failed sweep never sends the second signal.
	for range 2 {
		select {
		case <-swept:
		case <-time.After(5 * time.Second):
			cancel()
			t.Fatal("janitorTick did not run a second sweep within 5s; the loop must keep ticking after a failed sweep")
		}
	}
	// The loop must still be alive at cancel time: a loop that exited after
	// the second failed sweep would have closed done by now (CodeRabbit).
	select {
	case <-done:
		cancel()
		t.Fatal("janitorTick exited after the second failed sweep; it must keep ticking until the context is cancelled")
	default:
	}
	cancel()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("janitorTick did not return after cancel")
	}
}
