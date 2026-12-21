// codes.go — passwordless email login codes (ADR-005 MVP).
//
// A code request mints a 6-digit plaintext (crypto/rand, rejection sampling,
// NO modulo bias), stores ONLY its SHA-256 hex digest (device_tokens pattern,
// userdata/devices.go tokenHashHex) with a CodeTTL expiry, and deactivates
// any previous active code for the email (one active code per email,
// 0010_auth.sql comment). The PLAINTEXT is returned for delivery by the
// provider layer (a later task) and is never stored or logged here.
//
// Verify follows controller ruling R3 (overrides the brief's ambiguous
// wording): the row is identified by (email, code_hash), never by "latest
// row", so (a) a superseded/stale plaintext reports its OWN row's state and
// (b) wrong guesses never consume the current code's budget by accident.
// A hash MISS therefore falls back to a second step: charge the guess
// against the email's latest ACTIVE row (see verifyCode).

package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Pinned service constants (plan): 6-digit codes, 10-minute lifetime, 5
// wrong guesses per code before the row is deactivated as exhausted.
const (
	CodeLength      = 6
	CodeTTL         = 10 * time.Minute
	CodeMaxAttempts = 5
)

// codeSpace is 10^CodeLength: the number of distinct 6-digit codes
// ("000000".."999999", leading zeros allowed).
const codeSpace = 1000000

// rejectionLimit is the largest multiple of codeSpace that fits in the
// 2^24 draw space (16 * 10^6). Draws at or above it are rejected so every
// residue class in [0, codeSpace) has exactly 16 preimages: the mapping
// x -> x % codeSpace stays uniform (no modulo bias).
const rejectionLimit = 16000000

// CodeResult is the outcome of verifyCode. The zero value is CodeOK; on a
// non-nil error the returned CodeResult is UNDEFINED - always check err
// before interpreting the result.
type CodeResult int

const (
	CodeOK CodeResult = iota
	CodeInvalid
	CodeExpired
	CodeExhausted
)

// generateCode returns a CodeLength-digit plaintext, uniformly distributed
// over [0, 10^CodeLength) via rejection sampling (see rejectionLimit).
func generateCode() (string, error) {
	buf := make([]byte, 3) // 3 bytes big-endian -> x in [0, 2^24)
	for {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		x := uint32(buf[0])<<16 | uint32(buf[1])<<8 | uint32(buf[2])
		if x >= rejectionLimit {
			continue // rejection sampling: keep the modulo uniform
		}
		return fmt.Sprintf("%0*d", CodeLength, x%codeSpace), nil
	}
}

// hashLoginCode is the storage convention for codes: SHA-256 over the
// plaintext STRING as 64 lowercase hex chars (userdata/devices.go:91
// precedent). The plaintext itself is never persisted.
func hashLoginCode(code string) string {
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:])
}

// requestCode mints a fresh code for an email and returns the PLAINTEXT
// (delivery to the email provider is a later task). It enforces the
// one-active-code invariant: every previously active row for the email is
// deactivated (consumed_at = now()) before the new row is inserted.
func requestCode(ctx context.Context, pool *pgxpool.Pool, email string) (string, error) {
	plain, err := generateCode()
	if err != nil {
		return "", err
	}

	// Deactivate previous active codes (migration 0010 invariant).
	if _, err := pool.Exec(ctx,
		`UPDATE email_login_codes
		 SET consumed_at = now()
		 WHERE email = $1 AND consumed_at IS NULL`,
		email); err != nil {
		return "", err
	}

	if _, err := pool.Exec(ctx,
		`INSERT INTO email_login_codes (id, email, code_hash, expires_at)
		 VALUES ($1, $2, $3, now() + ($4 * interval '1 second'))`,
		uuid.New(), email, hashLoginCode(plain), CodeTTL.Seconds()); err != nil {
		return "", err
	}
	return plain, nil
}

// verifyCode checks a plaintext code for an email and returns the R3 ruling:
//
//  1. Lookup by (email, code_hash). A hit reports the ROW'S OWN state:
//     consumed -> CodeExhausted when the attempt budget was spent on it,
//     else CodeExpired (single use or superseded by a newer request);
//     unconsumed but past expires_at -> CodeExpired; valid -> consume
//     (consumed_at = now(), single use) and CodeOK.
//  2. A hash MISS is a wrong guess, NOT necessarily "invalid": charge it
//     against the email's latest ACTIVE row (consumed_at IS NULL, not
//     expired) by incrementing ITS attempts; hitting CodeMaxAttempts
//     deactivates that row atomically and reports CodeExhausted, otherwise
//     CodeInvalid. With no active row there is nothing to charge: plain
//     CodeInvalid, no counter is created or touched.
//
// The hash equality itself happens inside the database index, so the
// plaintext is never compared in application code (no timing side channel).
func verifyCode(ctx context.Context, pool *pgxpool.Pool, email, code string) (CodeResult, error) {
	var id uuid.UUID
	var consumedAt *time.Time
	var expiresAt time.Time
	var attempts int
	err := pool.QueryRow(ctx,
		`SELECT id, consumed_at, expires_at, attempts
		 FROM email_login_codes
		 WHERE email = $1 AND code_hash = $2`,
		email, hashLoginCode(code)).Scan(&id, &consumedAt, &expiresAt, &attempts)
	if err == nil {
		// Consumed rows first: they report how they died.
		if consumedAt != nil {
			if attempts >= CodeMaxAttempts {
				return CodeExhausted, nil
			}
			return CodeExpired, nil
		}
		if expiresAt.Before(time.Now()) {
			return CodeExpired, nil
		}
		// Valid: single use. The conditional UPDATE makes a concurrent
		// verify lose the race instead of double-consuming.
		tag, err := pool.Exec(ctx,
			`UPDATE email_login_codes
			 SET consumed_at = now()
			 WHERE id = $1 AND consumed_at IS NULL`,
			id)
		if err != nil {
			return 0, err
		}
		if tag.RowsAffected() == 0 {
			return CodeExpired, nil // consumed concurrently between SELECT and UPDATE
		}
		return CodeOK, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}

	// Two-step lookup, step 2: wrong guess for THIS code. Charge the guess
	// against the email's latest active row. One atomic UPDATE keeps the
	// increment and the exhaustion-deactivation race-free; the subquery
	// matching no row yields ErrNoRows -> nothing to charge.
	var newAttempts int
	err = pool.QueryRow(ctx,
		`UPDATE email_login_codes
		 SET attempts    = attempts + 1,
		     consumed_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE consumed_at END
		 WHERE id = (
		     SELECT id
		     FROM email_login_codes
		     WHERE email = $1
		       AND consumed_at IS NULL
		       AND expires_at > now()
		     ORDER BY created_at DESC
		     LIMIT 1
		 )
		 RETURNING attempts`,
		email, CodeMaxAttempts).Scan(&newAttempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return CodeInvalid, nil // no active code for the email: plain invalid, no counter
	}
	if err != nil {
		return 0, err
	}
	if newAttempts >= CodeMaxAttempts {
		return CodeExhausted, nil // the increment spent the budget (row now deactivated)
	}
	return CodeInvalid, nil
}
