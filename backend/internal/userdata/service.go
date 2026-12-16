package userdata

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ProfileCreation reports whether a call CREATED the account's first personal
// profile and which sync_seq that creation committed (CodeRabbit PR #51,
// round-2 findings B+D). bootstrapOnce carries it through EVERY return path -
// including snapshot failures and the tombstone-only exhaustion - so
// handleBootstrap can still publish a userdata.changed notice for a committed
// creation when the bootstrap itself answers an error. Seq is 0 when Created
// is false.
type ProfileCreation struct {
	Created bool
	Seq     int64
}

// EnsureFirstProfile creates the account's first personal profile
// («Мой профиль», adult, familyVisible) when the account has none - the
// server-side counterpart of the client's ensureFirstProfile and the target
// for legacy data migration (spec rule 11 / plan task 4.7). Idempotent: an
// account that already has any non-deleted profile keeps it untouched. The
// virtual FAMILY_PROFILE_ID is never created as a row here.
//
// The first return value reports whether THIS call created the profile and
// with which seq (CodeRabbit PR #51): handleBootstrap turns a creation into a
// userdata.changed notice, so an unchanged account must never publish one.
func EnsureFirstProfile(ctx context.Context, pool *pgxpool.Pool, accountID uuid.UUID) (ProfileCreation, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return ProfileCreation{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Greptile P1: the check-then-insert below must be atomic per account.
	// Two concurrent first-profile calls for the same new account could both
	// see zero profiles and insert different UUIDs under the same name; the
	// loser then fails on profiles_name_unique (its ON CONFLICT only covers
	// the primary key). Take the same per-account advisory lock Push holds.
	if err := lockAccount(ctx, tx, accountID); err != nil {
		return ProfileCreation{}, err
	}

	var existing int
	if err := tx.QueryRow(ctx,
		`SELECT count(*) FROM profiles
		 WHERE account_id = $1 AND deleted = false`, accountID).Scan(&existing); err != nil {
		return ProfileCreation{}, err
	}
	if existing > 0 {
		if err := tx.Commit(ctx); err != nil {
			return ProfileCreation{}, err
		}
		return ProfileCreation{}, nil
	}

	seq, err := nextSeqInTx(ctx, tx, accountID)
	if err != nil {
		return ProfileCreation{}, err
	}
	_, err = tx.Exec(ctx,
		`INSERT INTO profiles
		   (account_id, profile_id, name, kind, family_visible, created_at, deleted, seq)
		 VALUES ($1, $2, $3, 'adult', true, $4, false, $5)
		 ON CONFLICT (account_id, profile_id) DO NOTHING`,
		accountID, uuid.New(), FirstProfileName, nowFn(), seq)
	if err != nil {
		return ProfileCreation{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ProfileCreation{}, err
	}
	return ProfileCreation{Created: true, Seq: seq}, nil
}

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
