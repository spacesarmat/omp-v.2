package userdata

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// NextSeq allocates the next per-account sync seq (spec rule 1: seq is the
// ONLY ordering source). One statement: INSERT .. ON CONFLICT DO UPDATE
// increments under the row lock, so concurrent allocations serialize and are
// unique; a fresh account starts at 1. Gaps only occur on aborted
// transactions (a consumed counter value is never reused - acceptable: pull
// delivers by seq > cursor, gaps skip nothing that exists).
func NextSeq(ctx context.Context, pool *pgxpool.Pool, accountID uuid.UUID) (int64, error) {
	var seq int64
	err := pool.QueryRow(ctx,
		`INSERT INTO sync_seq (account_id, last_seq)
		 VALUES ($1, 1)
		 ON CONFLICT (account_id)
		 DO UPDATE SET last_seq = sync_seq.last_seq + 1
		 RETURNING last_seq`,
		accountID).Scan(&seq)
	if err != nil {
		return 0, err
	}
	return seq, nil
}
