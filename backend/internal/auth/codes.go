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
//
// Deactivate + insert run in ONE transaction under a per-email advisory xact
// lock (PR #65 review): as two separate statements, concurrent requests for
// the same email could interleave UPDATE/UPDATE/INSERT/INSERT and leave TWO
// active codes - both delivered plaintexts would then verify. The advisory
// lock also covers the no-rows-yet case, which a plain transaction does not
// (both transactions would observe an empty set). The partial unique index
// email_login_codes_one_active (0010_auth.sql) is the database backstop.
//
// The INSERT's expires_at is computed from statement_timestamp(), NOT
// now(): inside a transaction now() is frozen at transaction START, so a
// long advisory-lock wait would eat into the new code's lifetime and a wait
// over CodeTTL could deliver an already-expired code with a 202 (PR #65
// review, CodeRabbit codes.go:105). statement_timestamp() refreshes per
// statement, so the expiry starts when the row is actually inserted.
// Caveat (PR #65 review, CodeRabbit follow-up): it is wall-clock based -
// a system clock adjustment CAN move it backwards - but that is still
// strictly better than now() here, whose freeze-at-start is deterministic
// and unbounded by the lock wait.
func requestCode(ctx context.Context, pool *pgxpool.Pool, email string) (string, error) {
	plain, err := generateCode()
	if err != nil {
		return "", err
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after Commit

	// Serialize code replacement per email (hashtext is stable across the
	// cluster; the lock is transaction-scoped, so it releases on Commit).
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, email); err != nil {
		return "", err
	}

	// Deactivate previous active codes (migration 0010 invariant).
	if _, err := tx.Exec(ctx,
		`UPDATE email_login_codes
		 SET consumed_at = now()
		 WHERE email = $1 AND consumed_at IS NULL`,
		email); err != nil {
		return "", err
	}

	// statement_timestamp() (NOT now()): the expiry must start when the row
	// is actually inserted, not at transaction start - the advisory-lock
	// wait above must not eat into the code's lifetime (PR #65 review,
	// CodeRabbit codes.go:105).
	if _, err := tx.Exec(ctx,
		`INSERT INTO email_login_codes (id, email, code_hash, expires_at)
		 VALUES ($1, $2, $3, statement_timestamp() + ($4 * interval '1 second'))`,
		uuid.New(), email, hashLoginCode(plain), CodeTTL.Seconds()); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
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
	// ORDER BY consumed_at NULLS FIRST, created_at DESC (PR #65 review): a
	// re-request can re-issue the SAME plaintext (the 6-digit space is
	// small), so several rows may share (email, code_hash). The ACTIVE row
	// must win - otherwise the planner could pick the consumed historical
	// row and reject the freshly delivered code as CodeExpired/CodeExhausted.
	err := pool.QueryRow(ctx,
		`SELECT id, consumed_at, expires_at, attempts
		 FROM email_login_codes
		 WHERE email = $1 AND code_hash = $2
		 ORDER BY consumed_at NULLS FIRST, created_at DESC`,
		email, hashLoginCode(code)).Scan(&id, &consumedAt, &expiresAt, &attempts)
	if err == nil {
		// Consumed rows first: they report how they died.
		if consumedAt != nil {
			if attempts >= CodeMaxAttempts {
				return CodeExhausted, nil
			}
			return CodeExpired, nil
		}
		// Application-level expiry check (fast uniform CodeExpired). The
		// DB-clock guard in the UPDATE below is the authoritative one: a
		// code that expires between the SELECT and the UPDATE (or an app
		// clock behind the DB clock) can never be consumed (PR #65 review,
		// CWE-367 TOCTOU).
		if expiresAt.Before(time.Now().UTC()) {
			return CodeExpired, nil
		}
		// Valid: single use. The conditional UPDATE makes a concurrent
		// verify lose the race instead of double-consuming; the
		// expires_at > now() guard makes the DB clock authoritative for
		// expiry - a row that expired in between matches zero rows and
		// reports CodeExpired instead of CodeOK.
		tag, err := pool.Exec(ctx,
			`UPDATE email_login_codes
			 SET consumed_at = now()
			 WHERE id = $1 AND consumed_at IS NULL AND expires_at > now()`,
			id)
		if err != nil {
			return 0, err
		}
		if tag.RowsAffected() == 0 {
			return CodeExpired, nil // consumed or expired between SELECT and UPDATE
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

// codeSweepRetention is how long a SPENT code row (consumed, or expired
// without being consumed) stays queryable after it died. Replays within the
// window still report the pinned R3 states (consumed/expired -> CodeExpired,
// exhausted -> CodeExhausted); after the window every wire answer for the
// row is the same uniform 401, so deleting it changes nothing observable.
// CodeTTL (10 min) is the natural bound: a code is spent at the latest
// CodeTTL after it was issued, and no legitimate replay arrives later.
const codeSweepRetention = CodeTTL

// SweepExpiredCodes deletes spent code rows - consumed at least
// codeSweepRetention ago, or expired-and-never-consumed at least that long
// ago (DB clock) - and returns the deleted count. It bounds
// email_login_codes growth: without it the table keeps every historical code
// row forever, and an unauthenticated caller can grow it without bound (PR
// #65 review: the per-email rate limit budgets per DISTINCT email, so
// rotating emails has no ceiling). Wiring: the same janitor that calls
// Store.SweepExpired; the MVP has no janitor process yet, so this is the
// mechanism that janitor task will call.
func SweepExpiredCodes(ctx context.Context, pool *pgxpool.Pool) (int, error) {
	tag, err := pool.Exec(ctx,
		`DELETE FROM email_login_codes
		 WHERE (consumed_at IS NOT NULL AND consumed_at < now() - ($1 * interval '1 second'))
		    OR (consumed_at IS NULL AND expires_at < now() - ($1 * interval '1 second'))`,
		codeSweepRetention.Seconds())
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}
