package userdata

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// ---- pairing crypto helpers (task 4.8) ----

// The user code is 8 random digits from crypto/rand (rejection sampling, no
// modulo bias), and two generations do not collide in practice.
func TestGenerateUserCode(t *testing.T) {
	for i := 0; i < 50; i++ {
		code, err := generateUserCode()
		if err != nil {
			t.Fatalf("generateUserCode: %v", err)
		}
		if len(code) != 8 {
			t.Fatalf("code = %q, want 8 chars", code)
		}
		for _, r := range code {
			if r < '0' || r > '9' {
				t.Fatalf("code %q contains non-digit %q", code, r)
			}
		}
	}
	a, err := generateUserCode()
	if err != nil {
		t.Fatalf("generateUserCode: %v", err)
	}
	b, err := generateUserCode()
	if err != nil {
		t.Fatalf("generateUserCode: %v", err)
	}
	if a == b {
		t.Fatalf("two generated codes are equal: %q", a)
	}
}

// The poll secret is 32 CSPRNG bytes: the hex string goes to the TV once
// (start response), the stored hash is the SHA-256 hex digest OF THE HEX
// STRING of the secret (convention fixed by the plan - verification hashes
// the presented hex string the same way).
func TestGeneratePollSecret(t *testing.T) {
	secret, hash, err := generatePollSecret()
	if err != nil {
		t.Fatalf("generatePollSecret: %v", err)
	}
	if len(secret) != 64 || !isHex(secret) {
		t.Fatalf("secret = %q, want 64 hex chars", secret)
	}
	if len(hash) != 64 || !isHex(hash) {
		t.Fatalf("hash = %q, want 64 hex chars", hash)
	}
	sum := sha256.Sum256([]byte(secret))
	if got := hex.EncodeToString(sum[:]); got != hash {
		t.Fatalf("hash = %q, want SHA-256 hex of the secret string (%q)", hash, got)
	}
	secret2, hash2, err := generatePollSecret()
	if err != nil {
		t.Fatalf("generatePollSecret: %v", err)
	}
	if secret2 == secret || hash2 == hash {
		t.Fatalf("two generated secrets collide: %q / %q", secret2, hash2)
	}
}

// The SSRF gate for the approve sourceUrl (spec pairing rule 2): http/https
// with a non-empty host only; LAN/private candidates are deliberately
// allowed (TorrServer lives on the user's local network).
func TestValidateSourceURL(t *testing.T) {
	cases := []struct {
		raw   string
		valid bool
	}{
		{"http://192.168.1.5:8090", true},
		{"https://example.com/torrserver", true},
		{"http://127.0.0.1:8090", true},   // LAN candidate allowed
		{"HTTP://192.168.1.5:8090", true}, // scheme is case-insensitive
		{"file:///etc/passwd", false},
		{"javascript:alert(1)", false},
		{"data:text/html,x", false},
		{"ftp://x", false},
		{"http://", false}, // no host
		{"not a url", false},
	}
	for _, c := range cases {
		err := validateSourceURL(c.raw)
		if c.valid {
			if err != nil {
				t.Errorf("validateSourceURL(%q) = %v, want nil", c.raw, err)
			}
			continue
		}
		if err == nil {
			t.Errorf("validateSourceURL(%q) = nil, want error", c.raw)
			continue
		}
		if !errors.Is(err, ErrPairingSourceURLInvalid) {
			t.Errorf("validateSourceURL(%q) = %v, want ErrPairingSourceURLInvalid", c.raw, err)
		}
	}
}

// ---- pairing service: Start + code quarantine (task 4.8) ----

// newPairingServiceForTest builds a PairingService over the shared testPool
// with a valid 32-byte token key and the given clock.
func newPairingServiceForTest(t *testing.T, now func() time.Time) *PairingService {
	t.Helper()
	svc, err := NewPairingService(testPool, bytes.Repeat([]byte{0xAB}, 32), now)
	if err != nil {
		t.Fatalf("NewPairingService: %v", err)
	}
	return svc
}

// startPairingForTest runs Start and registers cleanup of the created row
// (the shared test DB outlives individual tests).
func startPairingForTest(t *testing.T, svc *PairingService, in StartInput) StartResult {
	t.Helper()
	res, err := svc.Start(context.Background(), in)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_pairings WHERE pairing_id = $1`, res.PairingID)
	})
	return res
}

// The token key is the AES-256-GCM key for device tokens: the constructor
// must reject anything but exactly 32 bytes (approve fails closed without a
// key, so a bad key must never reach the pairing flow). A nil clock falls
// back to time.Now (production convenience).
func TestNewPairingServiceRejectsShortKey(t *testing.T) {
	if _, err := NewPairingService(testPool, make([]byte, 31), time.Now); err == nil {
		t.Fatal("NewPairingService with 31-byte key = nil error, want error")
	}
	if _, err := NewPairingService(testPool, make([]byte, 33), time.Now); err == nil {
		t.Fatal("NewPairingService with 33-byte key = nil error, want error")
	}
	if _, err := NewPairingService(testPool, nil, time.Now); err == nil {
		t.Fatal("NewPairingService with nil key = nil error, want error")
	}
	if _, err := NewPairingService(testPool, make([]byte, 32), nil); err != nil {
		t.Fatalf("NewPairingService with 32-byte key and nil clock = %v, want nil", err)
	}
}

// Start creates a pending pairing row: no account/profile binding, expiry at
// now+TTL from the INJECTED clock, the poll secret stored ONLY as its
// SHA-256 hash (plaintext never persisted), and a secret-free QR payload.
func TestPairingStartCreatesPending(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	svc := newPairingServiceForTest(t, func() time.Time { return t0 })

	const apiHost = "https://api.omp.example"
	res := startPairingForTest(t, svc, StartInput{
		DeviceName: "Living Room TV",
		Platform:   "tizen",
		AppVersion: "4.1.0",
		APIHost:    apiHost,
		ClientIP:   "10.0.0.5",
	})

	// Result shape.
	if _, err := uuid.Parse(res.PairingID); err != nil {
		t.Fatalf("PairingID %q is not a uuid: %v", res.PairingID, err)
	}
	if len(res.UserCode) != 8 {
		t.Fatalf("UserCode = %q, want 8 chars", res.UserCode)
	}
	for _, r := range res.UserCode {
		if r < '0' || r > '9' {
			t.Fatalf("UserCode %q contains non-digit %q", res.UserCode, r)
		}
	}
	if len(res.PollSecret) != 64 || !isHex(res.PollSecret) {
		t.Fatalf("PollSecret = %q, want 64 hex chars", res.PollSecret)
	}
	if want := t0.Add(DefaultPairingTTL); !res.ExpiresAt.Equal(want) {
		t.Fatalf("ExpiresAt = %v, want %v (injected clock + TTL)", res.ExpiresAt, want)
	}
	wantQR := fmt.Sprintf("omp://pair?v=1&id=%s&code=%s&api=%s", res.PairingID, res.UserCode, apiHost)
	if res.QRPayload != wantQR {
		t.Fatalf("QRPayload = %q, want %q", res.QRPayload, wantQR)
	}
	if strings.Contains(res.QRPayload, res.PollSecret) {
		t.Fatal("QRPayload leaks the poll secret")
	}

	// The stored row.
	var (
		status     string
		accountID  *uuid.UUID
		profileID  *uuid.UUID
		expiresAt  time.Time
		secretHash string
		deviceName string
		platform   string
		appVersion *string
	)
	err := testPool.QueryRow(ctx, `
		SELECT status, account_id, profile_id, expires_at, poll_secret_hash,
		       device_name, platform, app_version
		FROM device_pairings WHERE pairing_id = $1`, res.PairingID).Scan(
		&status, &accountID, &profileID, &expiresAt, &secretHash,
		&deviceName, &platform, &appVersion)
	if err != nil {
		t.Fatalf("scan pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("status = %q, want pending", status)
	}
	if accountID != nil || profileID != nil {
		t.Fatalf("start bound account=%v profile=%v, want both NULL", accountID, profileID)
	}
	if !expiresAt.Equal(res.ExpiresAt) {
		t.Fatalf("expires_at = %v, want %v", expiresAt, res.ExpiresAt)
	}
	sum := sha256.Sum256([]byte(res.PollSecret))
	if want := hex.EncodeToString(sum[:]); secretHash != want {
		t.Fatalf("poll_secret_hash = %q, want SHA-256 hex of the secret (%q)", secretHash, want)
	}
	if secretHash == res.PollSecret {
		t.Fatal("poll_secret_hash equals the plaintext secret - the secret must never be stored")
	}
	if deviceName != "Living Room TV" || platform != "tizen" || appVersion == nil || *appVersion != "4.1.0" {
		t.Fatalf("row device_name=%q platform=%q app_version=%v, want Living Room TV / tizen / 4.1.0",
			deviceName, platform, appVersion)
	}
}

// A released code (expired / cancelled / approved) cannot be re-issued while
// its quarantine window is open (spec pairing rule 1). Quarantine accounting
// lives on the pairing row itself (code_quarantined_until) - NO separate
// table. The transition that FILLS the column belongs to task 4/6 (plan:
// «code_quarantined_until заполняется в Tasks 4/6 при переходе из pending»),
// so this test simulates the transition with a direct UPDATE and asserts the
// availability gate Start uses, plus the row state around it.
func TestPairingStartQuarantine(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	now := t0
	svc := newPairingServiceForTest(t, func() time.Time { return now })

	a := startPairingForTest(t, svc, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	// Simulate the task-4 expiry transition at t0+301s: the pairing leaves
	// 'pending' and its code enters quarantine for DefaultPairingQuarantine.
	now = t0.Add(301 * time.Second)
	quarantinedUntil := now.Add(DefaultPairingQuarantine)
	mustExec(t, `UPDATE device_pairings SET status = 'expired', code_quarantined_until = $2 WHERE pairing_id = $1`,
		a.PairingID, quarantinedUntil)

	// The availability gate (the explicit SELECT Start runs per generated
	// code, now under the code's advisory lock inside the Start attempt
	// tx): quarantined inside the window, free after it, and never-seen
	// codes are free.
	if q, err := svc.codeQuarantined(ctx, testPool, a.UserCode, now); err != nil || !q {
		t.Fatalf("codeQuarantined(%q, inside window) = %v, %v, want true, nil", a.UserCode, q, err)
	}
	if q, err := svc.codeQuarantined(ctx, testPool, a.UserCode, quarantinedUntil.Add(time.Second)); err != nil || q {
		t.Fatalf("codeQuarantined(%q, after cooldown) = %v, %v, want false, nil", a.UserCode, q, err)
	}
	if q, err := svc.codeQuarantined(ctx, testPool, "42424242", now); err != nil || q {
		t.Fatalf("codeQuarantined(never issued) = %v, %v, want false, nil", q, err)
	}

	// A Start during the quarantine issues a NEW code and leaves the
	// quarantined row untouched (no separate quarantine table to corrupt).
	b := startPairingForTest(t, svc, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	if b.UserCode == a.UserCode {
		t.Fatalf("Start re-issued the quarantined code %q", b.UserCode)
	}
	var status string
	var qUntil *time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, code_quarantined_until FROM device_pairings WHERE pairing_id = $1`, a.PairingID).
		Scan(&status, &qUntil); err != nil {
		t.Fatalf("scan quarantined row: %v", err)
	}
	if status != "expired" || qUntil == nil || !qUntil.Equal(quarantinedUntil) {
		t.Fatalf("quarantined row = (status %q, until %v), want (expired, %v)", status, qUntil, quarantinedUntil)
	}

	// After the cooldown the code can be assigned again: the gate reports it
	// free (asserted above) and a Start at that time issues a new pending row.
	now = quarantinedUntil.Add(time.Second)
	c := startPairingForTest(t, svc, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	var cStatus string
	if err := testPool.QueryRow(ctx,
		`SELECT status FROM device_pairings WHERE pairing_id = $1`, c.PairingID).Scan(&cStatus); err != nil {
		t.Fatalf("scan post-cooldown row: %v", err)
	}
	if cStatus != "pending" {
		t.Fatalf("post-cooldown pairing status = %q, want pending", cStatus)
	}
}

