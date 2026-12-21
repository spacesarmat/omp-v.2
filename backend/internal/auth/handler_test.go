// handler_test.go — HTTP surface tests for /v1/auth/* (ADR-005 MVP, task 7).
//
// Every test drives the REAL endpoints through httptest against the real
// testcontainers Postgres (testPool): the wire contract (status codes,
// {"error":"<code>"} bodies, Retry-After, no-store), the rate limiters and
// the auth_audit rows are all asserted, not mocked. fakeEmailProvider from
// provider_test.go captures the delivered code (same package, sequential
// tests - no mutex needed).

package auth

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/spacesarmat/omp-v.2/backend/internal/userdata"
)

// generousLimit keeps the IP/email limiters out of the happy-path tests.
const generousLimit = 10000

// newTestHandler wires a fresh handler + server with the given limiter
// budgets. Limiters are per-test instances, so no cross-test leakage.
func newTestHandler(t *testing.T, codeEmailLimit, codeIPLimit, verifyIPLimit int) (*httptest.Server, *fakeEmailProvider, *Store) {
	t.Helper()
	store := NewStore(testPool)
	fake := &fakeEmailProvider{}
	h := NewHandler(store, testPool, fake,
		userdata.NewIPLimiter(codeEmailLimit, codeRequestEmailWindow),
		userdata.NewIPLimiter(codeIPLimit, authIPWindow),
		userdata.NewIPLimiter(verifyIPLimit, authIPWindow),
		NewAuditor(testPool))
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv, fake, store
}

// cleanupEmail removes every row keyed by the normalized email (sessions
// first - FK to accounts) AND the auth_audit rows that reference it (the
// audit trail keeps email_hash/account_id locators; leaving them behind
// would pollute countAudit assertions of later tests - PR #65 review).
// auth_audit.email_hash stores hashEmail(email), NOT the plaintext, so the
// hash is bound SEPARATELY from the plaintext email used by the account
// lookup - binding the plaintext matched nothing and audit rows survived
// cleanup (PR #65 review, Greptile handler_test.go:57: they broke
// `go test -count=2`, where the second run saw the first run's
// code_requested row).
func cleanupEmail(t *testing.T, email string) {
	t.Helper()
	t.Cleanup(func() {
		ctx := context.Background()
		accountID := `SELECT id FROM accounts WHERE email = $1`
		if _, err := testPool.Exec(ctx,
			`DELETE FROM auth_audit WHERE email_hash = $1`, hashEmail(email)); err != nil {
			t.Errorf("cleanup auth_audit email_hash: %v", err)
		}
		for _, q := range []string{
			`DELETE FROM auth_audit WHERE account_id IN (` + accountID + `)`,
			`DELETE FROM sessions WHERE account_id IN (` + accountID + `)`,
			`DELETE FROM email_login_codes WHERE email = $1`,
			`DELETE FROM accounts WHERE email = $1`,
		} {
			if _, err := testPool.Exec(ctx, q, email); err != nil {
				t.Errorf("cleanup %q: %v", q, err)
			}
		}
	})
}

// doAuth POSTs body to path and returns the response (body closed on test
// cleanup).
func doAuth(t *testing.T, srv *httptest.Server, path, body string, headers map[string]string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func readAll(t *testing.T, resp *http.Response) string {
	t.Helper()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return string(b)
}

func decodeErrorCode(t *testing.T, resp *http.Response) string {
	t.Helper()
	var v struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&v); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	return v.Error
}

