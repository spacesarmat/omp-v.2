package userdata

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

// ---- device registry tests (task 4.8: list/revoke/self-revocation/watchers) ----

// seedDevice inserts a device row for account and registers its cleanup
// (device_tokens first: FK-safe order).
func seedDevice(t *testing.T, account uuid.UUID, name, platform string, profileID *uuid.UUID) uuid.UUID {
	t.Helper()
	deviceID := newUUID()
	mustExec(t, `INSERT INTO devices (id, account_id, name, platform, profile_id) VALUES ($1, $2, $3, $4, $5)`,
		deviceID, account, name, platform, profileID)
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM device_tokens WHERE device_id = $1`, deviceID)
		mustExec(t, `DELETE FROM devices WHERE id = $1`, deviceID)
	})
	return deviceID
}

// seedDeviceWithToken adds ONE active device token with a known plaintext
// (hex over 32 CSPRNG bytes) to a seeded device. token_enc stays NULL: the
// task 6 registry verifies hashes only; sealing/delivery is approve's job
// (task 5, covered there). Returns the device id and the plaintext token.
func seedDeviceWithToken(t *testing.T, account uuid.UUID, name, platform string, profileID *uuid.UUID) (uuid.UUID, string) {
	t.Helper()
	deviceID := seedDevice(t, account, name, platform, profileID)
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand token: %v", err)
	}
	plain := hex.EncodeToString(buf)
	sum := sha256.Sum256([]byte(plain))
	mustExec(t, `INSERT INTO device_tokens (id, device_id, token_hash, status) VALUES ($1, $2, $3, 'active')`,
		newUUID(), deviceID, hex.EncodeToString(sum[:]))
	return deviceID, plain
}

// countActiveTokens reports the account's tokens still marked active.
func countActiveTokens(t *testing.T, deviceID uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM device_tokens WHERE device_id = $1 AND status = 'active'`,
		deviceID).Scan(&n); err != nil {
		t.Fatalf("count active tokens: %v", err)
	}
	return n
}

func (ts *testServer) delete(t *testing.T, path, token string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodDelete, ts.srv.URL+path, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	return resp
}