// TestPairingCancelSerializesOnCodeLock: Greptile PR #61 P2 / CodeRabbit PR
// #61. The quarantine race: a code that is still pending carries NO
// quarantine marker, so a Start gate check could pass and then insert INSIDE
// the quarantine window opened by a concurrent release (Approve/Cancel/
// expiry) between the check and the insert. Every release path now takes the
// code's advisory lock before its marker write, and Start's gate check +
// insert runs under the SAME lock. This test pins the release side: while a
// second session holds the code's advisory lock, the production Cancel must
// BLOCK (it writes nothing), and only after the lock is released may it
// complete the transition and fill the quarantine marker - which is exactly
// what Start's locked gate check then consults.
func TestPairingCancelSerializesOnCodeLock(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	// Hold the code's advisory lock on a second connection, as a concurrent
	// release path would while mid-transition.
	conn, err := testPool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()
	holder, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin holder tx: %v", err)
	}
	if _, err := holder.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, res.UserCode); err != nil {
		t.Fatalf("hold code lock: %v", err)
	}
	defer func() { _ = holder.Rollback(ctx) }() // no-op after the explicit rollback below

	// The production Cancel (valid TV poll secret) must block behind the lock.
	done := make(chan error, 1)
	go func() {
		done <- ts.pairing.Cancel(ctx, res.PairingID, res.PollSecret, uuid.Nil, false)
	}()
	select {
	case cerr := <-done:
		t.Fatalf("Cancel completed while the code lock was held: %v", cerr)
	case <-time.After(250 * time.Millisecond):
	}
	// The blocked Cancel wrote nothing: the row is still pending.
	var status string
	if err := testPool.QueryRow(ctx,
		`SELECT status FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&status); err != nil {
		t.Fatalf("scan pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("row status while the lock is held = %q, want pending", status)
	}

	// Release the lock: the Cancel proceeds and completes the transition.
	if err := holder.Rollback(ctx); err != nil {
		t.Fatalf("rollback holder tx: %v", err)
	}
	select {
	case cerr := <-done:
		if cerr != nil {
			t.Fatalf("Cancel after release: %v", cerr)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Cancel did not complete after the lock was released")
	}

	// The release filled the quarantine marker under the lock, and the gate
	// Start consults (under the same lock) reports the code quarantined.
	var qUntil *time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, code_quarantined_until FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&status, &qUntil); err != nil {
		t.Fatalf("scan released row: %v", err)
	}
	if status != "cancelled" {
		t.Fatalf("row status after release = %q, want cancelled", status)
	}
	if qUntil == nil || qUntil.Before(time.Now()) {
		t.Fatalf("code_quarantined_until = %v, want a future instant", qUntil)
	}
	q, err := ts.pairing.codeQuarantined(ctx, testPool, res.UserCode, time.Now())
	if err != nil || !q {
		t.Fatalf("codeQuarantined after cancel = %v, %v, want true, nil", q, err)
	}
}

// Two Starts cannot hold the same pending code. The service-level retry path
// (unique violation -> new code) cannot be forced deterministically with
// CSPRNG codes (collision probability ~1e-8 per attempt), so this test pins
// the invariant that actually guarantees it: the partial unique index on
// pending codes rejects a second pending row for the same code, and Start
// never issues a code that is already pending.
func TestPairingStartRejectsConcurrentSameCode(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	svc := newPairingServiceForTest(t, func() time.Time { return t0 })

	// A concurrent Start that got there first already holds this code.
	seededID := uuid.New()
	const seededCode = "99999999"
	mustExec(t, `INSERT INTO device_pairings
		(pairing_id, user_code, device_name, platform, status, expires_at, poll_secret_hash)
		VALUES ($1, $2, 'Rival TV', 'tizen', 'pending', $3, 'seedhash')`,
		seededID, seededCode, t0.Add(DefaultPairingTTL))
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_pairings WHERE pairing_id = $1`, seededID)
	})

	res := startPairingForTest(t, svc, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	if res.UserCode == seededCode {
		t.Fatalf("Start issued the already-pending code %q", res.UserCode)
	}

	// The invariant itself: a second PENDING row with the same code is
	// rejected (partial unique index from 0002).
	_, err := testPool.Exec(ctx, `INSERT INTO device_pairings
		(pairing_id, user_code, device_name, platform, status, expires_at, poll_secret_hash)
		VALUES ($1, $2, 'Third TV', 'tizen', 'pending', $3, 'seedhash2')`,
		uuid.New(), seededCode, t0.Add(DefaultPairingTTL))
	if err == nil {
		t.Fatal("second pending row with the same code = nil error, want unique violation")
	}
	var n int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_pairings WHERE user_code = $1 AND status = 'pending'`, seededCode).Scan(&n); err != nil {
		t.Fatalf("count pending rows for seeded code: %v", err)
	}
	if n != 1 {
		t.Fatalf("pending rows for seeded code = %d, want 1 (the rejected insert left nothing)", n)
	}
}

// ---- pairing HTTP: start (task 4.8) ----

// deletePairingRow registers cleanup of a pairing row created through the
// HTTP surface (the shared test DB outlives individual tests).
func deletePairingRow(t *testing.T, pairingID string) {
	t.Helper()
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_pairings WHERE pairing_id = $1`, pairingID)
	})
}