// countAudit counts auth_audit rows matching a SQL fragment bound to args.
func countAudit(t *testing.T, where string, args ...any) int {
	t.Helper()
	var n int
	err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM auth_audit WHERE `+where, args...).Scan(&n)
	if err != nil {
		t.Fatalf("count audit: %v", err)
	}
	return n
}

// TestEmailCodeHappyPath pins the success contract: 202 with an EMPTY body
// (no existence oracle), the normalized email + a 6-digit code delivered to
// the provider, a code_requested audit row with the email hash, and
// no-store caching.
func TestEmailCodeHappyPath(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "code-happy@example.com"
	cleanupEmail(t, email)

	resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":"`+email+`"}`, nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", resp.StatusCode)
	}
	if got := readAll(t, resp); got != "" {
		t.Fatalf("body = %q, want empty (uniform 202)", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if len(fake.sent) != 1 {
		t.Fatalf("sent = %d messages, want 1", len(fake.sent))
	}
	if fake.sent[0].To != email {
		t.Fatalf("delivered to = %q, want %q", fake.sent[0].To, email)
	}
	if !regexp.MustCompile(`^[0-9]{6}$`).MatchString(fake.sent[0].Code) {
		t.Fatalf("delivered code = %q, want 6 digits", fake.sent[0].Code)
	}
	if n := countAudit(t, `event = 'code_requested' AND email_hash = $1`, hashEmail(email)); n != 1 {
		t.Fatalf("code_requested audit rows = %d, want 1", n)
	}
}

// TestEmailCodeInvalidEmail pins the validation gate and the trim-before-
// validate normalization (outer spaces are stripped, then the address is
// judged).
func TestEmailCodeInvalidEmail(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)

	invalid := []string{
		"bad",
		"",
		strings.Repeat("a", 251) + "@b.co", // 255 chars > 254
		"a@@b.c",
		"a b@c.d",
	}
	for _, raw := range invalid {
		resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(raw)+`}`, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("email %q: status = %d, want 400", raw, resp.StatusCode)
			continue
		}
		if got := decodeErrorCode(t, resp); got != "invalid_email" {
			t.Errorf("email %q: error = %q, want invalid_email", raw, got)
		}
	}

	// Outer spaces are trimmed BEFORE validation: this address is VALID.
	padded := " padded-ok@example.com "
	cleanupEmail(t, "padded-ok@example.com")
	resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(padded)+`}`, nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("padded email: status = %d, want 202", resp.StatusCode)
	}
}

// jsonString quotes a Go string as a JSON string literal (test helper).
func jsonString(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// TestEmailCodeUniformResponse pins the no-existence-oracle rule: an email
// that already has an account and a brand-new email get the IDENTICAL
// 202 + empty body.
func TestEmailCodeUniformResponse(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	existing := "code-uniform-existing@example.com"
	fresh := "code-uniform-fresh@example.com"
	cleanupEmail(t, existing)
	cleanupEmail(t, fresh)

	if _, _, err := getOrCreateAccountByEmail(context.Background(), testPool, existing); err != nil {
		t.Fatalf("seed account: %v", err)
	}

	respExisting := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(existing)+`}`, nil)
	respFresh := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(fresh)+`}`, nil)
	if respExisting.StatusCode != 202 || respFresh.StatusCode != 202 {
		t.Fatalf("statuses = %d/%d, want 202/202", respExisting.StatusCode, respFresh.StatusCode)
	}
	if readAll(t, respExisting) != readAll(t, respFresh) {
		t.Fatal("bodies differ: existence oracle leaked")
	}
}

// TestEmailCodeRateLimit pins the per-email budget (3 per 15 min): the 4th
// request within the window is 429 rate_limited with a positive-integer
// Retry-After, and the hit is audited.
func TestEmailCodeRateLimit(t *testing.T) {
	srv, _, _ := newTestHandler(t, 3, generousLimit, generousLimit)
	email := "code-ratelimit@example.com"
	cleanupEmail(t, email)

	for i := 0; i < 3; i++ {
		resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil)
		if resp.StatusCode != 202 {
			t.Fatalf("request %d: status = %d, want 202", i+1, resp.StatusCode)
		}
	}

	resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("4th request: status = %d, want 429", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "rate_limited" {
		t.Fatalf("error = %q, want rate_limited", got)
	}
	retry := resp.Header.Get("Retry-After")
	if retry == "" {
		t.Fatal("Retry-After header missing")
	}
	secs, err := strconv.Atoi(retry)
	if err != nil || secs <= 0 {
		t.Fatalf("Retry-After = %q, want positive integer seconds", retry)
	}
	if n := countAudit(t, `event = 'rate_limited' AND email_hash = $1`, hashEmail(email)); n == 0 {
		t.Fatal("rate_limited audit row missing")
	}
}

