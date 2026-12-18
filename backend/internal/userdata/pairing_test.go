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
// (code_quarantined_until set).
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