// TestPairingStartEndpoint is the happy path of POST /v1/pairing/start
// (tracker 4.8; ADR-021 contract): NO session (the TV has no credentials
// before pairing), 200 with the exact camelCase wire keys, a secret-free QR
// whose api= derives from the request origin (httptest is plain HTTP, so
// scheme http + r.Host), and a pending DB row storing the secret ONLY as its
// SHA-256 hash.
func TestPairingStartEndpoint(t *testing.T) {
	ts := newTestServer(t, 1000)
	ctx := context.Background()
	before := time.Now()

	resp := ts.post(t, "/v1/pairing/start", "", map[string]any{
		"deviceName": "Living Room TV",
		"platform":   "tizen",
		"appVersion": "4.1.0",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("start status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	body := readRespBody(t, resp)
	var res map[string]any
	if err := json.Unmarshal([]byte(body), &res); err != nil {
		t.Fatalf("decode start response: %v (body: %s)", err, body)
	}
	// Exact wire keys per the contract. A tagless struct would serialize as
	// "PairingID" etc. and fail here - the key set is pinned deliberately.
	for _, k := range []string{"pairingId", "userCode", "pollSecret", "expiresAt", "qrPayload"} {
		if _, ok := res[k]; !ok {
			t.Fatalf("response missing key %q (got %v)", k, res)
		}
	}
	if len(res) != 5 {
		t.Fatalf("response has %d keys, want exactly 5 (got %v)", len(res), res)
	}
	pairingID, _ := res["pairingId"].(string)
	userCode, _ := res["userCode"].(string)
	pollSecret, _ := res["pollSecret"].(string)
	qr, _ := res["qrPayload"].(string)
	deletePairingRow(t, pairingID)

	if _, err := uuid.Parse(pairingID); err != nil {
		t.Fatalf("pairingId %q is not a uuid: %v", pairingID, err)
	}
	if len(userCode) != 8 {
		t.Fatalf("userCode = %q, want 8 chars", userCode)
	}
	for _, c := range userCode {
		if c < '0' || c > '9' {
			t.Fatalf("userCode %q contains non-digit %q", userCode, c)
		}
	}
	if len(pollSecret) != 64 || !isHex(pollSecret) {
		t.Fatalf("pollSecret = %q, want 64 hex chars", pollSecret)
	}

	// expiresAt ≈ now + TTL (the test server runs the real clock).
	expStr, _ := res["expiresAt"].(string)
	exp, err := time.Parse(time.RFC3339Nano, expStr)
	if err != nil {
		t.Fatalf("expiresAt %q is not RFC3339: %v", expStr, err)
	}
	if exp.Before(before.Add(DefaultPairingTTL-time.Minute)) ||
		exp.After(time.Now().Add(DefaultPairingTTL+time.Minute)) {
		t.Fatalf("expiresAt = %v, want ≈ %v (now + TTL)", exp, before.Add(DefaultPairingTTL))
	}

	// QR payload: exact contract shape; api= is the request origin (no
	// forwarded-header trust - the handler derives scheme from r.TLS and
	// host from r.Host, which for the plain-HTTP httptest server equals
	// ts.srv.URL). The secret must NOT appear in it.
	wantQR := fmt.Sprintf("omp://pair?v=1&id=%s&code=%s&api=%s",
		pairingID, userCode, ts.srv.URL)
	if qr != wantQR {
		t.Fatalf("qrPayload = %q, want %q", qr, wantQR)
	}
	if strings.Contains(qr, pollSecret) {
		t.Fatal("qrPayload leaks the poll secret")
	}

	// The stored row: pending, unbound, secret only as its SHA-256 hash.
	var (
		status     string
		accountID  *uuid.UUID
		profileID  *uuid.UUID
		expiresAt  time.Time
		secretHash string
		deviceName string
		platform   string
		appVersion *string
	)
	err = testPool.QueryRow(ctx, `
		SELECT status, account_id, profile_id, expires_at, poll_secret_hash,
		       device_name, platform, app_version
		FROM device_pairings WHERE pairing_id = $1`, pairingID).Scan(
		&status, &accountID, &profileID, &expiresAt, &secretHash,
		&deviceName, &platform, &appVersion)
	if err != nil {
		t.Fatalf("scan pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("status = %q, want pending", status)
	}
	if accountID != nil || profileID != nil {
		t.Fatalf("start bound account=%v profile=%v, want both NULL", accountID, profileID)
	}
	// timestamptz stores microseconds; the response carries the service's
	// nanosecond clock - compare within 1ms.
	if d := expiresAt.Sub(exp); d > time.Millisecond || d < -time.Millisecond {
		t.Fatalf("expires_at = %v, want the response expiresAt %v (±1ms)", expiresAt, exp)
	}
	sum := sha256.Sum256([]byte(pollSecret))
	if want := hex.EncodeToString(sum[:]); secretHash != want {
		t.Fatalf("poll_secret_hash = %q, want SHA-256 hex of the secret", secretHash)
	}
	if deviceName != "Living Room TV" || platform != "tizen" || appVersion == nil || *appVersion != "4.1.0" {
		t.Fatalf("row device_name=%q platform=%q app_version=%v, want Living Room TV / tizen / 4.1.0",
			deviceName, platform, appVersion)
	}
	// Start creates no device/token side effects (approve owns those).
	var n int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_pairings WHERE pairing_id = $1 AND device_token_id IS NOT NULL`,
		pairingID).Scan(&n); err != nil {
		t.Fatalf("count token bindings: %v", err)
	}
	if n != 0 {
		t.Fatal("pairing row carries device_token_id at start, want NULL")
	}
}

// TestPairingStartInvalidBody: deviceName and platform are REQUIRED (the row
// stores them NOT NULL and the phone's preview shows them to the user); a
// null body must not pass the pointer decode; trailing bytes are rejected
// (push-body discipline, approve parity).
func TestPairingStartInvalidBody(t *testing.T) {
	ts := newTestServer(t, 1000)
	cases := []struct {
		name string
		body any
	}{
		{"missing deviceName", map[string]any{"platform": "tizen"}},
		{"missing platform", map[string]any{"deviceName": "TV One"}},
		{"empty deviceName", map[string]any{"deviceName": "", "platform": "tizen"}},
		{"empty platform", map[string]any{"deviceName": "TV One", "platform": ""}},
		{"null body", nil},
	}
	for _, c := range cases {
		resp := ts.post(t, "/v1/pairing/start", "", c.body)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400 (body: %s)", c.name, resp.StatusCode, readRespBody(t, resp))
		}
		var res map[string]string
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &res); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		if res["error"] != "invalid_body" {
			t.Fatalf("%s: error code = %q, want invalid_body", c.name, res["error"])
		}
		resp.Body.Close()
	}

	// Trailing object after a valid body: rejected with 400. Fresh server:
	// the limiter counts REQUESTS, not outcomes (see the approve rate-limit
	// test), and the table above already spent the 5/min/IP budget.
	ts2 := newTestServer(t, 1000)
	req, err := http.NewRequest(http.MethodPost, ts2.srv.URL+"/v1/pairing/start",
		strings.NewReader(`{"deviceName":"TV One","platform":"tizen"} {}`))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("trailing object: status = %d, want 400 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
}

// TestPairingStartRateLimited: 5 starts/min per IP (plan Global Constraints;
// owner decision 2026-12-18: key = RemoteAddr, XFF not trusted). The first
// five succeed; the sixth from the same IP is 429 + Retry-After.
func TestPairingStartRateLimited(t *testing.T) {
	ts := newTestServer(t, 1000)
	for i := 0; i < 5; i++ {
		resp := ts.post(t, "/v1/pairing/start", "", map[string]any{
			"deviceName": fmt.Sprintf("TV %d", i),
			"platform":   "tizen",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("request %d status = %d, want 200 (body: %s)", i+1, resp.StatusCode, readRespBody(t, resp))
		}
		var res map[string]any
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &res); err != nil {
			t.Fatalf("decode: %v", err)
		}
		id, _ := res["pairingId"].(string)
		deletePairingRow(t, id)
	}
	resp := ts.post(t, "/v1/pairing/start", "", map[string]any{
		"deviceName": "TV 5",
		"platform":   "tizen",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("6th start status = %d, want 429 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After header")
	}
}

// TestPairingPollCancelRateLimited: Greptile PR #61 - the unauthenticated
// poll/cancel surface had no budget while start/preview/approve did. Both now
// carry the same 5/min/IP limiter as start (owner decision H, 2026-12-18:
// key = RemoteAddr, XFF not trusted). The first five succeed; the sixth from
// the same IP is 429 + Retry-After. Repeated cancels of the SAME pairing are
// fine: the 2nd..5th answer 409 (not pending) but still consume budget.
func TestPairingPollCancelRateLimited(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	for i := 0; i < 5; i++ {
		resp := ts.getPairing(t, res.PairingID, res.PollSecret)
		// Read + close the body once per iteration (CodeRabbit PR #61
		// additional comment): the success path used to leave every
		// response body open; the saved body still feeds the failure
		// message below.
		body := readRespBody(t, resp)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("poll %d status = %d, want 200 (body: %s)", i+1, resp.StatusCode, body)
		}
	}
	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("6th poll status = %d, want 429 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("poll 429 without Retry-After header")
	}

	for i := 0; i < 5; i++ {
		cresp := ts.cancelPairing(t, res.PairingID, res.PollSecret, "")
		if cresp.StatusCode == http.StatusTooManyRequests {
			t.Fatalf("cancel %d hit 429 early", i+1)
		}
		cresp.Body.Close()
	}
	cresp := ts.cancelPairing(t, res.PairingID, res.PollSecret, "")
	defer cresp.Body.Close()
	if cresp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("6th cancel status = %d, want 429 (body: %s)", cresp.StatusCode, readRespBody(t, cresp))
	}
	if cresp.Header.Get("Retry-After") == "" {
		t.Fatal("cancel 429 without Retry-After header")
	}
}

// ---- pairing service: Poll + secret gate + grace (task 4.8) ----

// getPairing issues GET /v1/pairing/{pairingId} with the optional
// X-Pairing-Secret header (no session: the pairing surface is unauthenticated,
// the poll secret IS the credential).
func (ts *testServer) getPairing(t *testing.T, pairingID, secret string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ts.srv.URL+"/v1/pairing/"+pairingID, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if secret != "" {
		req.Header.Set("X-Pairing-Secret", secret)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

func readRespBody(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	buf, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return string(buf)
}

// seedApprovedPairing turns a pending pairing into an approved one with
// DIRECT SQL (devices + device_tokens + pairing update), so the poll tests do
// not depend on task 5's Approve. The device token is encrypted with the
// service's key exactly like Approve will (task 5). Returns the plaintext
// token and the bound account/profile.
func seedApprovedPairing(t *testing.T, svc *PairingService, res StartResult, approvedAt time.Time) (token string, accountID, profileID uuid.UUID) {
	t.Helper()
	accountID, profileID = newUUID(), newUUID()
	deviceID, tokenID := newUUID(), newUUID()
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		t.Fatalf("rand token: %v", err)
	}
	token = hex.EncodeToString(tokenBytes)
	sealed, err := encryptDeviceToken(svc.tokenKey, []byte(token))
	if err != nil {
		t.Fatalf("encrypt token: %v", err)
	}
	sum := sha256.Sum256([]byte(token))
	mustExec(t, `INSERT INTO devices (id, account_id, name, platform) VALUES ($1, $2, 'Living Room TV', 'tizen')`, deviceID, accountID)
	mustExec(t, `INSERT INTO device_tokens (id, device_id, token_hash, token_enc, status) VALUES ($1, $2, $3, $4, 'active')`,
		tokenID, deviceID, hex.EncodeToString(sum[:]), sealed)
	mustExec(t, `UPDATE device_pairings
		SET status = 'approved', account_id = $2, profile_id = $3, source_url = $4, approved_at = $5, device_token_id = $6
		WHERE pairing_id = $1`,
		res.PairingID, accountID, profileID, "http://192.168.1.5:8090", approvedAt, tokenID)
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_pairings WHERE pairing_id = $1`, res.PairingID)
		mustExec(t, `DELETE FROM device_tokens WHERE id = $1`, tokenID)
		mustExec(t, `DELETE FROM devices WHERE id = $1`, deviceID)
	})
	return token, accountID, profileID
}

// A valid poll secret returns the pending status with an empty token.
func TestPairingPollPending(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &pr); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if pr.Status != "pending" {
		t.Fatalf("status = %q, want pending", pr.Status)
	}
	if pr.DeviceToken != "" || pr.AccountID != "" || pr.ProfileID != "" || pr.SourceURL != "" {
		t.Fatalf("pending poll carries data: %+v, want all empty", pr)
	}
}