// GET /v1/devices is session-only: the account's devices come back, other
// accounts' devices never do; a missing or non-session bearer is 401 (the
// device-token auth layer of task 7 must not widen this surface).
func TestDevicesListSessionOnly(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	other := newUUID()
	d1 := seedDevice(t, account, "TV One", "tizen", nil)
	seedDevice(t, account, "Phone", "android", nil)
	foreign := seedDevice(t, other, "Foreign TV", "webos", nil)

	resp := ts.get(t, "/v1/devices", ts.token(t, account))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body struct {
		Devices []struct {
			DeviceID string `json:"deviceId"`
			Name     string `json:"name"`
			Platform string `json:"platform"`
		} `json:"devices"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Devices) != 2 {
		t.Fatalf("devices = %+v, want exactly the account's 2 devices", body.Devices)
	}
	seen := map[string]bool{}
	for _, d := range body.Devices {
		seen[d.DeviceID] = true
	}
	if !seen[d1.String()] {
		t.Fatalf("list missing %s: %+v", d1, body.Devices)
	}
	if strings.Contains(readRespBody(t, ts.get(t, "/v1/devices", ts.token(t, account))), foreign.String()) {
		t.Fatal("list leaks a foreign account's device")
	}

	// No bearer / non-session bearer -> 401.
	resp2 := ts.get(t, "/v1/devices", "")
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no-session status = %d, want 401", resp2.StatusCode)
	}
	resp2.Body.Close()
	resp3 := ts.get(t, "/v1/devices", strings.Repeat("ab", 32))
	if resp3.StatusCode != http.StatusUnauthorized {
		t.Fatalf("device-token status = %d, want 401", resp3.StatusCode)
	}
	resp3.Body.Close()
}

// A session revokes ANY device of its account (tokens -> revoked + revoked_at);
// a foreign account gets 404 (no existence leak), unknown ids 404, and a
// missing bearer 401.
func TestDeviceRevokeAnyBySession(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	other := newUUID()
	deviceID, _ := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	resp := ts.delete(t, "/v1/devices/"+deviceID.String(), ts.token(t, account))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"status\":\"revoked\"}\n" {
		t.Fatalf("body = %q, want the revoked status", body)
	}
	var status string
	var revokedAt *time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT status, revoked_at FROM device_tokens WHERE device_id = $1`,
		deviceID).Scan(&status, &revokedAt); err != nil {
		t.Fatalf("token row: %v", err)
	}
	if status != "revoked" || revokedAt == nil {
		t.Fatalf("token = %q/%v, want revoked with revoked_at", status, revokedAt)
	}

	// Foreign account: 404 (the device is not in their account).
	resp2 := ts.delete(t, "/v1/devices/"+deviceID.String(), ts.token(t, other))
	if resp2.StatusCode != http.StatusNotFound {
		t.Fatalf("foreign revoke status = %d, want 404", resp2.StatusCode)
	}
	resp2.Body.Close()
	// Unknown device: 404. Malformed id: 404 before any DB hit (task 4 ruling).
	resp3 := ts.delete(t, "/v1/devices/"+uuid.NewString(), ts.token(t, account))
	if resp3.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown device status = %d, want 404", resp3.StatusCode)
	}
	resp3.Body.Close()
	resp4 := ts.delete(t, "/v1/devices/not-a-uuid", ts.token(t, account))
	if resp4.StatusCode != http.StatusNotFound {
		t.Fatalf("malformed id status = %d, want 404", resp4.StatusCode)
	}
	resp4.Body.Close()
	// No session: 401.
	resp5 := ts.delete(t, "/v1/devices/"+deviceID.String(), "")
	if resp5.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no-session revoke status = %d, want 401", resp5.StatusCode)
	}
	resp5.Body.Close()
}

// DeviceRegistry.Revoke enforces the actor rule directly (the HTTP device-token
// routing lands in task 7): actorDeviceID=nil (session) may revoke any device
// of the account; actorDeviceID!=nil (device token) ONLY its own device.
// VerifyToken resolves active tokens and rejects revoked/unknown ones.
func TestDeviceRevokeSelfOnlyByToken(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	foreign := newUUID()
	d1, _ := seedDeviceWithToken(t, account, "TV One", "tizen", nil)
	d2, plain2 := seedDeviceWithToken(t, account, "Speaker", "webos", nil)
	foreignDev, _ := seedDeviceWithToken(t, foreign, "Foreign TV", "tizen", nil)

	// Session actor (nil): any device of the account.
	if err := ts.devices.Revoke(ctx, account, d1, nil); err != nil {
		t.Fatalf("session revoke: %v", err)
	}
	if n := countActiveTokens(t, d1); n != 0 {
		t.Fatalf("active tokens after session revoke = %d, want 0", n)
	}

	// Device-token actor: only its own device. d1 revoking d2 -> forbidden,
	// and d2 stays active.
	if err := ts.devices.Revoke(ctx, account, d2, &d1); !errors.Is(err, errDeviceForbidden) {
		t.Fatalf("foreign-device revoke by token = %v, want errDeviceForbidden", err)
	}
	if n := countActiveTokens(t, d2); n != 1 {
		t.Fatalf("active tokens after forbidden revoke = %d, want 1", n)
	}
	// Self-revocation works (d1 is already revoked -> idempotent success).
	if err := ts.devices.Revoke(ctx, account, d1, &d1); err != nil {
		t.Fatalf("self revoke: %v", err)
	}
	// A device of another account is not found even for a valid actor token.
	if err := ts.devices.Revoke(ctx, account, foreignDev, &d1); !errors.Is(err, errDeviceNotFound) {
		t.Fatalf("cross-account revoke = %v, want errDeviceNotFound", err)
	}
	if n := countActiveTokens(t, foreignDev); n != 1 {
		t.Fatalf("foreign device tokens touched: %d active, want 1", n)
	}

	// VerifyToken: active token -> its binding (unbound profile = uuid.Nil).
	info, err := ts.devices.VerifyToken(ctx, plain2)
	if err != nil {
		t.Fatalf("VerifyToken active: %v", err)
	}
	if info.AccountID != account || info.DeviceID != d2 || info.ProfileID != uuid.Nil {
		t.Fatalf("VerifyToken info = %+v, want account/%v/nil-profile", info, d2)
	}
	// Revoked token no longer authenticates.
	if err := ts.devices.Revoke(ctx, account, d2, nil); err != nil {
		t.Fatalf("revoke d2: %v", err)
	}
	if _, err := ts.devices.VerifyToken(ctx, plain2); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken revoked = %v, want errDeviceTokenInvalid", err)
	}
	// Unknown token -> invalid.
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	if _, err := ts.devices.VerifyToken(ctx, hex.EncodeToString(buf)); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken unknown = %v, want errDeviceTokenInvalid", err)
	}
	// Malformed token (not hex) -> invalid, no DB hit.
	if _, err := ts.devices.VerifyToken(ctx, "zzz"); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken malformed = %v, want errDeviceTokenInvalid", err)
	}
}

