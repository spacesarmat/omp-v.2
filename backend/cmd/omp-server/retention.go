package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/spacesarmat/omp-v.2/backend/internal/userdata"
)

// retentionLoop runs the ADR-039 retention purge every interval. Failed runs
// are logged and the loop continues; the next tick retries. The loop returns
// when ctx is cancelled.
func retentionLoop(ctx context.Context, svc *userdata.Service, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			res, err := svc.PurgeRetention(ctx, now.UTC())
			if err != nil {
				slog.Error("retention: purge failed", "err", err)
				continue
			}
			slog.Debug("retention: purge done",
				"accounts", res.Accounts,
				"history", res.History,
				"progress", res.Progress,
				"watchlist", res.Watchlist)
		}
	}
}