// No secret header -> 404 pairing_not_found (the poll secret is the only
// credential on this surface).
func TestPairingPollNoSecret404(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	resp := ts.getPairing(t, res.PairingID, "")
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"pairing_not_found\"}\n" {
		t.Fatalf("body = %q, want the pairing_not_found error", body)
	}
}

// A wrong secret and an unknown pairing id are INDISTINGUISHABLE (same status
// and same body): the gate must not leak whether the pairing exists (CWE-287
// family, spec pairing rule).
func TestPairingPollWrongSecret404(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	wrong := ts.getPairing(t, res.PairingID, strings.Repeat("ab", 32))
	unknown := ts.getPairing(t, uuid.NewString(), strings.Repeat("ab", 32))
	wrongBody, unknownBody := readRespBody(t, wrong), readRespBody(t, unknown)
	if wrong.StatusCode != http.StatusNotFound || unknown.StatusCode != http.StatusNotFound {
		t.Fatalf("status wrong=%d unknown=%d, want both 404", wrong.StatusCode, unknown.StatusCode)
	}
	if wrongBody != unknownBody {
		t.Fatalf("bodies differ (existence leaked): wrong=%q unknown=%q", wrongBody, unknownBody)
	}
	if !strings.Contains(wrongBody, "pairing_not_found") {
		t.Fatalf("body = %q, want pairing_not_found", wrongBody)
	}
	// The wrong-secret response must not carry any pairing data.
	if strings.Contains(wrongBody, res.PairingID) || strings.Contains(wrongBody, res.UserCode) {
		t.Fatalf("wrong-secret body leaks pairing data: %q", wrongBody)
	}
}

// An approved pairing within the grace window delivers the device token
// (decrypted from token_enc) plus the bound account/profile/sourceUrl, and the
// delivery is IDEMPOTENT: a second poll returns the SAME token and creates no
// new device_tokens row.
func TestPairingPollApprovedIdempotentToken(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	token, accountID, profileID := seedApprovedPairing(t, ts.pairing, res, time.Now())

	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &pr); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if pr.Status != "approved" {
		t.Fatalf("status = %q, want approved", pr.Status)
	}
	if pr.DeviceToken != token {
		t.Fatalf("deviceToken = %q, want the seeded token %q", pr.DeviceToken, token)
	}
	if pr.AccountID != accountID.String() || pr.ProfileID != profileID.String() {
		t.Fatalf("account/profile = %q/%q, want %q/%q", pr.AccountID, pr.ProfileID, accountID, profileID)
	}
	if pr.SourceURL != "http://192.168.1.5:8090" {
		t.Fatalf("sourceUrl = %q, want the seeded value", pr.SourceURL)
	}

	// Exactly one device token backs this pairing.
	var tokenRows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM device_tokens WHERE id = (SELECT device_token_id FROM device_pairings WHERE pairing_id = $1)`,
		res.PairingID).Scan(&tokenRows); err != nil {
		t.Fatalf("count device tokens: %v", err)
	}
	if tokenRows != 1 {
		t.Fatalf("device_tokens rows = %d, want 1", tokenRows)
	}

	// Second poll within grace: SAME token, still one row.
	resp2 := ts.getPairing(t, res.PairingID, res.PollSecret)
	var pr2 PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &pr2); err != nil {
		t.Fatalf("decode second poll: %v", err)
	}
	if pr2.DeviceToken != token {
		t.Fatalf("second poll deviceToken = %q, want the SAME token %q", pr2.DeviceToken, token)
	}
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM device_tokens WHERE id = (SELECT device_token_id FROM device_pairings WHERE pairing_id = $1)`,
		res.PairingID).Scan(&tokenRows); err != nil {
		t.Fatalf("count device tokens (second poll): %v", err)
	}
	if tokenRows != 1 {
		t.Fatalf("device_tokens rows after second poll = %d, want 1 (no new token)", tokenRows)
	}
}

// TestPairingPollNoStoreHeader: CodeRabbit PR #61 wave-4 Minor. The approved
// poll response carries the bearer deviceToken; a shared cache keyed by URL
// must never store it. no-store is set on EVERY poll outcome - both the
// pending and the token-bearing approved responses are checked here (error
// outcomes share the same handler-level header). start/approve are POST
// (not cacheable per RFC 9111), so poll is the only GET surface that needs it.
func TestPairingPollNoStoreHeader(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	body := readRespBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pending poll status = %d (body: %s)", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("pending poll Cache-Control = %q, want no-store", got)
	}

	seedApprovedPairing(t, ts.pairing, res, time.Now())
	resp2 := ts.getPairing(t, res.PairingID, res.PollSecret)
	body2 := readRespBody(t, resp2)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("approved poll status = %d (body: %s)", resp2.StatusCode, body2)
	}
	if got := resp2.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("approved poll Cache-Control = %q, want no-store", got)
	}
}