// Revoking a device kills its sessions (Lookup=false + OnRevoke watchers fire,
// the existing revokeWatcher pattern) and fires device-token watchers
// (WatchToken). A watcher registered on an ALREADY-revoked token fires
// immediately (the OnRevoke race-closing pattern).
func TestDeviceRevokeKillsSessionsAndWS(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	// The TV's own session, issued FOR the device (Issue takes the deviceID).
	devSession, err := ts.sessions.Issue(ctx, account, deviceID.String())
	if err != nil {
		t.Fatalf("issue device session: %v", err)
	}
	var wsFired atomic.Bool
	ts.sessions.OnRevoke(devSession, func() { wsFired.Store(true) })
	var tokFired atomic.Bool
	unwatch := ts.devices.WatchToken(ctx, plain, func() { tokFired.Store(true) })
	defer unwatch()

	// The owner session revokes the device over HTTP.
	resp := ts.delete(t, "/v1/devices/"+deviceID.String(), ts.token(t, account))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}

	// The device's session is dead and its WS watcher fired.
	if _, ok := ts.sessions.Lookup(ctx, devSession); ok {
		t.Fatal("device session survived the revoke")
	}
	if !wsFired.Load() {
		t.Fatal("session WS watcher did not fire")
	}
	// The device-token watcher fired (synchronously inside Revoke).
	if !tokFired.Load() {
		t.Fatal("device-token watcher did not fire")
	}

	// A watcher registered AFTER the revoke fires immediately (registration
	// race closed: the token is already revoked in the DB).
	var lateFired atomic.Bool
	un2 := ts.devices.WatchToken(ctx, plain, func() { lateFired.Store(true) })
	un2() // double-unregister is a no-op
	if !lateFired.Load() {
		t.Fatal("late WatchToken on a revoked token did not fire immediately")
	}
}

// ---- ADR-030 phase 3: DeviceRegistry.Register (device registration) ----

