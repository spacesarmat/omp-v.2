package userdata

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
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
	// code): quarantined inside the window, free after it, and never-seen
	// codes are free.
	if q, err := svc.codeQuarantined(ctx, a.UserCode, now); err != nil || !q {
		t.Fatalf("codeQuarantined(%q, inside window) = %v, %v, want true, nil", a.UserCode, q, err)
	}
	if q, err := svc.codeQuarantined(ctx, a.UserCode, quarantinedUntil.Add(time.Second)); err != nil || q {
		t.Fatalf("codeQuarantined(%q, after cooldown) = %v, %v, want false, nil", a.UserCode, q, err)
	}
	if q, err := svc.codeQuarantined(ctx, "42424242", now); err != nil || q {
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