// TestEmailVerifyHappyPath pins the full login: 202 code -> 200 token with
// the account id; the token resolves through the store; a replay is 401;
// code_verified + login are audited; no-store on the token response.
func TestEmailVerifyHappyPath(t *testing.T) {
	srv, fake, store := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "verify-happy@example.com"
	cleanupEmail(t, email)
	ctx := context.Background()

	if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil); resp.StatusCode != 202 {
		t.Fatalf("code request: status = %d, want 202", resp.StatusCode)
	}
	code := fake.sent[0].Code

	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(code)+`}`, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("verify: status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var out struct {
		Token     string `json:"token"`
		AccountID string `json:"accountId"`
	}
	if err := json.NewDecoder(strings.NewReader(readAll(t, resp))).Decode(&out); err != nil {
		t.Fatalf("decode verify body: %v", err)
	}
	accountID, err := uuid.Parse(out.AccountID)
	if err != nil {
		t.Fatalf("accountId %q: %v", out.AccountID, err)
	}
	gotAccount, ok := store.Lookup(ctx, out.Token)
	if !ok || gotAccount != accountID {
		t.Fatalf("store.Lookup(token) = (%v, %v), want (%v, true)", gotAccount, ok, accountID)
	}

	// Replay of the consumed code: 401 (R3: consumed, budget unspent ->
	// CodeExpired on the wire).
	replay := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(code)+`}`, nil)
	if replay.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replay: status = %d, want 401", replay.StatusCode)
	}

	if n := countAudit(t, `event = 'code_verified' AND email_hash = $1`, hashEmail(email)); n != 1 {
		t.Fatalf("code_verified audit rows = %d, want 1", n)
	}
	if n := countAudit(t, `event = 'login' AND account_id = $1`, accountID); n != 1 {
		t.Fatalf("login audit rows = %d, want 1", n)
	}
}

// TestEmailVerifyWrongCode pins the wrong-guess ladder: wrong guesses are
// 401 invalid_code; after CodeMaxAttempts wrong guesses the code is
// exhausted and even the CORRECT code answers 401 invalid_code (CodeExhausted
// maps onto invalid_code - pinned); rejections are audited.
func TestEmailVerifyWrongCode(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, 100)
	email := "verify-wrong@example.com"
	cleanupEmail(t, email)

	if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil); resp.StatusCode != 202 {
		t.Fatalf("code request: status = %d, want 202", resp.StatusCode)
	}
	real := fake.sent[0].Code
	wrong := "000000"
	if wrong == real {
		wrong = "999999"
	}

	for i := 0; i < CodeMaxAttempts; i++ {
		resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(wrong)+`}`, nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("wrong guess %d: status = %d, want 401", i+1, resp.StatusCode)
		}
		if got := decodeErrorCode(t, resp); got != "invalid_code" {
			t.Fatalf("wrong guess %d: error = %q, want invalid_code", i+1, got)
		}
	}

	// Budget spent: even the correct code is rejected as invalid.
	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(real)+`}`, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("post-exhaustion correct code: status = %d, want 401", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "invalid_code" {
		t.Fatalf("post-exhaustion correct code: error = %q, want invalid_code", got)
	}
	if n := countAudit(t, `event = 'code_rejected' AND email_hash = $1`, hashEmail(email)); n == 0 {
		t.Fatal("code_rejected audit rows missing")
	}
}

