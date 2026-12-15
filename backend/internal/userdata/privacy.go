package userdata

// Task 4.4: privacy wipe (DELETE /v1/userdata) and the durable deletion
// audit sink. A wipe removes every account-scoped row of the userdata
// schema in ONE transaction and records the wipe in deletion_audit inside
// that same transaction: either the wipe and its audit row commit together
// or neither does. Owner decisions (plan 4.4 open-decisions register):
// sync_seq resets to (0,0) and the response carries cursorReset so clients
// re-bootstrap; device entities are NOT wiped (data wipe != device
// revocation); deletion_audit is append-only and survives the wipe.
// Personal data never enters the audit (account/entity/seq/timestamp only).
// Follow-up (ADR-029): a real wipe also raises the per-account
// wipe_generation counter; sync requests carrying a stale generation get
// FULL_RESYNC_REQUIRED (closes the PR #46 residual window).

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// wipeTables lists every table the wipe clears: the 11 account-scoped data
// tables of migrations/0002 plus the opId idempotence log. Deliberately
// excluded: devices/device_tokens/device_pairings (owner decision: device
// revocation is a separate flow), sync_seq (reset to zero, not removed)
// and deletion_audit (append-only audit survives). Future tables outside
// the userdata schema (e.g. billing) are NOT wiped by default - extending
// the list requires a spec decision.
var wipeTables = []string{
	"profiles",
	"user_progress",
	"user_history",
	"user_watchlist",
	"user_favorites",
	"user_ratings",
	"user_lists",
	"user_list_items",
	"user_prefs",
	// torrent_media_links carries an FK on torrents (account_id, infohash):
	// children must be removed BEFORE their parent table.
	"torrent_media_links",
	"torrents",
	"sync_ops",
}

// AuditEntityUserData marks whole-account wipe rows in deletion_audit.
// Push tombstone rows carry the wire entity name instead.
const AuditEntityUserData = "userdata"

// execer is the Exec surface shared by pgx.Tx and *pgxpool.Pool.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// insertDeletionAudit writes one audit row through any Exec-capable handle
// (in-transaction or standalone). Rows carry account/entity/seq/timestamp
// ONLY - never personal data (privacy rule).
func insertDeletionAudit(ctx context.Context, exec execer, e DeletionAuditEntry) error {
	_, err := exec.Exec(ctx,
		`INSERT INTO deletion_audit (account_id, entity, seq, at) VALUES ($1, $2, $3, $4)`,
		e.AccountID, e.Entity, e.Seq, e.At)
	return err
}

// WipeResult is the DELETE /v1/userdata response. CursorReset reports that
// the account sits at the zero horizon (sync_seq was reset to (0,0)):
// clients MUST drop their cursor and run a full bootstrap after a 200.
// Generation is the account's wipe_generation AFTER this call (ADR-029):
// raised by this wipe when it changed state, unchanged on an idempotent
// repeat. Clients store it next to their cursor and send it with every
// sync request; a mismatch triggers FULL_RESYNC_REQUIRED.
type WipeResult struct {
	Deleted     bool  `json:"deleted"`
	CursorReset bool  `json:"cursorReset"`
	Generation  int64 `json:"generation"`
}