// Past the grace window (approved_at + 60s) the approved pairing is gone:
// 404, indistinguishable from unknown.
func TestPairingPollAfterGrace404(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	seedApprovedPairing(t, ts.pairing, res, time.Now().Add(-61*time.Second))

	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (grace expired)", resp.StatusCode)
	}
	if body := readRespBody(t, resp); !strings.Contains(body, "pairing_not_found") {
		t.Fatalf("body = %q, want pairing_not_found", body)
	}
}

// A pending pairing whose expires_at has passed transitions to expired on
// poll: status=expired, empty token, and the code enters quarantine
// (code_quarantined_until set). A RETRY with the same valid secret keeps
// answering {expired} (CodeRabbit PR #61 Minor): the stored status does not
// fall through to 404, and the quarantine marker is not re-stamped.
func TestPairingPollExpired(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	// Backdate the expiry so the real-clock service sees it as past.
	mustExec(t, `UPDATE device_pairings SET expires_at = $2 WHERE pairing_id = $1`,
		res.PairingID, time.Now().Add(-time.Second))

	resp := ts.getPairing(t, res.PairingID, res.PollSecret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &pr); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if pr.Status != "expired" {
		t.Fatalf("status = %q, want expired", pr.Status)
	}
	if pr.DeviceToken != "" {
		t.Fatalf("expired poll carries a token: %q", pr.DeviceToken)
	}
	var status string
	var qUntil *time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT status, code_quarantined_until FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&status, &qUntil); err != nil {
		t.Fatalf("scan pairing row: %v", err)
	}
	if status != "expired" {
		t.Fatalf("row status = %q, want expired", status)
	}
	if qUntil == nil || qUntil.Before(time.Now()) {
		t.Fatalf("code_quarantined_until = %v, want a future instant (quarantine set)", qUntil)
	}

	// Retry with the SAME valid secret after the stored transition: the
	// "expired" case answers the bare status (the old switch fell through
	// to 404 pairing_not_found), and the quarantine marker stays put.
	resp2 := ts.getPairing(t, res.PairingID, res.PollSecret)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("retry poll status = %d, want 200 (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	var pr2 PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &pr2); err != nil {
		t.Fatalf("decode retry: %v", err)
	}
	if pr2.Status != "expired" {
		t.Fatalf("retry poll status = %q, want expired", pr2.Status)
	}
	var qUntil2 *time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT code_quarantined_until FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&qUntil2); err != nil {
		t.Fatalf("scan quarantine after retry: %v", err)
	}
	if qUntil2 == nil || !qUntil2.Equal(*qUntil) {
		t.Fatalf("retry re-stamped quarantine: code_quarantined_until %v -> %v", qUntil, qUntil2)
	}
}

// TestPairingPollExpiryLostRace: CodeRabbit PR #61 Minor (fix E). The expiry
// transition is guarded (status = 'pending') and serialized by the code's
// advisory lock. When a concurrent Approve/Cancel/expiry wins the race, the
// guarded update affects 0 rows - the poll must NOT report "expired" then,
// it must re-read and report the winner. This test pins both halves:
// expirePending returns false on a row that is no longer pending, and the
// re-read resolution reports the winner (cancelled as-is; approved within
// grace as the token delivery).
func TestPairingPollExpiryLostRace(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)

	// Variant 1: a concurrent Cancel wins - the row is cancelled.
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	mustExec(t, `UPDATE device_pairings SET expires_at = $2 WHERE pairing_id = $1`,
		res.PairingID, time.Now().Add(-time.Second))
	// Simulate the winner: the Cancel transition lands first.
	mustExec(t, `UPDATE device_pairings SET status = 'cancelled', code_quarantined_until = $2 WHERE pairing_id = $1`,
		res.PairingID, time.Now().Add(DefaultPairingQuarantine))

	won, err := ts.pairing.expirePending(ctx, res.PairingID, res.UserCode)
	if err != nil {
		t.Fatalf("expirePending on a cancelled row: %v", err)
	}
	if won {
		t.Fatal("expirePending won the race on a cancelled row, want false (0 rows)")
	}
	got, err := ts.pairing.resolvePollRow(ctx, res.PairingID)
	if err != nil {
		t.Fatalf("resolvePollRow: %v", err)
	}
	if got.Status != "cancelled" {
		t.Fatalf("re-read resolution = %+v, want cancelled (the winner)", got)
	}

	// Variant 2: a concurrent Approve wins within the grace window - the
	// re-read resolution delivers the token, not "expired".
	res2 := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV Two", Platform: "tizen", APIHost: "https://api.omp.example"})
	mustExec(t, `UPDATE device_pairings SET expires_at = $2 WHERE pairing_id = $1`,
		res2.PairingID, time.Now().Add(-time.Second))
	approvedAt := time.Now().Add(-time.Second)
	token, _, _ := seedApprovedPairing(t, ts.pairing, res2, approvedAt)

	won2, err := ts.pairing.expirePending(ctx, res2.PairingID, res2.UserCode)
	if err != nil {
		t.Fatalf("expirePending on an approved row: %v", err)
	}
	if won2 {
		t.Fatal("expirePending won the race on an approved row, want false (0 rows)")
	}
	got2, err := ts.pairing.resolvePollRow(ctx, res2.PairingID)
	if err != nil {
		t.Fatalf("resolvePollRow approved: %v", err)
	}
	if got2.Status != "approved" || got2.DeviceToken != token {
		t.Fatalf("re-read resolution = %+v, want approved with the delivered token", got2)
	}
}

// TestResolvePollRowFreshClockGrace: CodeRabbit PR #61 wave-3 Minor (fix C).
// resolvePollRow samples the clock AFTER the re-read, so the grace window is
// measured from the resolution's OWN clock: a resolution that ran long (its
// caller waited for the advisory lock) must not deliver the token for an
// approve whose grace window elapsed in the meantime.
func TestResolvePollRowFreshClockGrace(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	var fakeNow time.Time
	ts.pairing.now = func() time.Time { return fakeNow }

	// The approve "happens" at fakeNow: within grace the re-read delivers.
	fakeNow = time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	token, _, _ := seedApprovedPairing(t, ts.pairing, res, fakeNow)
	got, err := ts.pairing.resolvePollRow(ctx, res.PairingID)
	if err != nil {
		t.Fatalf("resolvePollRow within grace: %v", err)
	}
	if got.Status != "approved" || got.DeviceToken != token {
		t.Fatalf("resolvePollRow within grace = %+v, want approved with the delivered token", got)
	}

	// The clock advances PAST the grace window before the re-read: the fresh
	// sample inside resolvePollRow must reject, not a caller-side stale one.
	fakeNow = fakeNow.Add(DefaultPairingGrace + time.Second)
	if _, err := ts.pairing.resolvePollRow(ctx, res.PairingID); !errors.Is(err, errPairingNotFound) {
		t.Fatalf("resolvePollRow past grace = %v, want errPairingNotFound", err)
	}
}

// Pairing state lives ONLY in PostgreSQL: a fresh PairingService over the same
// pool (a server restart) accepts the same poll secret and reports the same
// pending status.
func TestPairingStateSurvivesRestart(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	svc1 := newPairingServiceForTest(t, func() time.Time { return t0 })
	res := startPairingForTest(t, svc1, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	r1, err := svc1.Poll(ctx, res.PairingID, res.PollSecret)
	if err != nil || r1.Status != "pending" {
		t.Fatalf("poll before restart = (%+v, %v), want pending", r1, err)
	}

	// "Restart": a brand-new service instance over the same pool.
	svc2, err := NewPairingService(testPool, bytes.Repeat([]byte{0xAB}, 32), func() time.Time { return t0 })
	if err != nil {
		t.Fatalf("NewPairingService after restart: %v", err)
	}
	r2, err := svc2.Poll(ctx, res.PairingID, res.PollSecret)
	if err != nil {
		t.Fatalf("poll after restart: %v", err)
	}
	if r2.Status != "pending" {
		t.Fatalf("status after restart = %q, want pending (state must survive in PG)", r2.Status)
	}
	// A wrong secret still fails after the restart (the hash is in the DB).
	if _, err := svc2.Poll(ctx, res.PairingID, strings.Repeat("cd", 32)); !errors.Is(err, errPairingNotFound) {
		t.Fatalf("wrong secret after restart = %v, want errPairingNotFound", err)
	}
}

// ---- pairing service: Preview + Approve (task 4.8) ----

// seedPairingProfile inserts a live profile owned by account and registers
// its cleanup. The profile name embeds the id: the (account, lower(name))
// unique index (0002) must never collide across tests sharing the DB.
func seedPairingProfile(t *testing.T, account uuid.UUID) uuid.UUID {
	t.Helper()
	profile := newUUID()
	mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, seq) VALUES ($1, $2, $3, 'adult', 1)`,
		account, profile, "Pairing Profile "+profile.String())
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM profiles WHERE profile_id = $1`, profile)
	})
	return profile
}

