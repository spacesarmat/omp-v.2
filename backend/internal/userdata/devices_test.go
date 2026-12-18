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
	devSession, err := ts.sessions.Issue(account, deviceID.String())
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
	if _, ok := ts.sessions.Lookup(devSession); ok {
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
