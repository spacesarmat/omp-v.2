// accounts.go — accounts repository (ADR-005 MVP).
//
// Email normalization (trim + lowercase) is the caller's job (handler
// layer): this repository takes the email as-is, keeping single
// responsibility. Race safety comes from the UNIQUE index on accounts.email
// plus INSERT ... ON CONFLICT DO NOTHING: concurrent upserts of the same
// email converge on a single row without locks or retries.

package auth

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// getOrCreateAccountByEmail returns the account for an already-normalized
// email, creating it on first use. created reports whether THIS call
// inserted the row. INSERT ... RETURNING yields a row only when it
// inserted; no rows means the email already existed (or another concurrent
// upsert won), so the id is read back by email. uuid.New() (v4) follows
// the server-wide id precedent (userdata/model.go).
func getOrCreateAccountByEmail(ctx context.Context, pool *pgxpool.Pool, email string) (uuid.UUID, bool, error) {
	var id uuid.UUID
	err := pool.QueryRow(ctx,
		`INSERT INTO accounts (id, email) VALUES ($1, $2)
		 ON CONFLICT (email) DO NOTHING
		 RETURNING id`,
		uuid.New(), email).Scan(&id)
	if err == nil {
		return id, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, false, err
	}
	// The email already existed (or a concurrent upsert won the race):
	// read back the winning id.
	err = pool.QueryRow(ctx,
		`SELECT id FROM accounts WHERE email = $1`, email).Scan(&id)
	if err != nil {
		return uuid.Nil, false, err
	}
	return id, false, nil
}

// getAccountByEmail looks an account up by an already-normalized email.
// A missing email is not an error: found = false with a nil UUID.
func getAccountByEmail(ctx context.Context, pool *pgxpool.Pool, email string) (uuid.UUID, bool, error) {
	var id uuid.UUID
	err := pool.QueryRow(ctx,
		`SELECT id FROM accounts WHERE email = $1`, email).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, false, nil
	}
	if err != nil {
		return uuid.Nil, false, err
	}
	return id, true, nil
}

// hashEmail returns the SHA-256 digest of the email as 64 lowercase hex
// chars — the audit/log locator form (privacy rule: never store or log the
// plaintext email; 0003 deletion_audit / 0010 auth_audit precedent). Used
// by the code/audit tasks (Task 7).
func hashEmail(email string) string {
	sum := sha256.Sum256([]byte(email))
	return hex.EncodeToString(sum[:])
}