// approveCleanup removes everything an approve created, in FK-safe order
// (pairing first: it references device_tokens; device_tokens reference
// devices). Registered AFTER startPairingForTest's cleanup so it runs FIRST
// (LIFO); the pairing delete is idempotent for the later cleanup run.
func approveCleanup(t *testing.T, pairingID string, deviceIDs ...string) {
	t.Helper()
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_pairings WHERE pairing_id = $1`, pairingID)
		for _, id := range deviceIDs {
			mustExec(t, `DELETE FROM device_tokens WHERE device_id = $1`, id)
			mustExec(t, `DELETE FROM devices WHERE id = $1`, id)
		}
	})
}

// decodeRejected reads a preview rejected body: {"status":"rejected","code":...}.
func decodeRejected(t *testing.T, body string) (status, code string) {
	t.Helper()
	var r struct {
		Status string `json:"status"`
		Code   string `json:"code"`
	}
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatalf("decode rejected body %q: %v", body, err)
	}
	return r.Status, r.Code
}

func TestPairingPreviewPending(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", AppVersion: "1.2.3",
		APIHost: "https://api.omp.example",
	})

	// By userCode: the display data, nothing else.
	resp := ts.get(t, "/v1/pairing/preview?userCode="+res.UserCode, token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	body := readRespBody(t, resp)
	var pr map[string]any
	if err := json.Unmarshal([]byte(body), &pr); err != nil {
		t.Fatalf("decode: %v", err)
	}
	// Exact key set (spec preview response): no secrets, no userCode echo.
	if len(pr) != 5 {
		t.Fatalf("preview keys = %v, want exactly pairingId/deviceName/platform/appVersion/expiresAt", pr)
	}
	if pr["pairingId"] != res.PairingID || pr["deviceName"] != "TV One" ||
		pr["platform"] != "tizen" || pr["appVersion"] != "1.2.3" {
		t.Fatalf("preview data = %v, want the pending pairing's display data", pr)
	}
	if _, err := time.Parse(time.RFC3339, pr["expiresAt"].(string)); err != nil {
		t.Fatalf("expiresAt %v is not RFC3339: %v", pr["expiresAt"], err)
	}
	if strings.Contains(body, res.PollSecret) || strings.Contains(body, "pollSecret") {
		t.Fatalf("preview leaks the poll secret: %q", body)
	}

	// By pairingId: the same data.
	resp2 := ts.get(t, "/v1/pairing/preview?pairingId="+res.PairingID, token)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("preview by pairingId status = %d, want 200", resp2.StatusCode)
	}
	var pr2 map[string]any
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &pr2); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if pr2["pairingId"] != res.PairingID || pr2["deviceName"] != "TV One" {
		t.Fatalf("preview by pairingId = %v, want the same pairing", pr2)
	}

	// Unknown code -> 200 rejected pairing_code_invalid (no existence leak
	// beyond the code itself; the surface is session-gated anyway).
	mustExec(t, `DELETE FROM device_pairings WHERE user_code = '11111111' AND status = 'pending'`)
	resp3 := ts.get(t, "/v1/pairing/preview?userCode=11111111", token)
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("unknown code status = %d, want 200 rejected", resp3.StatusCode)
	}
	if st, code := decodeRejected(t, readRespBody(t, resp3)); st != "rejected" || code != "pairing_code_invalid" {
		t.Fatalf("unknown code = (%q,%q), want (rejected,pairing_code_invalid)", st, code)
	}

	// Expired pending code -> rejected pairing_code_invalid.
	res2 := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV Two", Platform: "webos", APIHost: "https://api.omp.example"})
	mustExec(t, `UPDATE device_pairings SET expires_at = $2 WHERE pairing_id = $1`,
		res2.PairingID, time.Now().Add(-time.Second))
	resp4 := ts.get(t, "/v1/pairing/preview?userCode="+res2.UserCode, token)
	if st, code := decodeRejected(t, readRespBody(t, resp4)); resp4.StatusCode != http.StatusOK || st != "rejected" || code != "pairing_code_invalid" {
		t.Fatalf("expired code = (%d,%q,%q), want (200,rejected,pairing_code_invalid)", resp4.StatusCode, st, code)
	}

	// No lookup parameter -> 400 (request shape, not a pairing error).
	resp5 := ts.get(t, "/v1/pairing/preview", token)
	if resp5.StatusCode != http.StatusBadRequest {
		t.Fatalf("no-params status = %d, want 400", resp5.StatusCode)
	}

	// A device token (any non-session bearer) is NOT valid here: 401 (the
	// scope gate; the real device-token auth lands in task 7).
	resp6 := ts.get(t, "/v1/pairing/preview?userCode="+res.UserCode, strings.Repeat("ab", 32))
	if resp6.StatusCode != http.StatusUnauthorized {
		t.Fatalf("device-token preview status = %d, want 401", resp6.StatusCode)
	}
}

// TestPairingPreviewMalformedPairingID: CodeRabbit PR #61 Minor (fix F). A
// malformed pairingId must answer the SAME 200 rejected pairing_code_invalid
// as an unknown one - left unparsed, the raw string would reach the uuid
// column as a PostgreSQL cast error (a 500-class response that
// differentiates the malformed case).
func TestPairingPreviewMalformedPairingID(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	token := ts.token(t, account)

	resp := ts.get(t, "/v1/pairing/preview?pairingId=not-a-uuid", token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("malformed pairingId status = %d, want 200 rejected (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if st, code := decodeRejected(t, readRespBody(t, resp)); st != "rejected" || code != "pairing_code_invalid" {
		t.Fatalf("malformed pairingId = (%q,%q), want (rejected,pairing_code_invalid)", st, code)
	}

	// CodeRabbit PR #61 wave-3 Minor (fix D): a pairingId in an ALTERNATE but
	// valid UUID spelling parses in Go while PostgreSQL's uuid input rejects
	// the raw string - binding the raw value would 500 on exactly those. The
	// PARSED uuid binds, so every spelling resolves the same pending pairing.
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	for _, spelling := range []string{
		"urn:uuid:" + res.PairingID,
		strings.ReplaceAll(res.PairingID, "-", ""),
	} {
		resp2 := ts.get(t, "/v1/pairing/preview?pairingId="+spelling, token)
		if resp2.StatusCode != http.StatusOK {
			t.Fatalf("preview %q status = %d, want 200 (body: %s)", spelling, resp2.StatusCode, readRespBody(t, resp2))
		}
		var pr map[string]any
		if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &pr); err != nil {
			t.Fatalf("decode preview %q: %v", spelling, err)
		}
		if pr["pairingId"] != res.PairingID {
			t.Fatalf("preview %q = %v, want the pairing's canonical id %q", spelling, pr["pairingId"], res.PairingID)
		}
	}
}

func TestPairingApproveHappyPath(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
		"sourceUrl": "http://192.168.1.5:8090",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var ar struct {
		Status   string `json:"status"`
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &ar); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if ar.Status != "approved" || ar.DeviceID == "" {
		t.Fatalf("approve result = %+v, want approved with a deviceId", ar)
	}
	approveCleanup(t, res.PairingID, ar.DeviceID)
	ctx := context.Background()

	// devices row: account from the session, name/platform from the pairing,
	// profile_id bound server-side (owner decision п.6).
	var dAccount, dProfile uuid.UUID
	var dName, dPlatform string
	if err := testPool.QueryRow(ctx,
		`SELECT account_id, name, platform, profile_id FROM devices WHERE id = $1`, ar.DeviceID).
		Scan(&dAccount, &dName, &dPlatform, &dProfile); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if dAccount != account || dName != "TV One" || dPlatform != "tizen" || dProfile != profile {
		t.Fatalf("devices row = %v/%q/%q/%v, want %v/TV One/tizen/%v", dAccount, dName, dPlatform, dProfile, account, profile)
	}

	// device_tokens row: active, hash over the plaintext hex string, enc sealed.
	var tokenID uuid.UUID
	var tokenHash string
	var tokenEnc []byte
	var tStatus string
	if err := testPool.QueryRow(ctx,
		`SELECT id, token_hash, token_enc, status FROM device_tokens WHERE device_id = $1`, ar.DeviceID).
		Scan(&tokenID, &tokenHash, &tokenEnc, &tStatus); err != nil {
		t.Fatalf("device_tokens row: %v", err)
	}
	if tStatus != "active" || tokenEnc == nil {
		t.Fatalf("token status/enc = %q/%v, want active/NOT NULL", tStatus, tokenEnc)
	}
	if len(tokenHash) != 64 {
		t.Fatalf("token_hash = %q, want 64-char hex", tokenHash)
	}
	plain, err := decryptDeviceToken(ts.pairing.tokenKey, tokenEnc)
	if err != nil {
		t.Fatalf("decrypt stored token: %v", err)
	}
	if sum := sha256.Sum256(plain); hex.EncodeToString(sum[:]) != tokenHash {
		t.Fatal("token_hash != sha256(decrypted plaintext): hash derivation broken")
	}
	if string(plain) == tokenHash {
		t.Fatal("token_hash equals the plaintext token")
	}

	// device_pairings row: fully bound, code quarantined.
	var (
		pStatus                      string
		pAccount, pProfile, pTokenID uuid.UUID
		pSourceURL                   *string
		pApprovedAt, pQuarantined    *time.Time
	)
	if err := testPool.QueryRow(ctx, `
		SELECT status, account_id, profile_id, source_url, approved_at, device_token_id, code_quarantined_until
		FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&pStatus, &pAccount, &pProfile, &pSourceURL, &pApprovedAt, &pTokenID, &pQuarantined); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if pStatus != "approved" || pAccount != account || pProfile != profile || pTokenID != tokenID {
		t.Fatalf("pairing row = %q/%v/%v/%v, want approved/%v/%v/%v", pStatus, pAccount, pProfile, pTokenID, account, profile, tokenID)
	}
	if pSourceURL == nil || *pSourceURL != "http://192.168.1.5:8090" {
		t.Fatalf("pairing source_url = %v, want the approved value", pSourceURL)
	}
	if pApprovedAt == nil {
		t.Fatal("pairing approved_at is NULL")
	}
	if pQuarantined == nil || pQuarantined.Before(time.Now()) {
		t.Fatalf("code_quarantined_until = %v, want a future instant", pQuarantined)
	}

	// End-to-end: the TV's poll now delivers the very same token.
	presp := ts.getPairing(t, res.PairingID, res.PollSecret)
	if presp.StatusCode != http.StatusOK {
		t.Fatalf("post-approve poll status = %d, want 200", presp.StatusCode)
	}
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, presp)), &pr); err != nil {
		t.Fatalf("decode poll: %v", err)
	}
	if pr.Status != "approved" || pr.DeviceToken != string(plain) {
		t.Fatalf("post-approve poll = %+v, want approved with the stored token", pr)
	}
}