// TestEmailVerifyExpiredCode pins the expired branch: a seeded past-expiry
// row answers 401 code_expired.
func TestEmailVerifyExpiredCode(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "verify-expired@example.com"
	cleanupEmail(t, email)

	if _, err := testPool.Exec(context.Background(),
		`INSERT INTO email_login_codes (id, email, code_hash, expires_at)
		 VALUES ($1, $2, $3, now() - interval '1 hour')`,
		uuid.New(), email, hashLoginCode("654321")); err != nil {
		t.Fatalf("seed expired code: %v", err)
	}

	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":"654321"}`, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "code_expired" {
		t.Fatalf("error = %q, want code_expired", got)
	}
}

// TestEmailVerifyCreatesAccountOnce pins the auto-account invariant: two
// sequential logins of the same NEW email converge on ONE account row.
func TestEmailVerifyCreatesAccountOnce(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "verify-once@example.com"
	cleanupEmail(t, email)
	ctx := context.Background()

	var accountIDs []string
	for i := 0; i < 2; i++ {
		if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil); resp.StatusCode != 202 {
			t.Fatalf("login %d code request: status = %d, want 202", i+1, resp.StatusCode)
		}
		resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(fake.sent[i].Code)+`}`, nil)
		if resp.StatusCode != 200 {
			t.Fatalf("login %d verify: status = %d, want 200", i+1, resp.StatusCode)
		}
		var out struct {
			AccountID string `json:"accountId"`
		}
		if err := json.NewDecoder(strings.NewReader(readAll(t, resp))).Decode(&out); err != nil {
			t.Fatalf("decode verify body: %v", err)
		}
		accountIDs = append(accountIDs, out.AccountID)
	}

	if accountIDs[0] != accountIDs[1] {
		t.Fatalf("accountIds differ: %q vs %q", accountIDs[0], accountIDs[1])
	}
	var n int
	if err := testPool.QueryRow(ctx, `SELECT count(*) FROM accounts WHERE email = $1`, email).Scan(&n); err != nil {
		t.Fatalf("count accounts: %v", err)
	}
	if n != 1 {
		t.Fatalf("accounts rows = %d, want 1", n)
	}
}

// TestEmailVerifyNormalizesEmail pins REVIEW FOCUS 6: the code was requested
// for " User@Example.COM " and verifying with the normalized form succeeds
// (both sides are trimmed + lowercased before the DB sees them).
func TestEmailVerifyNormalizesEmail(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "user@example.com"
	cleanupEmail(t, email)

	if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":"  User@Example.COM  "}`, nil); resp.StatusCode != 202 {
		t.Fatalf("code request: status = %d, want 202", resp.StatusCode)
	}
	if got := fake.sent[0].To; got != email {
		t.Fatalf("delivered to = %q, want normalized %q", got, email)
	}

	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(fake.sent[0].Code)+`}`, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("verify: status = %d, want 200", resp.StatusCode)
	}
}