// cleanupDevice removes a devices row created by a Register call (Register
// creates no tokens, so no token cleanup is needed).
func cleanupDevice(t *testing.T, deviceID uuid.UUID) {
	t.Helper()
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM devices WHERE id = $1`, deviceID)
	})
}

// A fresh UUID registers: the devices row is created with the session
// account as owner and a non-null last_seen_at (the registration is the
// first "seen" signal).
func TestDeviceRegistryRegisterCreates(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID := newUUID()
	cleanupDevice(t, deviceID)

	err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID,
		Name:     "Living Room TV",
		Platform: "tizen",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	var (
		owner    uuid.UUID
		name     string
		platform string
		lastSeen *time.Time
	)
	if err := testPool.QueryRow(ctx,
		`SELECT account_id, name, platform, last_seen_at FROM devices WHERE id = $1`,
		deviceID).Scan(&owner, &name, &platform, &lastSeen); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if owner != account {
		t.Fatalf("owner = %v, want %v", owner, account)
	}
	if name != "Living Room TV" || platform != "tizen" {
		t.Fatalf("row = %q/%q, want the registered name/platform", name, platform)
	}
	if lastSeen == nil {
		t.Fatal("last_seen_at is NULL, want the registration timestamp")
	}
}

// Re-registration by the SAME account is an idempotent UPDATE: one row,
// name/platform refreshed and last_seen_at rewritten (a backdated
// last_seen_at makes the refresh observable - the pairing tests' backdate
// pattern).
func TestDeviceRegistryRegisterIdempotentUpdate(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID := newUUID()
	cleanupDevice(t, deviceID)

	if err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID, Name: "TV One", Platform: "tizen",
	}); err != nil {
		t.Fatalf("first register: %v", err)
	}
	// Backdate last_seen_at so the second register's refresh is observable.
	mustExec(t, `UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE id = $1`, deviceID)

	if err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID, Name: "TV Two", Platform: "webos",
	}); err != nil {
		t.Fatalf("second register: %v", err)
	}

	var n int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM devices WHERE id = $1`, deviceID).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Fatalf("rows = %d, want exactly 1 (idempotent upsert)", n)
	}
	var (
		name     string
		platform string
		lastSeen *time.Time
	)
	if err := testPool.QueryRow(ctx,
		`SELECT name, platform, last_seen_at FROM devices WHERE id = $1`, deviceID).
		Scan(&name, &platform, &lastSeen); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if name != "TV Two" || platform != "webos" {
		t.Fatalf("row = %q/%q, want the second register's values", name, platform)
	}
	if lastSeen == nil || lastSeen.Before(time.Now().Add(-time.Minute)) {
		t.Fatalf("last_seen_at = %v, want refreshed to now (the backdated value must be gone)", lastSeen)
	}
}

// D3.4 rotation: re-registration revokes the device's ACTIVE tokens - the
// old plaintext no longer verifies. Register issues no new token (decision
// 2: only pairing approve issues), so the token count stays at the seeded one.
func TestDeviceRegistryRegisterRotatesTokens(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	if err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID, Name: "TV One (re-registered)", Platform: "tizen",
	}); err != nil {
		t.Fatalf("register: %v", err)
	}

	var status string
	var revokedAt *time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, revoked_at FROM device_tokens WHERE device_id = $1`, deviceID).
		Scan(&status, &revokedAt); err != nil {
		t.Fatalf("token row: %v", err)
	}
	if status != "revoked" || revokedAt == nil {
		t.Fatalf("token = %q/%v, want revoked with revoked_at (D3.4 rotation)", status, revokedAt)
	}
	// The rotated token no longer authenticates.
	if _, err := ts.devices.VerifyToken(ctx, plain); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken after rotation = %v, want errDeviceTokenInvalid", err)
	}
	// No new token was created by the register.
	var n int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_tokens WHERE device_id = $1`, deviceID).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Fatalf("tokens = %d, want 1 (register revokes, never issues)", n)
	}
}

// Fix round 1 (F1): rotation must end the SOCKET too - the invariant Revoke
// establishes ("revocation ends the SOCKET, not just future handshakes").
// A cloned device's live WS/SSE socket authenticated with the old token
// would otherwise keep streaming after the legitimate re-registration,
// weakening D3.4 clone protection. Register fires the rotated tokens'
// watchers after the commit, exactly mirroring Revoke - pinned here with
// the same watcher-observation mechanism as
// TestDeviceRevokeKillsSessionsAndWS (atomic.Bool + WatchToken).
func TestDeviceRegistryRegisterFiresWatchers(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	var tokFired atomic.Bool
	unwatch := ts.devices.WatchToken(ctx, plain, func() { tokFired.Store(true) })
	defer unwatch()

	if err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID, Name: "TV One (re-registered)", Platform: "tizen",
	}); err != nil {
		t.Fatalf("register: %v", err)
	}

	// The rotated token's watcher fired synchronously inside Register
	// (after the commit, mirroring Revoke).
	if !tokFired.Load() {
		t.Fatal("device-token watcher did not fire on Register rotation (a cloned socket would survive)")
	}
	// After Register returned the token is revoked in the DB: a watcher
	// registered now fires immediately (the race-closing pattern
	// TestDeviceRevokeKillsSessionsAndWS pins).
	var lateFired atomic.Bool
	un2 := ts.devices.WatchToken(ctx, plain, func() { lateFired.Store(true) })
	un2() // double-unregister is a no-op
	if !lateFired.Load() {
		t.Fatal("late WatchToken on a rotated token did not fire immediately")
	}
}