// TestPairingApproveTransitionTimestampsFresh: CodeRabbit PR #61 Minor
// (fix G). approved_at / code_quarantined_until must be sampled at the
// moment the row actually leaves 'pending', NOT at the TTL check earlier in
// the request: a slow approve must not shorten the grace window or the
// quarantine cooldown by the duration of the checks. The fake clock advances
// 30 s per s.now() call, so the TTL check samples T0+30 s and the transition
// samples T0+60 s; the old code wrote the TTL-check instant and fails this
// test.
func TestPairingApproveTransitionTimestampsFresh(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	base := time.Now()
	calls := 0
	ts.pairing.now = func() time.Time {
		calls++
		return base.Add(time.Duration(calls) * 30 * time.Second)
	}

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var ar struct {
		Status   string `json:"status"`
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &ar); err != nil {
		t.Fatalf("decode: %v", err)
	}
	approveCleanup(t, res.PairingID, ar.DeviceID)

	var pApprovedAt, pQuarantined *time.Time
	if err := testPool.QueryRow(context.Background(), `
		SELECT approved_at, code_quarantined_until
		FROM device_pairings WHERE pairing_id = $1`, res.PairingID).
		Scan(&pApprovedAt, &pQuarantined); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if pApprovedAt == nil || pQuarantined == nil {
		t.Fatalf("approved_at/quarantine = %v/%v, want both set", pApprovedAt, pQuarantined)
	}
	// The transition timestamp must be strictly later than the TTL-check
	// sample (the first s.now() call of the request): the old code reused
	// that earlier instant for approved_at.
	if !pApprovedAt.After(base.Add(30 * time.Second)) {
		t.Fatalf("approved_at = %v, want a FRESH transition sample after %v (the TTL-check instant)",
			pApprovedAt, base.Add(30*time.Second))
	}
	if !pQuarantined.Equal(pApprovedAt.Add(DefaultPairingQuarantine)) {
		t.Fatalf("code_quarantined_until = %v, want approved_at + %v", pQuarantined, DefaultPairingQuarantine)
	}
	if calls < 2 {
		t.Fatalf("s.now() calls = %d, want at least 2 (TTL check + transition)", calls)
	}
}

func TestPairingApproveProfileNotOwned(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	seedPairingProfile(t, account)
	foreign := seedPairingProfile(t, newUUID())
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	approveCleanup(t, res.PairingID)

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": foreign.String(),
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"pairing_profile_invalid\"}\n" {
		t.Fatalf("body = %q, want the pairing_profile_invalid error", body)
	}
	ctx := context.Background()
	var devices, tokens int
	if err := testPool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE account_id = $1`, account).Scan(&devices); err != nil {
		t.Fatalf("count devices: %v", err)
	}
	if err := testPool.QueryRow(ctx, `
		SELECT count(*) FROM device_tokens dt JOIN devices d ON d.id = dt.device_id WHERE d.account_id = $1`, account).Scan(&tokens); err != nil {
		t.Fatalf("count device tokens: %v", err)
	}
	if devices != 0 || tokens != 0 {
		t.Fatalf("rejected approve created devices=%d tokens=%d, want 0/0", devices, tokens)
	}
	var status string
	if err := testPool.QueryRow(ctx, `SELECT status FROM device_pairings WHERE pairing_id = $1`, res.PairingID).Scan(&status); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("pairing status = %q, want pending (rejected approve must not consume it)", status)
	}
}

// TestPairingApproveZeroProfileRejected: CodeRabbit PR #61 wave-4 Minor.
// The all-zeros UUID parses, can own a profile row and is not a tombstone,
// so the ownership check alone accepts it - but it is not a real profile:
// the device-token push gate fails closed on uuid.Nil (every profile-scoped
// op rejected PROFILE_SCOPE_MISMATCH), so approving would issue a token
// whose pushes are all dead on arrival. Approve must reject the zero UUID
// before creating the device/token; the fail-closed push guard stays as
// defense in depth.
func TestPairingApproveZeroProfileRejected(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, seq) VALUES ($1, $2, $3, 'adult', 1)`,
		account, uuid.Nil, "Zero Profile")
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM profiles WHERE profile_id = $1`, uuid.Nil)
	})
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	approveCleanup(t, res.PairingID)

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": uuid.Nil.String(),
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"pairing_profile_invalid\"}\n" {
		t.Fatalf("body = %q, want the pairing_profile_invalid error", body)
	}
	ctx := context.Background()
	var devices, tokens int
	if err := testPool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE account_id = $1`, account).Scan(&devices); err != nil {
		t.Fatalf("count devices: %v", err)
	}
	if err := testPool.QueryRow(ctx, `
		SELECT count(*) FROM device_tokens dt JOIN devices d ON d.id = dt.device_id WHERE d.account_id = $1`, account).Scan(&tokens); err != nil {
		t.Fatalf("count device tokens: %v", err)
	}
	if devices != 0 || tokens != 0 {
		t.Fatalf("rejected approve created devices=%d tokens=%d, want 0/0", devices, tokens)
	}
	var status string
	if err := testPool.QueryRow(ctx, `SELECT status FROM device_pairings WHERE pairing_id = $1`, res.PairingID).Scan(&status); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("pairing status = %q, want pending (rejected approve must not consume it)", status)
	}

	// The guard must not corrupt the flow: the same pairing approves with a
	// real profile right after.
	profile := seedPairingProfile(t, account)
	resp2 := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("second approve status = %d, want 200 (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	var ar struct {
		Status   string `json:"status"`
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &ar); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if ar.Status != "approved" || ar.DeviceID == "" {
		t.Fatalf("second approve result = %+v, want approved with a deviceId", ar)
	}
	approveCleanup(t, res.PairingID, ar.DeviceID)
}

