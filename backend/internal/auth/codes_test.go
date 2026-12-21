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
	// The 6-digit space is small (~1e-6 collision per pair): re-request
	// until the plaintexts differ so the deactivation assertion below is
	// deterministic (PR #65 review test hygiene).
	second := mustRequestCode(t, email)
	for second == first {
		second = mustRequestCode(t, email)
	}

	if res := mustVerifyCode(t, email, first); res != CodeExpired {
		t.Fatalf("first code: result = %v, want CodeExpired (deactivated by the second request)", res)
	}
	if res := mustVerifyCode(t, email, second); res != CodeOK {
		t.Fatalf("second code: result = %v, want CodeOK", res)
	}
}

// wrongCodeCandidates returns n six-digit plaintexts different from real
// (deterministic even when real happens to collide with a candidate). The
// pool holds 10 literals and excludes `real`, so callers must request at
// most 9: asking for 10 t.Fatal-s whenever `real` IS one of the literals
// (a ~1e-5 collision that broke the stale-state test - PR #65 review,
// Greptile/CR follow-up).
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

// TestWrongCodeCandidatesSurvivesLiteralCollision pins the PR #65 review
// follow-up: the pool excludes `real`, so a caller may safely ask for at
// most 9 - even when `real` IS one of the 10 literals (the old n=10 request
// t.Fatal-ed on that ~1e-5 collision; the stale-state test now asks for 2).
func TestWrongCodeCandidatesSurvivesLiteralCollision(t *testing.T) {
	got := wrongCodeCandidates(t, "111111", 2)
	if len(got) != 2 {
		t.Fatalf("candidates = %d, want 2", len(got))
	}
	for _, c := range got {
		if c == "111111" {
			t.Fatal("candidate equals the excluded literal")
		}
	}
	if got[0] == got[1] {
		t.Fatalf("candidates not distinct: %q", got)
	}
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
	// The 6-digit space is small (~1e-6 collision per pair): re-request
	// until the plaintexts differ, else `second == old` means the second
	// request does not really supersede and the stale lookup below would
	// (correctly) return CodeOK instead of CodeExpired (PR #65 review,
	// Greptile codes_test.go:279 - same pattern as
	// TestRequestCodeDeactivatesPrevious).
	second := mustRequestCode(t, email) // supersedes the old code
	for second == old {
		second = mustRequestCode(t, email)
	}

	// Old plaintext -> its own (deactivated) row -> CodeExpired.
	if res := mustVerifyCode(t, email, old); res != CodeExpired {
		t.Fatalf("stale code: result = %v, want CodeExpired", res)
	}

	// Deactivate everything, then a wrong guess must be a plain CodeInvalid
	// with no row to charge (no counter is created or incremented). The
	// guess is derived to differ from BOTH random plaintexts so the probe
	// can never accidentally hit a real code (~1e-6 flake otherwise; the
	// old "000001" fallback could itself equal `second` - PR #65 review).
	// n=2 keeps the helper deterministic even when `old` collides with a
	// candidate literal: the 10-value pool minus `old` always has >= 9, and
	// at most one of the 2 returned candidates can equal `second`, so a
	// guess is always found (PR #65 review, Greptile/CR codes_test.go:270).
	mustExec(t, `UPDATE email_login_codes SET consumed_at = now() WHERE email = $1`, email)
	guess := ""
	for _, c := range wrongCodeCandidates(t, old, 2) {
		if c != second {
			guess = c
			break
		}
	}
	if guess == "" {
		t.Fatal("internal: no guess distinct from both codes")
	}
	// Row-count baseline BEFORE the wrong guess: the re-request loop above
	// may have added rows (~1e-6 plaintext collision), so the invariant is
	// "the guess changes NOTHING", not "exactly 2 rows" (PR #65 review,
	// CodeRabbit codes_test.go:324 follow-up).
	var rowsBefore int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM email_login_codes WHERE email = $1`, email).
		Scan(&rowsBefore); err != nil {
		t.Fatalf("count rows before guess: %v", err)
	}
	if res := mustVerifyCode(t, email, guess); res != CodeInvalid {
		t.Fatalf("wrong guess without active code: result = %v, want CodeInvalid", res)
	}
	var rowsAfter int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM email_login_codes WHERE email = $1`, email).
		Scan(&rowsAfter); err != nil {
		t.Fatalf("count rows after guess: %v", err)
	}
	if rowsAfter != rowsBefore {
		t.Fatalf("rows = %d before, %d after (wrong guess must not create rows)", rowsBefore, rowsAfter)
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

// TestVerifyCodeReissuedSamePlaintextActiveWins pins the PR #65 review fix
// (Greptile codes.go:109): a re-request CAN re-issue the SAME plaintext (the
// 6-digit space is small), leaving two rows that share (email, code_hash) -
// one consumed (the superseded delivery), one active (the fresh one). The
// lookup ORDER BY consumed_at NULLS FIRST must pick the ACTIVE row, so the
// freshly delivered code verifies as CodeOK instead of being rejected as
// CodeExpired/CodeExhausted by the historical row.
func TestVerifyCodeReissuedSamePlaintextActiveWins(t *testing.T) {
	email := "codes-reissued@example.com"
	cleanupCodes(t, email)

	plain := "456789"
	hash := hashLoginCode(plain)
	// Row 1: the superseded delivery - consumed, older.
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at, created_at, consumed_at)
	              VALUES ($1, $2, $3, now() + interval '10 minutes', now() - interval '5 minutes', now() - interval '4 minutes')`,
		newUUID(), email, hash)
	// Row 2: the fresh delivery - active, newer (same plaintext).
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() + interval '10 minutes')`,
		newUUID(), email, hash)

	if res := mustVerifyCode(t, email, plain); res != CodeOK {
		t.Fatalf("re-issued active code: result = %v, want CodeOK (active row must win the lookup)", res)
	}

	// The successful verify consumed the ACTIVE row (CodeOK = single use),
	// so both rows are now spent - but the historical row must be UNTOUCHED:
	// its consumed_at is still the seeded one (minutes old), not now().
	var oldRowUntouched bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT consumed_at < now() - interval '1 minute'
		 FROM email_login_codes
		 WHERE email = $1 AND code_hash = $2 AND created_at < now() - interval '1 minute'`,
		email, hash).Scan(&oldRowUntouched); err != nil {
		t.Fatalf("select historical row: %v", err)
	}
	if !oldRowUntouched {
		t.Fatal("the historical consumed row was modified by the successful verify")
	}
}

// TestVerifyCodeExpiredRowNotConsumedByGuard pins the DB-clock guard (PR
// #65 review, CWE-367): a row past expires_at is never CONSUMED - the
// conditional UPDATE (expires_at > now()) matches zero rows, so the answer
// is CodeExpired and consumed_at stays NULL. (The SELECT-level app check
// answers first here; the guard is the authoritative backstop for rows that
// expire between the SELECT and the UPDATE.)
func TestVerifyCodeExpiredRowNotConsumedByGuard(t *testing.T) {
	email := "codes-guard@example.com"
	cleanupCodes(t, email)

	plain := "135790"
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() - interval '1 second')`,
		newUUID(), email, hashLoginCode(plain))

	if res := mustVerifyCode(t, email, plain); res != CodeExpired {
		t.Fatalf("result = %v, want CodeExpired", res)
	}
	var consumedNull bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT consumed_at IS NULL FROM email_login_codes WHERE email = $1`, email).Scan(&consumedNull); err != nil {
		t.Fatalf("select consumed_at: %v", err)
	}
	if !consumedNull {
		t.Fatal("expired row was consumed: the expires_at > now() guard did not hold")
	}
}

// TestSweepExpiredCodes pins the janitor mechanism (PR #65 review,
// Greptile codes.go:111 - unbounded table growth): spent rows older than
// codeSweepRetention (consumed, or expired-unconsumed) are deleted; fresh
// rows - active OR recently spent - survive. Assertions are scoped to the
// seeded email bucket, so rows other tests leave behind cannot skew them.
func TestSweepExpiredCodes(t *testing.T) {
	email := "codes-sweep@example.com"
	email2 := "codes-sweep2@example.com"
	cleanupCodes(t, email)
	cleanupCodes(t, email2)

	// (a) consumed long ago (older than the retention window) -> deleted.
	oldConsumed := "111111"
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at, consumed_at)
	              VALUES ($1, $2, $3, now() - interval '2 hours', now() - interval '2 hours')`,
		newUUID(), email, hashLoginCode(oldConsumed))
	// (b) expired and never consumed, older than retention -> deleted.
	oldExpired := "222222"
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() - interval '2 hours')`,
		newUUID(), email, hashLoginCode(oldExpired))
	// (c) fresh ACTIVE row -> survives. Own bucket: the partial unique index
	// email_login_codes_one_active allows ONE unconsumed row per email.
	freshActive := "333333"
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() + interval '10 minutes')`,
		newUUID(), email2, hashLoginCode(freshActive))
	// (d) consumed just now (inside the retention window) -> survives, so
	// replays keep reporting the pinned R3 state (CodeExpired).
	freshConsumed := "444444"
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at, consumed_at)
	              VALUES ($1, $2, $3, now() + interval '10 minutes', now())`,
		newUUID(), email2, hashLoginCode(freshConsumed))

	n, err := SweepExpiredCodes(context.Background(), testPool)
	if err != nil {
		t.Fatalf("SweepExpiredCodes: %v", err)
	}
	if n < 2 {
		t.Fatalf("SweepExpiredCodes = %d, want >= 2 (the two old spent rows)", n)
	}

	for _, tc := range []struct {
		bucket, plain string
		want          bool // row still present
	}{
		{email, oldConsumed, false},
		{email, oldExpired, false},
		{email2, freshActive, true},
		{email2, freshConsumed, true},
	} {
		var count int
		if err := testPool.QueryRow(context.Background(),
			`SELECT count(*) FROM email_login_codes WHERE email = $1 AND code_hash = $2`,
			tc.bucket, hashLoginCode(tc.plain)).Scan(&count); err != nil {
			t.Fatalf("count %s: %v", tc.plain, err)
		}
		if (count > 0) != tc.want {
			t.Fatalf("row %s present = %v, want %v", tc.plain, count > 0, tc.want)
		}
	}

	// The fresh active code still verifies after the sweep.
	if res := mustVerifyCode(t, email2, freshActive); res != CodeOK {
		t.Fatalf("fresh active code after sweep: result = %v, want CodeOK", res)
	}
}