// Review Focus 6: a revoked device re-registers - the row updates but the
// tokens STAY revoked (revocation is the user's intent, D3.3; no token
// resurrection through the session endpoint) and no new token appears.
func TestDeviceRegistryRegisterRevokedStaysRevoked(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, plain := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	if err := ts.devices.Revoke(ctx, account, deviceID, nil); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	var before int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_tokens WHERE device_id = $1`, deviceID).Scan(&before); err != nil {
		t.Fatalf("count: %v", err)
	}

	if err := ts.devices.Register(ctx, account, RegisterInput{
		DeviceID: deviceID, Name: "TV Two", Platform: "webos",
	}); err != nil {
		t.Fatalf("register after revoke: %v", err)
	}

	var status string
	var revokedAt *time.Time
	if err := testPool.QueryRow(ctx,
		`SELECT status, revoked_at FROM device_tokens WHERE device_id = $1`, deviceID).
		Scan(&status, &revokedAt); err != nil {
		t.Fatalf("token row: %v", err)
	}
	if status != "revoked" || revokedAt == nil {
		t.Fatalf("token = %q/%v after re-register, want still revoked", status, revokedAt)
	}
	var after int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM device_tokens WHERE device_id = $1`, deviceID).Scan(&after); err != nil {
		t.Fatalf("count: %v", err)
	}
	if after != before {
		t.Fatalf("tokens = %d after register, want %d (no new token, no resurrection)", after, before)
	}
	// The old token still does not authenticate.
	if _, err := ts.devices.VerifyToken(ctx, plain); !errors.Is(err, errDeviceTokenInvalid) {
		t.Fatalf("VerifyToken after re-register = %v, want errDeviceTokenInvalid", err)
	}
	// The devices row itself was refreshed.
	var name string
	if err := testPool.QueryRow(ctx,
		`SELECT name FROM devices WHERE id = $1`, deviceID).Scan(&name); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if name != "TV Two" {
		t.Fatalf("name = %q, want the re-register value (the row updates even when tokens stay revoked)", name)
	}
}

// Review Focus 2 / decision 1 (fail-closed): a UUID owned by ANOTHER account
// cannot be re-registered through a session - the conflict sentinel, and the
// foreign row stays untouched (no transfer through the session endpoint;
// transfer requires re-pairing, D3.5/F2).
func TestDeviceRegistryRegisterCrossAccountConflict(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	accountA := newUUID()
	accountB := newUUID()
	deviceID := seedDevice(t, accountA, "Family TV", "tizen", nil)

	err := ts.devices.Register(ctx, accountB, RegisterInput{
		DeviceID: deviceID, Name: "Hijacked", Platform: "webos",
	})
	if !errors.Is(err, errDeviceAccountConflict) {
		t.Fatalf("cross-account register = %v, want errDeviceAccountConflict", err)
	}

	// Account A's row is unchanged: owner, name and platform all intact.
	var (
		owner    uuid.UUID
		name     string
		platform string
	)
	if err := testPool.QueryRow(ctx,
		`SELECT account_id, name, platform FROM devices WHERE id = $1`, deviceID).
		Scan(&owner, &name, &platform); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if owner != accountA || name != "Family TV" || platform != "tizen" {
		t.Fatalf("row = %v/%q/%q, want account A's original values untouched", owner, name, platform)
	}
}