func TestPairingApproveSourceURLInvalid(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	approveCleanup(t, res.PairingID)

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
		"sourceUrl": "file:///x",
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("file:// status = %d, want 422 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"pairing_source_url_invalid\"}\n" {
		t.Fatalf("body = %q, want the pairing_source_url_invalid error", body)
	}
	var status string
	if err := testPool.QueryRow(context.Background(),
		`SELECT status FROM device_pairings WHERE pairing_id = $1`, res.PairingID).Scan(&status); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if status != "pending" {
		t.Fatalf("pairing status = %q, want pending", status)
	}

	// A LAN candidate passes the SSRF gate and is stored verbatim.
	res2 := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV Two", Platform: "webos", APIHost: "https://api.omp.example"})
	approveCleanup(t, res2.PairingID)
	resp2 := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res2.PairingID,
		"profileId": profile.String(),
		"sourceUrl": "http://192.168.1.5:8090",
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("LAN candidate status = %d, want 200 (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	var ar struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &ar); err != nil {
		t.Fatalf("decode: %v", err)
	}
	var sourceURL *string
	if err := testPool.QueryRow(context.Background(),
		`SELECT source_url FROM device_pairings WHERE pairing_id = $1`, res2.PairingID).Scan(&sourceURL); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if sourceURL == nil || *sourceURL != "http://192.168.1.5:8090" {
		t.Fatalf("stored source_url = %v, want the LAN candidate", sourceURL)
	}
}

func TestPairingApproveTwice(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("first approve status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var ar struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &ar); err != nil {
		t.Fatalf("decode: %v", err)
	}
	approveCleanup(t, res.PairingID, ar.DeviceID)

	resp2 := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if resp2.StatusCode != http.StatusConflict {
		t.Fatalf("second approve status = %d, want 409 (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	if body := readRespBody(t, resp2); body != "{\"error\":\"pairing_not_pending\"}\n" {
		t.Fatalf("body = %q, want the pairing_not_pending error", body)
	}
}

func TestPairingApproveExpired(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	token := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example"})
	approveCleanup(t, res.PairingID)
	// Past the TTL (300s): approve answers 410 pairing_expired. The expired
	// transition (+quarantine) stays owned by Poll/Cancel - approve only
	// rejects (ledger ruling, task 5).
	mustExec(t, `UPDATE device_pairings SET expires_at = $2 WHERE pairing_id = $1`,
		res.PairingID, time.Now().Add(-time.Second))

	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if resp.StatusCode != http.StatusGone {
		t.Fatalf("status = %d, want 410 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"pairing_expired\"}\n" {
		t.Fatalf("body = %q, want the pairing_expired error", body)
	}
	var devices int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE account_id = $1`, account).Scan(&devices); err != nil {
		t.Fatalf("count devices: %v", err)
	}
	if devices != 0 {
		t.Fatalf("expired approve created %d devices, want 0", devices)
	}
}

func TestPairingApproveBareCodeRejected(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	token := ts.token(t, account)

	// Approve by a bare userCode is NOT accepted (CodeRabbit PR #8 round 2:
	// confirmation and approval bind to ONE pending pairing instance; the
	// pairingId must come from the preview of that instance).
	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"userCode": "12345678",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bare-code status = %d, want 400 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
}

func TestPairingApproveRateLimited(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	token := ts.token(t, account)

	// 10 approves/min per account (plan Global Constraints). The first ten
	// carry unknown pairing ids (404 each) - the limiter counts requests,
	// not outcomes.
	for i := 0; i < 10; i++ {
		resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
			"pairingId": uuid.NewString(),
			"profileId": uuid.NewString(),
		})
		if resp.StatusCode == http.StatusTooManyRequests {
			t.Fatalf("request %d rate-limited early (want the 11th)", i+1)
		}
		resp.Body.Close()
	}
	resp := ts.post(t, "/v1/pairing/approve", token, map[string]any{
		"pairingId": uuid.NewString(),
		"profileId": uuid.NewString(),
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("11th approve status = %d, want 429", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After header")
	}
}

func TestPairingApproveRequiresSession(t *testing.T) {
	ts := newTestServer(t, 1000)
	body := map[string]any{"pairingId": uuid.NewString(), "profileId": uuid.NewString()}

	resp := ts.post(t, "/v1/pairing/approve", "", body)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no-session status = %d, want 401", resp.StatusCode)
	}
	resp.Body.Close()

	// A device token is NOT a session on this surface (scope gate, п.6; the
	// real device-token auth lands in task 7).
	resp2 := ts.post(t, "/v1/pairing/approve", strings.Repeat("ab", 32), body)
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("device-token status = %d, want 401", resp2.StatusCode)
	}
	resp2.Body.Close()
}

// ---- pairing service: Cancel (task 4.8) ----

// cancelPairing issues POST /v1/pairing/{id}/cancel with the optional poll
// secret header and/or a session bearer.
func (ts *testServer) cancelPairing(t *testing.T, pairingID, secret, session string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, ts.srv.URL+"/v1/pairing/"+pairingID+"/cancel", nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if secret != "" {
		req.Header.Set("X-Pairing-Secret", secret)
	}
	if session != "" {
		req.Header.Set("Authorization", "Bearer "+session)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

// The TV cancels its own pending pairing with the poll secret. The code
// enters quarantine and the pairing becomes terminal.
func TestPairingCancelByTVPollSecret(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	resp := ts.cancelPairing(t, res.PairingID, res.PollSecret, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Status != "cancelled" {
		t.Fatalf("body = %+v, want status cancelled", body)
	}
	var status string
	var quarantined *time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT status, code_quarantined_until FROM device_pairings WHERE pairing_id = $1`,
		res.PairingID).Scan(&status, &quarantined); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if status != "cancelled" {
		t.Fatalf("row status = %q, want cancelled", status)
	}
	if quarantined == nil || quarantined.Before(time.Now()) {
		t.Fatalf("code_quarantined_until = %v, want a future instant", quarantined)
	}

	// Poll reports the terminal status without a token.
	presp := ts.getPairing(t, res.PairingID, res.PollSecret)
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, presp)), &pr); err != nil {
		t.Fatalf("decode poll: %v", err)
	}
	if presp.StatusCode != http.StatusOK || pr.Status != "cancelled" || pr.DeviceToken != "" {
		t.Fatalf("post-cancel poll = (%d,%+v), want (200,cancelled,no token)", presp.StatusCode, pr)
	}

	// A second cancel is 409 (terminal).
	resp2 := ts.cancelPairing(t, res.PairingID, res.PollSecret, "")
	if resp2.StatusCode != http.StatusConflict {
		t.Fatalf("second cancel status = %d, want 409 (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	if b := readRespBody(t, resp2); b != "{\"error\":\"pairing_not_pending\"}\n" {
		t.Fatalf("body = %q, want pairing_not_pending", b)
	}
}

// An authenticated phone session may cancel a still-PENDING pairing (a
// pending pairing has no bound account yet; the pairingId uuid is the
// capability - the same model as preview, ledger ruling task 6).
func TestPairingCancelByPhoneSession(t *testing.T) {
	ts := newTestServer(t, 1000)
	session := ts.token(t, newUUID())
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	resp := ts.cancelPairing(t, res.PairingID, "", session)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var status string
	var quarantined *time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT status, code_quarantined_until FROM device_pairings WHERE pairing_id = $1`,
		res.PairingID).Scan(&status, &quarantined); err != nil {
		t.Fatalf("pairing row: %v", err)
	}
	if status != "cancelled" || quarantined == nil || quarantined.Before(time.Now()) {
		t.Fatalf("row = %q/%v, want cancelled + future quarantine", status, quarantined)
	}
}

func TestPairingCancelWrongActor403(t *testing.T) {
	ts := newTestServer(t, 1000)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "TV One", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	// No credential at all -> 403.
	if resp := ts.cancelPairing(t, res.PairingID, "", ""); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("no-credential cancel status = %d, want 403", resp.StatusCode)
	}
	// Wrong secret, no session -> 403 (the secret gate is constant-time and
	// does not leak which pairing exists).
	wrong := strings.Repeat("ab", 32)
	if resp := ts.cancelPairing(t, res.PairingID, wrong, ""); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("wrong-secret cancel status = %d, want 403", resp.StatusCode)
	}
	// Unknown pairing -> 404 (indistinguishable from a malformed id; no DB
	// hit for a non-uuid).
	if resp := ts.cancelPairing(t, uuid.NewString(), wrong, ""); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown-id cancel status = %d, want 404", resp.StatusCode)
	}
	if resp := ts.cancelPairing(t, "not-a-uuid", wrong, ""); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("malformed-id cancel status = %d, want 404", resp.StatusCode)
	}

	// An approved pairing: a FOREIGN session is 403; the OWNER session passes
	// the actor gate but hits the terminal-status guard -> 409. Fresh server:
	// the four gate checks above already spent the 5/min/IP cancel budget
	// (the limiter counts REQUESTS, not outcomes - same pattern as the
	// approve/start rate-limit tests).
	ts2 := newTestServer(t, 1000)
	res2 := startPairingForTest(t, ts2.pairing, StartInput{
		DeviceName: "TV Two", Platform: "webos", APIHost: "https://api.omp.example",
	})
	_, ownerAccount, _ := seedApprovedPairing(t, ts2.pairing, res2, time.Now())
	foreign := ts2.token(t, newUUID())
	if resp := ts2.cancelPairing(t, res2.PairingID, "", foreign); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign-session cancel of approved = %d, want 403", resp.StatusCode)
	}
	owner := ts2.token(t, ownerAccount)
	if resp := ts2.cancelPairing(t, res2.PairingID, "", owner); resp.StatusCode != http.StatusConflict {
		t.Fatalf("owner-session cancel of approved = %d, want 409", resp.StatusCode)
	}
}
