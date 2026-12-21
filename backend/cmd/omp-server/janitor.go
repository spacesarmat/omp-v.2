package main

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spacesarmat/omp-v.2/backend/internal/auth"
)

// sweepOnce runs both janitor sweeps in one pass and reports how many rows
// each removed: expired login codes (auth.SweepExpiredCodes) and expired
// sessions (auth.Store.SweepExpired). This is the ticker work that closes
// follow-up F7 - without it, expired codes/sessions accumulate forever.
func sweepOnce(ctx context.Context, store *auth.Store, pool *pgxpool.Pool) (codes, sessions int, err error) {
	codes, err = auth.SweepExpiredCodes(ctx, pool)
	if err != nil {
		return 0, 0, fmt.Errorf("sweep expired codes: %w", err)
	}
	sessions, err = store.SweepExpired(ctx)
	if err != nil {
		return codes, 0, fmt.Errorf("sweep expired sessions: %w", err)
	}
	return codes, sessions, nil
}

// janitorLoop ticks every interval and runs sweepOnce. Sweep failures are
// logged and the loop continues - a dead database must never kill the
// process (the HTTP server keeps serving; the next tick retries). The loop
// returns when ctx is cancelled.
func janitorLoop(ctx context.Context, store *auth.Store, pool *pgxpool.Pool, interval time.Duration) {
	janitorTick(ctx, func(ctx context.Context) (int, int, error) {
		return sweepOnce(ctx, store, pool)
	}, interval)
}

// janitorTick is the loop proper. The sweep function is injectable so tests
// can count ticks: a loop that returned after the first failed sweep is
// observable via the counter (the dead-pool shape alone cannot see liveness).
func janitorTick(ctx context.Context, sweep func(context.Context) (int, int, error), interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			codes, sessions, err := sweep(ctx)
			if err != nil {
				slog.Error("janitor: sweep failed", "err", err)
				continue
			}
			slog.Debug("janitor: sweep done", "codes_swept", codes, "sessions_swept", sessions)
		}
	}
}