// WipeUserData deletes every account-scoped row of the userdata schema
// (wipeTables) in ONE transaction, resets sync_seq to (0,0) and raises
// wipe_generation (ADR-029), and records one deletion_audit row (entity
// AuditEntityUserData, seq = the last_seq horizon at wipe time) in the SAME
// transaction - the audit insert lands last, so its failure rolls the whole
// wipe back. Idempotent: a repeat call changes nothing (no state change, no
// audit row, no generation bump) and still reports success, returning the
// account's current generation. Device entities are not touched (owner
// decision). Personal data never enters the audit row.
func (s *Service) WipeUserData(ctx context.Context, accountID uuid.UUID) (WipeResult, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return WipeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Serialize against concurrent pushes for this account (the same
	// advisory lock Push and EnsureFirstProfile take): the wipe must not
	// interleave with an in-flight push committing new rows.
	if err := lockAccount(ctx, tx, accountID); err != nil {
		return WipeResult{}, err
	}

	// Seq horizon BEFORE the reset: recorded in the audit row as the scope
	// of the wipe. A missing sync_seq row is equivalent to (0,0).
	var lastSeq, retainedSeq int64
	var hasSeqRow bool
	err = tx.QueryRow(ctx,
		`SELECT last_seq, retained_seq FROM sync_seq WHERE account_id = $1`, accountID).
		Scan(&lastSeq, &retainedSeq)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		hasSeqRow = false
	case err != nil:
		return WipeResult{}, err
	default:
		hasSeqRow = true
	}

	deletedRows := int64(0)
	for _, table := range wipeTables {
		// Table names come from the hardcoded wipeTables list - no injection.
		tag, err := tx.Exec(ctx, fmt.Sprintf(`DELETE FROM %s WHERE account_id = $1`, table), accountID)
		if err != nil {
			return WipeResult{}, fmt.Errorf("userdata: wipe %s: %w", table, err)
		}
		n := tag.RowsAffected()
		deletedRows += n
	}

	// "Changed" = the call actually altered state: some row was removed, or
	// the seq horizon was non-zero. A repeat wipe of an already-wiped
	// account changes nothing and records no audit row.
	changed := deletedRows > 0 || (hasSeqRow && (lastSeq > 0 || retainedSeq > 0))

	// Generation counter (ADR-029): the upsert resets the seq horizon AND
	// raises wipe_generation - but ONLY on a real wipe, which keeps the 4.4
	// invariants: an idempotent repeat bumps nothing, and an empty account
	// gets no sync_seq row at all. On a repeat the current generation is
	// reported back unchanged (wipeGenerationFor: 0 when no row exists).
	generation := int64(0)
	if changed {
		var gen int64
		err = tx.QueryRow(ctx,
			`INSERT INTO sync_seq (account_id, last_seq, retained_seq, wipe_generation)
			 VALUES ($1, 0, 0, 1)
			 ON CONFLICT (account_id)
			 DO UPDATE SET last_seq = 0, retained_seq = 0,
			               wipe_generation = sync_seq.wipe_generation + 1
			 RETURNING wipe_generation`, accountID).Scan(&gen)
		if err != nil {
			return WipeResult{}, err
		}
		generation = gen
	} else if generation, err = wipeGenerationFor(ctx, tx, accountID); err != nil {
		return WipeResult{}, err
	}

	// The audit row lands LAST, inside the same transaction: a failure here
	// rolls the whole wipe back (tested), so deletion_audit can never
	// describe a wipe that did not happen.
	if changed {
		entry := DeletionAuditEntry{
			AccountID: accountID,
			Entity:    AuditEntityUserData,
			Seq:       lastSeq,
			At:        time.Now().UTC(),
		}
		if err := insertDeletionAudit(ctx, tx, entry); err != nil {
			return WipeResult{}, fmt.Errorf("userdata: wipe audit: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return WipeResult{}, err
	}
	return WipeResult{Deleted: true, CursorReset: true, Generation: generation}, nil
}

// TxDeletionAuditor is the optional in-transaction capability of a
// DeletionAuditor (task 4.4). Push prefers it over the post-commit flush:
// audit rows commit atomically with the deletions they describe, which
// closes the "sink fails after commit" gap (PostCommitAuditError) for
// in-transaction sinks - a sink failure now rolls the push back instead of
// leaving an incomplete audit.
type TxDeletionAuditor interface {
	DeletionAuditor
	RecordInTx(ctx context.Context, tx pgx.Tx, entry DeletionAuditEntry) error
}

// PGDeletionAuditor is the durable deletion audit sink (task 4.4): rows
// land in deletion_audit (migrations/0003). Push installs it and records
// through RecordInTx (atomic with the push); Record is the standalone
// fallback for callers outside a transaction and opens its own pool
// connection.
type PGDeletionAuditor struct {
	pool *pgxpool.Pool
}

// NewPGDeletionAuditor builds the durable sink over a pgx pool.
func NewPGDeletionAuditor(pool *pgxpool.Pool) *PGDeletionAuditor {
	return &PGDeletionAuditor{pool: pool}
}

// Record inserts the audit row on a standalone pool connection. Push never
// calls it for this sink (PGDeletionAuditor implements TxDeletionAuditor);
// it exists for callers outside a transaction.
func (a *PGDeletionAuditor) Record(entry DeletionAuditEntry) error {
	return insertDeletionAudit(context.Background(), a.pool, entry)
}

// RecordInTx inserts the audit row inside the caller's transaction.
func (a *PGDeletionAuditor) RecordInTx(ctx context.Context, tx pgx.Tx, entry DeletionAuditEntry) error {
	return insertDeletionAudit(ctx, tx, entry)
}
