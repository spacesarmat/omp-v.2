// codes_test.go — behavior tests for the email-code service (ADR-005 MVP).
//
// Every test owns a unique email bucket and deletes its rows via t.Cleanup,
// so tests are independent and re-runnable. No test sleeps: expiry is seeded
// directly through the database clock (now() - interval), keeping the suite
// deterministic and fast.
package auth

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"testing"

	"github.com/jackc/pgx/v5"
)

// cleanupCodes removes every email_login_codes row of one email bucket.
func cleanupCodes(t *testing.T, email string) {
	t.Helper()
	t.Cleanup(func() {
		if _, err := testPool.Exec(context.Background(),
			`DELETE FROM email_login_codes WHERE email = $1`, email); err != nil {
			t.Errorf("cleanup codes for %s: %v", email, err)
		}
	})
}

// mustRequestCode requests a code and fails the test on error.
func mustRequestCode(t *testing.T, email string) string {
	t.Helper()
	plain, err := requestCode(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("requestCode(%s): %v", email, err)
	}
	return plain
}

// mustVerifyCode verifies a code and fails the test on error.
func mustVerifyCode(t *testing.T, email, code string) CodeResult {
	t.Helper()
	res, err := verifyCode(context.Background(), testPool, email, code)
	if err != nil {
		t.Fatalf("verifyCode(%s): %v", email, err)
	}
	return res
}

// TestRequestCodeGeneratesSixDigits: the plaintext is exactly 6 digits
// (leading zeros allowed, so the check is a plain regex, not strconv).
func TestRequestCodeGeneratesSixDigits(t *testing.T) {
	email := "codes-sixdigits@example.com"
	cleanupCodes(t, email)

	plain := mustRequestCode(t, email)
	if !regexp.MustCompile(`^[0-9]{6}$`).MatchString(plain) {
		t.Fatalf("code = %q, want 6 digits", plain)
	}
}

// TestRequestCodeDeactivatesPrevious: requesting a new code deactivates the
// previous active one (consumed_at = now()): the FIRST plaintext verifies as
// CodeExpired, the SECOND as CodeOK.
func TestRequestCodeDeactivatesPrevious(t *testing.T) {
	email := "codes-deactivate@example.com"
	cleanupCodes(t, email)

	first := mustRequestCode(t, email)
	second := mustRequestCode(t, email)

	if res := mustVerifyCode(t, email, first); res != CodeExpired {
		t.Fatalf("first code: result = %v, want CodeExpired (deactivated by the second request)", res)
	}
	if res := mustVerifyCode(t, email, second); res != CodeOK {
		t.Fatalf("second code: result = %v, want CodeOK", res)
	}
}

// wrongCodeCandidates returns n six-digit plaintexts different from real
// (deterministic even when real happens to collide with a candidate).
func wrongCodeCandidates(t *testing.T, real string, n int) []string {
	candidates := []string{"000000", "111111", "222222", "333333", "444444",
		"555555", "666666", "777777", "888888", "999999"}
	out := make([]string, 0, n)
	for _, c := range candidates {
		if c != real {
			out = append(out, c)
			if len(out) == n {
				break
			}
		}
	}
	if len(out) != n {
		t.Fatalf("internal: only %d wrong candidates available", len(out))
	}
	return out
}

// TestVerifyCodeWrongAttempts: wrong guesses are charged against the ACTIVE
// code's attempt budget: 4 wrong -> CodeInvalid each, 5th wrong ->
// CodeExhausted (budget spent, row deactivated), and the CORRECT plaintext
// afterwards -> CodeExhausted (row consumed by exhaustion, not CodeOK).
func TestVerifyCodeWrongAttempts(t *testing.T) {
	email := "codes-attempts@example.com"
	cleanupCodes(t, email)

	real := mustRequestCode(t, email)
	wrong := wrongCodeCandidates(t, real, 5)

	for i := 0; i < 4; i++ {
		if res := mustVerifyCode(t, email, wrong[i]); res != CodeInvalid {
			t.Fatalf("wrong attempt %d: result = %v, want CodeInvalid", i+1, res)
		}
	}
	if res := mustVerifyCode(t, email, wrong[4]); res != CodeExhausted {
		t.Fatalf("5th wrong attempt: result = %v, want CodeExhausted", res)
	}
	if res := mustVerifyCode(t, email, real); res != CodeExhausted {
		t.Fatalf("correct code after exhaustion: result = %v, want CodeExhausted", res)
	}

	// The budget must be persisted on the row itself.
	var attempts int
	if err := testPool.QueryRow(context.Background(),
		`SELECT attempts FROM email_login_codes WHERE email = $1`, email).
		Scan(&attempts); err != nil {
		t.Fatalf("select attempts: %v", err)
	}
	if attempts != CodeMaxAttempts {
		t.Fatalf("attempts = %d, want %d", attempts, CodeMaxAttempts)
	}
}