// Decision 4 field limits (RUNES, not bytes): name 1..100, platform 1..50.
// Violations are rejected BEFORE any DB work (sentinels; task 2 maps them to
// 400 invalid_name / invalid_platform).
func TestDeviceRegistryRegisterValidation(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()

	for _, tc := range []struct {
		name    string
		in      RegisterInput
		wantErr error
	}{
		{"empty name", RegisterInput{DeviceID: newUUID(), Name: "", Platform: "tizen"}, errRegisterNameInvalid},
		{"name over 100 runes", RegisterInput{DeviceID: newUUID(), Name: strings.Repeat("я", 101), Platform: "tizen"}, errRegisterNameInvalid},
		{"empty platform", RegisterInput{DeviceID: newUUID(), Name: "TV", Platform: ""}, errRegisterPlatformInvalid},
		{"platform over 50 runes", RegisterInput{DeviceID: newUUID(), Name: "TV", Platform: strings.Repeat("я", 51)}, errRegisterPlatformInvalid},
		// Boundaries are VALID; multibyte runes count as one each (a
		// byte-counting implementation would reject the 60-rune name below).
		{"name at 100 runes", RegisterInput{DeviceID: newUUID(), Name: strings.Repeat("я", 100), Platform: "tizen"}, nil},
		{"platform at 50 runes", RegisterInput{DeviceID: newUUID(), Name: "TV", Platform: strings.Repeat("я", 50)}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Register the cleanup BEFORE the call: an unexpected success
			// must not leak the row before cleanup is registered (fix
			// round 1, F3).
			cleanupDevice(t, tc.in.DeviceID)
			err := ts.devices.Register(ctx, account, tc.in)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("register = %v, want nil", err)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("register = %v, want %v", err, tc.wantErr)
			}
			// Rejected inputs never reach the DB.
			var n int
			if err := testPool.QueryRow(ctx,
				`SELECT count(*) FROM devices WHERE id = $1`, tc.in.DeviceID).Scan(&n); err != nil {
				t.Fatalf("count: %v", err)
			}
			if n != 0 {
				t.Fatalf("devices rows = %d for a rejected register, want 0", n)
			}
		})
	}
}

// Review Focus 8 (fix round 1, F2): two concurrent registers of the SAME
// fresh UUID converge on one row AND BOTH callers succeed. FOR UPDATE
// serializes re-registers of an EXISTING row; for a concurrent FIRST
// registration the row does not exist yet, so the INSERT race loser would
// surface a raw 23505 - Register absorbs that race with a bounded retry
// (the retry sees the committed row and takes the locked UPDATE path).
// The committed (name, platform) is one caller's pair: eventual
// consistency, the final writer wins.
func TestDeviceRegistryRegisterConcurrentSameUUID(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID := newUUID()
	cleanupDevice(t, deviceID)

	names := [2]string{"TV Alpha", "TV Beta"}
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = ts.devices.Register(ctx, account, RegisterInput{
				DeviceID: deviceID, Name: names[i], Platform: "tizen",
			})
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent register %d = %v, want nil (Register must absorb the 23505 race)", i, err)
		}
	}

	var n int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM devices WHERE id = $1`, deviceID).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Fatalf("rows = %d, want exactly 1 (concurrent registers converge)", n)
	}
	var (
		owner    uuid.UUID
		name     string
		platform string
	)
	if err := testPool.QueryRow(ctx,
		`SELECT account_id, name, platform FROM devices WHERE id = $1`, deviceID).
		Scan(&owner, &name, &platform); err != nil {
		t.Fatalf("devices row: %v", err)
	}
	if owner != account {
		t.Fatalf("owner = %v, want %v", owner, account)
	}
	if (name != names[0] || platform != "tizen") && (name != names[1] || platform != "tizen") {
		t.Fatalf("row = %q/%q, want one caller's (name, platform) pair (eventual consistency)", name, platform)
	}
}