// TestLogoutRevokesSession pins the session-only logout: 204 + revocation +
// audit; a second logout is 401 unauthorized.
func TestLogoutRevokesSession(t *testing.T) {
	srv, fake, store := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "logout-revokes@example.com"
	cleanupEmail(t, email)
	ctx := context.Background()

	if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil); resp.StatusCode != 202 {
		t.Fatalf("code request: status = %d, want 202", resp.StatusCode)
	}
	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(fake.sent[0].Code)+`}`, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("verify: status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Token     string `json:"token"`
		AccountID string `json:"accountId"`
	}
	if err := json.NewDecoder(strings.NewReader(readAll(t, resp))).Decode(&out); err != nil {
		t.Fatalf("decode verify body: %v", err)
	}
	accountID, err := uuid.Parse(out.AccountID)
	if err != nil {
		t.Fatalf("accountId: %v", err)
	}

	logout := doAuth(t, srv, "/v1/auth/logout", "", map[string]string{"Authorization": "Bearer " + out.Token})
	if logout.StatusCode != http.StatusNoContent {
		t.Fatalf("logout: status = %d, want 204", logout.StatusCode)
	}
	if got := readAll(t, logout); got != "" {
		t.Fatalf("logout body = %q, want empty", got)
	}
	if _, ok := store.Lookup(ctx, out.Token); ok {
		t.Fatal("session still resolves after logout")
	}

	again := doAuth(t, srv, "/v1/auth/logout", "", map[string]string{"Authorization": "Bearer " + out.Token})
	if again.StatusCode != http.StatusUnauthorized {
		t.Fatalf("second logout: status = %d, want 401", again.StatusCode)
	}
	if got := decodeErrorCode(t, again); got != "unauthorized" {
		t.Fatalf("second logout error = %q, want unauthorized", got)
	}
	if n := countAudit(t, `event = 'logout' AND account_id = $1`, accountID); n != 1 {
		t.Fatalf("logout audit rows = %d, want 1", n)
	}
}

// TestLogoutUnauthorized pins the bearer gate: missing header, wrong scheme
// and empty token all answer 401 unauthorized.
func TestLogoutUnauthorized(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)

	cases := []map[string]string{
		nil,
		{"Authorization": "Basic xyz"},
		{"Authorization": "Bearer "},
	}
	for i, headers := range cases {
		resp := doAuth(t, srv, "/v1/auth/logout", "", headers)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("case %d: status = %d, want 401", i+1, resp.StatusCode)
			continue
		}
		if got := decodeErrorCode(t, resp); got != "unauthorized" {
			t.Errorf("case %d: error = %q, want unauthorized", i+1, got)
		}
	}
}

// TestVerifyRateLimit pins the per-IP verify budget (5/min): the 6th request
// within the minute is 429 rate_limited with Retry-After.
func TestVerifyRateLimit(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, 5)
	email := "verify-ratelimit@example.com"
	cleanupEmail(t, email)

	for i := 0; i < 5; i++ {
		resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":"000000"}`, nil)
		if resp.StatusCode == http.StatusTooManyRequests {
			t.Fatalf("request %d rate-limited early", i+1)
		}
	}

	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":"000000"}`, nil)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("6th request: status = %d, want 429", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "rate_limited" {
		t.Fatalf("error = %q, want rate_limited", got)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("Retry-After header missing")
	}
}

// TestNoStoreOnMuxDefaultResponses pins PR #65 review: Cache-Control: no-store
// is set in ServeHTTP BEFORE mux dispatch, so the ServeMux default 404/405
// responses (which never reach a handler) are uncacheable too.
func TestNoStoreOnMuxDefaultResponses(t *testing.T) {
	srv, _, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)

	cases := []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/v1/auth/email/code", http.StatusMethodNotAllowed}, // 405: wrong method
		{http.MethodPost, "/v1/auth/nope", http.StatusNotFound},              // 404: unknown path
	}
	for _, c := range cases {
		req, err := http.NewRequest(c.method, srv.URL+c.path, strings.NewReader(""))
		if err != nil {
			t.Fatalf("build request: %v", err)
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", c.method, c.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != c.want {
			t.Errorf("%s %s: status = %d, want %d", c.method, c.path, resp.StatusCode, c.want)
		}
		if got := resp.Header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s %s: Cache-Control = %q, want no-store", c.method, c.path, got)
		}
	}
}

