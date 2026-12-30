package userdata

// ADR-039 retention purge job. deletion_audit is the source of tombstone age:
// a row is purged only when it is still deleted, its current seq matches the
// audit row for (account_id, entity), and the audit age passed the retention
// window (90 days for history/progress and ordinary watchlist, 30 days for
// cascade watchlist tombstones). Physical row removal and the retained_seq
// raise happen in ONE transaction per account under lockAccount.

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// RetentionHistoryProgress is the 90-day tombstone lifetime for history,
	// progress and ordinary watchlist deletions (ADR-039 6.2).
	RetentionHistoryProgress = 90 * 24 * time.Hour
	// RetentionWatchlistCascade is the tombstone lifetime for watchlist rows
	// tombstoned by a profile deletion cascade (ADR-039 6.2).
	RetentionWatchlistCascade = 30 * 24 * time.Hour
)

// RetentionPurgeResult reports what one purge run removed. Accounts counts
// accounts that had at least one row physically deleted.
type RetentionPurgeResult struct {
	Accounts  int
	History   int64
	Progress  int64
	Watchlist int64
}

// PurgeRetention physically removes expired tombstones through deletion_audit
// and raises retained_seq to the highest deleted seq in the same transaction.
// Accounts are processed one transaction at a time under lockAccount; a
// failure rolls that account back without changing retained_seq. deletion_audit
// is append-only and is never cleaned by this job.
func (s *Service) PurgeRetention(ctx context.Context, now time.Time) (RetentionPurgeResult, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	now = now.UTC()
	cutoff90 := now.Add(-RetentionHistoryProgress)
	cutoff30 := now.Add(-RetentionWatchlistCascade)

	accounts, err := s.retentionAccounts(ctx, cutoff90, cutoff30)
	if err != nil {
		return RetentionPurgeResult{}, fmt.Errorf("userdata: retention accounts: %w", err)
	}

	var total RetentionPurgeResult
	for _, accountID := range accounts {
		history, progress, watchlist, err := s.purgeAccountRetention(ctx, accountID, cutoff90, cutoff30)
		if err != nil {
			return total, fmt.Errorf("userdata: retention account %s: %w", accountID, err)
		}
		if history+progress+watchlist > 0 {
			total.Accounts++
			total.History += history
			total.Progress += progress
			total.Watchlist += watchlist
		}
	}
	return total, nil
}

// retentionAccounts selects accounts with at least one current tombstone
// matching an expired audit row. Joining by the current seq keeps accounts
// with only historical audit entries out of every hourly run.
func (s *Service) retentionAccounts(ctx context.Context, cutoff90, cutoff30 time.Time) ([]uuid.UUID, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT a.account_id FROM deletion_audit a
		 WHERE (a.entity = 'history' AND a.at <= $1
		        AND EXISTS (SELECT 1 FROM user_history h
		                    WHERE h.account_id = a.account_id AND h.seq = a.seq AND h.deleted))
		    OR (a.entity = 'progress' AND a.at <= $1
		        AND EXISTS (SELECT 1 FROM user_progress p
		                    WHERE p.account_id = a.account_id AND p.seq = a.seq AND p.deleted))
		    OR (a.entity = 'watchlist'
		        AND EXISTS (SELECT 1 FROM user_watchlist w
		                    WHERE w.account_id = a.account_id AND w.seq = a.seq AND w.deleted
		                      AND ((w.cascade_deleted_by IS NOT NULL AND a.at <= $2)
		                           OR (w.cascade_deleted_by IS NULL AND a.at <= $1))))
		 ORDER BY a.account_id`,
		cutoff90, cutoff30)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var accounts []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		accounts = append(accounts, id)
	}
	return accounts, rows.Err()
}

// purgeAccountRetention deletes expired tombstones for one account in a single
// transaction. Each DELETE joins deletion_audit on the current row seq and
// re-checks deleted = true, so an old audit row can never remove a revived or
// overwritten row. retained_seq rises only when at least one row was deleted.
func (s *Service) purgeAccountRetention(ctx context.Context, accountID uuid.UUID, cutoff90, cutoff30 time.Time) (int64, int64, int64, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, 0, 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := lockAccount(ctx, tx, accountID); err != nil {
		return 0, 0, 0, err
	}

	var maxSeq int64
	history, historyMax, err := deleteRetentionRows(ctx, tx,
		`DELETE FROM user_history h
		 USING deletion_audit a
		 WHERE h.account_id = $1
		   AND a.account_id = h.account_id
		   AND a.entity = 'history'
		   AND a.seq = h.seq
		   AND h.deleted = true
		   AND a.at <= $2
		 RETURNING h.seq`,
		accountID, cutoff90)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("purge history: %w", err)
	}
	maxSeq = max(maxSeq, historyMax)

	progress, progressMax, err := deleteRetentionRows(ctx, tx,
		`DELETE FROM user_progress p
		 USING deletion_audit a
		 WHERE p.account_id = $1
		   AND a.account_id = p.account_id
		   AND a.entity = 'progress'
		   AND a.seq = p.seq
		   AND p.deleted = true
		   AND a.at <= $2
		 RETURNING p.seq`,
		accountID, cutoff90)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("purge progress: %w", err)
	}
	maxSeq = max(maxSeq, progressMax)

	watchlist, watchlistMax, err := deleteRetentionRows(ctx, tx,
		`DELETE FROM user_watchlist w
		 USING deletion_audit a
		 WHERE w.account_id = $1
		   AND a.account_id = w.account_id
		   AND a.entity = 'watchlist'
		   AND a.seq = w.seq
		   AND w.deleted = true
		   AND ((w.cascade_deleted_by IS NOT NULL AND a.at <= $2)
		        OR (w.cascade_deleted_by IS NULL AND a.at <= $3))
		 RETURNING w.seq`,
		accountID, cutoff30, cutoff90)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("purge watchlist: %w", err)
	}
	maxSeq = max(maxSeq, watchlistMax)

	if maxSeq > 0 {
		if _, err := tx.Exec(ctx,
			`INSERT INTO sync_seq (account_id, last_seq, retained_seq)
			 VALUES ($1, $2, $2)
			 ON CONFLICT (account_id)
			 DO UPDATE SET retained_seq = GREATEST(sync_seq.retained_seq, EXCLUDED.retained_seq)`,
			accountID, maxSeq); err != nil {
			return 0, 0, 0, fmt.Errorf("raise retained_seq: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, 0, 0, err
	}
	return history, progress, watchlist, nil
}

// deleteRetentionRows executes one DELETE ... RETURNING seq and returns the
// removed row count and highest removed seq.
func deleteRetentionRows(ctx context.Context, tx pgx.Tx, query string, args ...any) (int64, int64, error) {
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return 0, 0, err
	}
	defer rows.Close()

	var count, maxSeq int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			return 0, 0, err
		}
		count++
		maxSeq = max(maxSeq, seq)
	}
	return count, maxSeq, rows.Err()
}