// TestVerifyCodeExpired: a seeded row whose expires_at is already past
// (DB clock, no sleeps) verifies as CodeExpired for its correct plaintext.
func TestVerifyCodeExpired(t *testing.T) {
	email := "codes-expired@example.com"
	cleanupCodes(t, email)

	plain := "123456"
	sum := sha256.Sum256([]byte(plain))
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() - interval '1 minute')`,
		newUUID(), email, hex.EncodeToString(sum[:]))

	if res := mustVerifyCode(t, email, plain); res != CodeExpired {
		t.Fatalf("result = %v, want CodeExpired", res)
	}
}

// TestVerifyCodeConsumedOnce (REVIEW FOCUS: replay): a successful verify
// consumes the code; replaying the SAME plaintext yields CodeExpired, never
// a second CodeOK.
func TestVerifyCodeConsumedOnce(t *testing.T) {
	email := "codes-consumed@example.com"
	cleanupCodes(t, email)

	plain := mustRequestCode(t, email)
	if res := mustVerifyCode(t, email, plain); res != CodeOK {
		t.Fatalf("first verify: result = %v, want CodeOK", res)
	}
	if res := mustVerifyCode(t, email, plain); res != CodeExpired {
		t.Fatalf("replay: result = %v, want CodeExpired (single use)", res)
	}
}

// TestVerifyCodeWrongEmail: a code requested for email A must not verify for
// email B, and B's verification must not create or consume anything.
func TestVerifyCodeWrongEmail(t *testing.T) {
	emailA := "codes-wrongemail-a@example.com"
	emailB := "codes-wrongemail-b@example.com"
	cleanupCodes(t, emailA)
	cleanupCodes(t, emailB)

	plain := mustRequestCode(t, emailA)
	if res := mustVerifyCode(t, emailB, plain); res != CodeInvalid {
		t.Fatalf("result = %v, want CodeInvalid (code bucketed per email)", res)
	}

	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM email_login_codes WHERE email = $1`, emailB).
		Scan(&rows); err != nil {
		t.Fatalf("count rows for %s: %v", emailB, err)
	}
	if rows != 0 {
		t.Fatalf("email B has %d code rows, want 0 (wrong-email verify must not write)", rows)
	}

	// A's own code still works afterwards (nothing was consumed by B's attempt).
	if res := mustVerifyCode(t, emailA, plain); res != CodeOK {
		t.Fatalf("A's code after B's failed attempt: result = %v, want CodeOK", res)
	}
}

// TestCodeStoredAsHash: only the SHA-256 hex digest is stored; the plaintext
// never appears in any column of the row.
func TestCodeStoredAsHash(t *testing.T) {
	email := "codes-stored-as-hash@example.com"
	cleanupCodes(t, email)

	plain := mustRequestCode(t, email)

	var codeHash, idText, rowEmail, createdAt, expiresAt, consumedAt string
	err := testPool.QueryRow(context.Background(),
		`SELECT code_hash, id::text, email, created_at::text, expires_at::text,
		        COALESCE(consumed_at::text, '')
		 FROM email_login_codes
		 WHERE email = $1
		 ORDER BY created_at DESC
		 LIMIT 1`, email).
		Scan(&codeHash, &idText, &rowEmail, &createdAt, &expiresAt, &consumedAt)
	if err != nil {
		t.Fatalf("select stored code: %v", err)
	}

	if !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(codeHash) {
		t.Fatalf("code_hash = %q, want 64 lowercase hex chars", codeHash)
	}
	if codeHash == plain {
		t.Fatal("code_hash equals the plaintext: the code is stored in the clear")
	}
	// Plaintext must not appear in any other column. Equality (not substring)
	// is the deterministic invariant: timestamp renderings could coincidentally
	// contain a 6-digit substring, but no column ever HOLDS the plaintext.
	for name, value := range map[string]string{
		"id":          idText,
		"email":       rowEmail,
		"code_hash":   codeHash,
		"created_at":  createdAt,
		"expires_at":  expiresAt,
		"consumed_at": consumedAt,
	} {
		if value == plain {
			t.Fatalf("column %s holds the plaintext code", name)
		}
	}
}

// TestVerifyCodeHashLookupKeepsStaleCodeState pins the R3 lookup rationale:
// after a newer request supersedes an old code, verifying the OLD plaintext
// reports the OLD row's state (CodeExpired), and wrong guesses for an email
// with NO active code never touch any counter (plain CodeInvalid).
func TestVerifyCodeHashLookupKeepsStaleCodeState(t *testing.T) {
	email := "codes-stale@example.com"
	cleanupCodes(t, email)

	old := mustRequestCode(t, email)
	second := mustRequestCode(t, email) // supersedes the old code

	// Old plaintext -> its own (deactivated) row -> CodeExpired.
	if res := mustVerifyCode(t, email, old); res != CodeExpired {
		t.Fatalf("stale code: result = %v, want CodeExpired", res)
	}

	// Deactivate everything, then a wrong guess must be a plain CodeInvalid
	// with no row to charge (no counter is created or incremented). The
	// guess is derived to differ from BOTH random plaintexts so the probe
	// can never accidentally hit a real code (~1e-6 flake otherwise).
	mustExec(t, `UPDATE email_login_codes SET consumed_at = now() WHERE email = $1`, email)
	guess := "000000"
	if guess == old || guess == second {
		guess = "000001"
	}
	if res := mustVerifyCode(t, email, guess); res != CodeInvalid {
		t.Fatalf("wrong guess without active code: result = %v, want CodeInvalid", res)
	}
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM email_login_codes WHERE email = $1`, email).
		Scan(&rows); err != nil {
		t.Fatalf("count rows: %v", err)
	}
	if rows != 2 {
		t.Fatalf("rows = %d, want 2 (wrong guess must not create rows)", rows)
	}

	// Sanity: ErrNoRows from a direct hash probe matches the service's view.
	var probe string
	err := testPool.QueryRow(context.Background(),
		`SELECT code_hash FROM email_login_codes WHERE email = $1 AND code_hash = $2`,
		email, sha256Hex(guess)).Scan(&probe)
	if err != pgx.ErrNoRows {
		t.Fatalf("hash probe err = %v, want pgx.ErrNoRows", err)
	}
}

// sha256Hex is the test-side mirror of the storage convention.
func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}
