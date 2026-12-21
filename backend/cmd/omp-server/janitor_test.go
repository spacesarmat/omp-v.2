package main

import (
	"context"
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

// TestJanitorLoopSurvivesFailedTicks: with a dead pool and a short interval
// the loop must survive failing sweeps (log and continue, never kill the
// process) and return when the context is cancelled.
func TestJanitorLoopSurvivesFailedTicks(t *testing.T) {
	pool := deadPool(t)
	store := auth.NewStore(pool)
	ctx, cancel := context.WithCancel(context.Background())

	done := make(chan struct{})
	go func() {
		janitorLoop(ctx, store, pool, 10*time.Millisecond)
		close(done)
	}()

	// Let several failing ticks happen, then cancel.
	time.Sleep(80 * time.Millisecond)
	cancel()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("janitorLoop did not return after cancel")
	}
}