// TestStrictBodyDecode pins PR #65 review: decodeAuthBody rejects a second
// JSON value / trailing garbage (body confusion / smuggling attempts) as
// 400 invalid_body and delivers NOTHING; trailing whitespace is tolerated;
// a trailing body that pushes the total past the 4 KB cap is 413
// body_too_large (the EOF check maps MaxBytesError like the first decode).
func TestStrictBodyDecode(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "strict-decode@example.com"
	cleanupEmail(t, email)

	// Two concatenated JSON objects: the second one must NOT be ignored.
	resp := doAuth(t, srv, "/v1/auth/email/code",
		`{"email":"`+email+`"} {"email":"victim@example.com"}`, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("trailing garbage: status = %d, want 400", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "invalid_body" {
		t.Fatalf("trailing garbage: error = %q, want invalid_body", got)
	}
	if len(fake.sent) != 0 {
		t.Fatalf("sent = %d messages, want 0 (rejected body must not deliver)", len(fake.sent))
	}

	// Trailing whitespace/newline: still valid.
	resp = doAuth(t, srv, "/v1/auth/email/code", `{"email":"`+email+`"} `+"\n", nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("trailing whitespace: status = %d, want 202", resp.StatusCode)
	}

	// Valid JSON followed by trailing whitespace that pushes the total past
	// the 4 KB cap: the EOF check must map MaxBytesError to 413
	// body_too_large, NOT 400 invalid_body (PR #65 review, Greptile
	// handler.go:178 follow-up). fake.sent accumulates across cases, so
	// assert NO GROWTH rather than zero.
	sentBefore := len(fake.sent)
	oversized := `{"email":"` + email + `"}` + strings.Repeat(" ", maxAuthBodyBytes+1)
	resp = doAuth(t, srv, "/v1/auth/email/code", oversized, nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized trailing body: status = %d, want 413", resp.StatusCode)
	}
	if got := decodeErrorCode(t, resp); got != "body_too_large" {
		t.Fatalf("oversized trailing body: error = %q, want body_too_large", got)
	}
	if len(fake.sent) != sentBefore {
		t.Fatalf("sent grew from %d to %d (oversized body must not deliver)", sentBefore, len(fake.sent))
	}
}

// TestAuditRowsWritten pins the audit trail of one full login:
// code_requested -> code_verified -> login, in that order.
func TestAuditRowsWritten(t *testing.T) {
	srv, fake, _ := newTestHandler(t, generousLimit, generousLimit, generousLimit)
	email := "audit-trail@example.com"
	cleanupEmail(t, email)

	if resp := doAuth(t, srv, "/v1/auth/email/code", `{"email":`+jsonString(email)+`}`, nil); resp.StatusCode != 202 {
		t.Fatalf("code request: status = %d, want 202", resp.StatusCode)
	}
	resp := doAuth(t, srv, "/v1/auth/email/verify", `{"email":`+jsonString(email)+`,"code":`+jsonString(fake.sent[0].Code)+`}`, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("verify: status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		AccountID string `json:"accountId"`
	}
	if err := json.NewDecoder(strings.NewReader(readAll(t, resp))).Decode(&out); err != nil {
		t.Fatalf("decode verify body: %v", err)
	}
	accountID, err := uuid.Parse(out.AccountID)
	if err != nil {
		t.Fatalf("accountId: %v", err)
	}

	rows, err := testPool.Query(context.Background(),
		`SELECT event FROM auth_audit
		 WHERE email_hash = $1 OR account_id = $2
		 ORDER BY created_at, id`, hashEmail(email), accountID)
	if err != nil {
		t.Fatalf("query audit: %v", err)
	}
	defer rows.Close()
	var events []string
	for rows.Next() {
		var ev string
		if err := rows.Scan(&ev); err != nil {
			t.Fatalf("scan audit: %v", err)
		}
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("audit rows: %v", err)
	}

	idx := map[string]int{}
	for i, ev := range events {
		if _, seen := idx[ev]; !seen {
			idx[ev] = i
		}
	}
	for _, want := range []string{"code_requested", "code_verified", "login"} {
		if _, ok := idx[want]; !ok {
			t.Fatalf("audit events %v missing %q", events, want)
		}
	}
	if idx["code_requested"] > idx["code_verified"] || idx["code_verified"] > idx["login"] {
		t.Fatalf("audit order wrong: %v", events)
	}
}
