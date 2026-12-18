package userdata

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// nextSeqInTx allocates a seq inside an open transaction (same statement as
// NextSeq; the sync_seq row lock serializes concurrent allocators).
func nextSeqInTx(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error) {
	var seq int64
	err := tx.QueryRow(ctx,
		`INSERT INTO sync_seq (account_id, last_seq)
		 VALUES ($1, 1)
		 ON CONFLICT (account_id)
		 DO UPDATE SET last_seq = sync_seq.last_seq + 1
		 RETURNING last_seq`,
		accountID).Scan(&seq)
	return seq, err
}
