package userdata

// Task 4.8: the device registry - an account's device list and the token
// revocation machinery (spec «Контракт /v1/pairing/*»: GET /v1/devices,
// DELETE /v1/devices/{deviceId}; owner decision п.6).
//
// The registry owns the device-token revocation watchers (WatchToken): a live
// WS socket authenticated with a device token registers here and is closed
// when its token is revoked (task 7 wires the WS integration; this file
// provides the mechanism + its unit test). Session revocation on device revoke
// lives in SessionStore.RevokeDeviceSessions (handler.go) - the HTTP handler
// calls both, so the registry itself stays pool-only (plan task 6 signature).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Device registry sentinels. The HTTP transport maps errDeviceNotFound -> 404
// "device_not_found" and errDeviceForbidden -> 403 "device_forbidden" (lowercase
// wire-code convention); errDeviceTokenInvalid is the auth-layer failure the
// task 7 device-token gate maps to 401.
var (
	errDeviceNotFound     = errors.New("userdata: device not found")
	errDeviceForbidden    = errors.New("userdata: device revoke forbidden")
	errDeviceTokenInvalid = errors.New("userdata: device token invalid")
	// ADR-030 phase 3 register sentinels (the task 2 HTTP layer maps them to
	// wire codes): errDeviceAccountConflict -> 409 "device_account_conflict"
	// (decision 1, fail-closed); errRegisterNameInvalid / errRegisterPlatformInvalid
	// -> 400 "invalid_name" / "invalid_platform" (decision 4 field limits).
	errDeviceAccountConflict   = errors.New("userdata: device account conflict")
	errRegisterNameInvalid     = errors.New("userdata: device register name invalid")
	errRegisterPlatformInvalid = errors.New("userdata: device register platform invalid")
)

// DeviceInfo is one GET /v1/devices entry. ProfileID is empty for devices not
// bound to a profile (the pairing flow always binds one - task 5); LastSeenAt
// is omitted until the device reports activity.
type DeviceInfo struct {
	DeviceID   string     `json:"deviceId"`
	Name       string     `json:"name"`
	Platform   string     `json:"platform"`
	ProfileID  string     `json:"profileId,omitempty"`
	LastSeenAt *time.Time `json:"lastSeenAt,omitempty"`
}

// DeviceTokenInfo is the server-side binding a device token resolves to.
// Owner decision п.6: sync auth takes the profile from the device row, never
// from a request body. ProfileID is uuid.Nil for unbound devices.
type DeviceTokenInfo struct {
	AccountID uuid.UUID
	DeviceID  uuid.UUID
	ProfileID uuid.UUID
}

// tokenWatcher wraps one revocation callback so it can be unregistered by
// identity (the SessionStore revokeWatcher pattern).
type tokenWatcher struct {
	fn func()
}

// DeviceRegistry registers an account's devices, lists them and revokes
// their tokens.
type DeviceRegistry struct {
	pool *pgxpool.Pool
	mu   sync.Mutex
	// tokenWatchers maps a token's SHA-256 hash (over its hex string - the
	// task 2 storage convention) to its live watchers; the plaintext never
	// keys the map.
	tokenWatchers map[string][]*tokenWatcher
}

// NewDeviceRegistry builds an empty registry over pool.
func NewDeviceRegistry(pool *pgxpool.Pool) *DeviceRegistry {
	return &DeviceRegistry{pool: pool, tokenWatchers: make(map[string][]*tokenWatcher)}
}

// tokenHashHex is the storage/lookup convention shared with generatePollSecret,
// Approve and VerifyToken: SHA-256 over the token's hex STRING.
func tokenHashHex(tokenHex string) string {
	sum := sha256.Sum256([]byte(tokenHex))
	return hex.EncodeToString(sum[:])
}

// uuidOrZero dereferences a nullable uuid column (nil -> uuid.Nil).
func uuidOrZero(u *uuid.UUID) uuid.UUID {
	if u == nil {
		return uuid.UUID{}
	}
	return *u
}

// List returns the account's devices. Devices whose tokens are all revoked
// still appear: the devices row outlives the token (revocation is a token
// state, not a device state - 0002 has no devices.status column).
func (r *DeviceRegistry) List(ctx context.Context, accountID uuid.UUID) ([]DeviceInfo, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT id, name, platform, profile_id, last_seen_at
		FROM devices WHERE account_id = $1 ORDER BY id`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DeviceInfo{}
	for rows.Next() {
		var (
			id        uuid.UUID
			name      string
			platform  string
			profileID *uuid.UUID
			lastSeen  *time.Time
		)
		if err := rows.Scan(&id, &name, &platform, &profileID, &lastSeen); err != nil {
			return nil, err
		}
		out = append(out, DeviceInfo{
			DeviceID:   id.String(),
			Name:       name,
			Platform:   platform,
			ProfileID:  uuidStringOrEmpty(profileID),
			LastSeenAt: lastSeen,
		})
	}
	return out, rows.Err()
}

// Revoke revokes every token of one device.
//
// Actor rule (owner decision п.6, spec DELETE /v1/devices/{deviceId}):
// actorDeviceID=nil means the actor is a user session and may revoke ANY
// device of the account; actorDeviceID!=nil means a device-token actor and
// may revoke ONLY its own device (self-revocation / TV logout). The account
// check runs FIRST, so a cross-account target answers errDeviceNotFound even
// for a device-token actor (the brief's DEVICE_NOT_FOUND/403 ordering); the
// actor rule then answers errDeviceForbidden for same-account siblings.
//
// The revoke is idempotent (DELETE semantics): revoking an already-revoked
// device succeeds without touching rows. After the commit the device's token
// watchers fire synchronously; session revocation is the caller's job
// (SessionStore.RevokeDeviceSessions), keeping the registry pool-only.
func (r *DeviceRegistry) Revoke(ctx context.Context, accountID, deviceID uuid.UUID, actorDeviceID *uuid.UUID) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after Commit

	// The device must exist in the actor's account. FOR UPDATE serializes
	// concurrent revokes of the same device; the token-hash read below stays
	// inside the same transaction so the watcher fan-out matches the state
	// the UPDATE applies to.
	var owner uuid.UUID
	if err := tx.QueryRow(ctx, `
		SELECT account_id FROM devices WHERE id = $1 FOR UPDATE`, deviceID).
		Scan(&owner); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errDeviceNotFound
		}
		return err
	}
	if owner != accountID {
		return errDeviceNotFound // no existence leak across accounts
	}
	if actorDeviceID != nil && *actorDeviceID != deviceID {
		return errDeviceForbidden // device-token actor: self-revocation only
	}
	rows, err := tx.Query(ctx, `SELECT token_hash FROM device_tokens WHERE device_id = $1`, deviceID)
	if err != nil {
		return err
	}
	hashes := []string{}
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return err
		}
		hashes = append(hashes, h)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// Idempotent: an already-revoked device matches zero active rows.
	if _, err := tx.Exec(ctx, `
		UPDATE device_tokens SET status = 'revoked', revoked_at = $2
		WHERE device_id = $1 AND status = 'active'`, deviceID, time.Now().UTC()); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	// Fire AFTER the commit: a watcher must never close a socket on a state
	// that could still roll back. Every token of the device fires (a revoked
	// token's watcher is harmless - its socket is already closed).
	r.fireTokenWatchers(hashes)
	return nil
}

// RegisterInput is one POST /v1/devices/register payload (ADR-030 phase 3):
// the client's device UUID and its self-reported name/platform.
type RegisterInput struct {
	DeviceID uuid.UUID
	Name     string
	Platform string
}

// Register field limits (ADR-030 phase 3 decision 4): name 1..100 runes,
// platform 1..50 runes - counted in RUNES (unicode/utf8), not bytes.
const (
	MaxDeviceNameRunes     = 100
	MaxDevicePlatformRunes = 50
)

// Register upserts one device row for the account (ADR-030 phase 3:
// POST /v1/devices/register, idempotent).
//
// Semantics (owner decisions 1-2, D3.4):
//   - Fresh UUID: the row is created with accountID as owner and
//     last_seen_at = now (the registration is the first "seen" signal).
//   - Same account re-registers: name/platform/last_seen_at refresh AND the
//     device's active tokens are ROTATED (revoked) - the same revocation
//     SQL Revoke uses, and the rotated tokens' watchers fire after the
//     commit exactly like Revoke's: rotation ends the SOCKET too, not just
//     future handshakes (a cloned device's live device-token socket closes
//     on re-registration, D3.4 clone protection). Register issues NO new
//     token (decision 2: only pairing approve issues tokens);
//     already-revoked tokens stay revoked (D3.3 - revocation is the user's
//     intent, no resurrection here).
//   - Foreign account's UUID: errDeviceAccountConflict (fail-closed,
//     decision 1 - no account transfer through the session endpoint;
//     transfer requires re-pairing, D3.5/F2). The foreign row is never
//     touched.
//
// Field validation (decision 4) runs BEFORE any DB work. Each attempt is
// ONE transaction; SELECT ... FOR UPDATE serializes concurrent re-registers
// of an EXISTING device. For a concurrent FIRST registration the row does
// not exist yet, so the INSERT race loser would surface a unique violation
// (23505): Register absorbs it with a bounded retry - the retry sees the
// winner's committed row and takes the locked UPDATE path. Exhaustion is
// unreachable in practice (devices.id is the only unique constraint and
// the tx window is short); a persistent 23505 would escape as the raw
// driver error and land on the handler's generic 500 - the client retries
// and converges. The committed row is always one caller's consistent
// value pair.
func (r *DeviceRegistry) Register(ctx context.Context, accountID uuid.UUID, in RegisterInput) error {
	if nameRunes := utf8.RuneCountInString(in.Name); nameRunes < 1 || nameRunes > MaxDeviceNameRunes {
		return errRegisterNameInvalid
	}
	if platformRunes := utf8.RuneCountInString(in.Platform); platformRunes < 1 || platformRunes > MaxDevicePlatformRunes {
		return errRegisterPlatformInvalid
	}
	for attempt := 0; ; attempt++ {
		err := r.registerOnce(ctx, accountID, in)
		var pgErr *pgconn.PgError
		if err != nil && attempt < registerRaceRetries &&
			errors.As(err, &pgErr) && pgErr.Code == "23505" {
			continue // lost a concurrent first-registration race: retry
		}
		return err
	}
}

// registerRaceRetries bounds the retry on the 23505 INSERT race (Register):
// one lost race converges on the next attempt - the winner's committed row
// now exists, so the retry takes the locked UPDATE path. The bound only
// caps a pathological multi-writer race.
const registerRaceRetries = 2

// registerOnce runs ONE Register transaction attempt. On commit it fires
// the rotated tokens' watchers (Revoke's invariant: after the commit, never
// on a state that could roll back) and returns nil; otherwise it returns
// the sentinel / driver error for Register's retry loop or caller.
func (r *DeviceRegistry) registerOnce(ctx context.Context, accountID uuid.UUID, in RegisterInput) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after Commit

	var owner uuid.UUID
	err = tx.QueryRow(ctx, `
		SELECT account_id FROM devices WHERE id = $1 FOR UPDATE`, in.DeviceID).
		Scan(&owner)
	hashes := []string{}
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// Fresh device: create it under this account.
		if _, err := tx.Exec(ctx, `
			INSERT INTO devices (id, account_id, name, platform, last_seen_at)
			VALUES ($1, $2, $3, $4, now())`,
			in.DeviceID, accountID, in.Name, in.Platform); err != nil {
			return err
		}
	case err != nil:
		return err
	case owner != accountID:
		return errDeviceAccountConflict // fail-closed: no cross-account transfer
	default:
		// Owner re-registration: refresh the row and rotate the tokens
		// (D3.4 clone protection). The token-hash read stays inside the
		// same transaction (Revoke's pattern) so the watcher fan-out
		// matches the state the UPDATE applies to. Idempotent: an
		// already-revoked device matches zero active token rows.
		rows, err := tx.Query(ctx, `SELECT token_hash FROM device_tokens WHERE device_id = $1`, in.DeviceID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var h string
			if err := rows.Scan(&h); err != nil {
				rows.Close()
				return err
			}
			hashes = append(hashes, h)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		if _, err := tx.Exec(ctx, `
			UPDATE devices SET name = $2, platform = $3, last_seen_at = now()
			WHERE id = $1`, in.DeviceID, in.Name, in.Platform); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE device_tokens SET status = 'revoked', revoked_at = $2
			WHERE device_id = $1 AND status = 'active'`, in.DeviceID, time.Now().UTC()); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	// Fire AFTER the commit (Revoke's invariant): a watcher must never
	// close a socket on a state that could still roll back. Empty on the
	// INSERT paths (a fresh device has no tokens yet) - a no-op.
	r.fireTokenWatchers(hashes)
	return nil
}

// fireTokenWatchers runs and unregisters the watchers of the given token
// hashes (outside the mutex: fn closes a socket context).
func (r *DeviceRegistry) fireTokenWatchers(hashes []string) {
	for _, h := range hashes {
		r.mu.Lock()
		ws := r.tokenWatchers[h]
		delete(r.tokenWatchers, h)
		r.mu.Unlock()
		for _, w := range ws {
			w.fn()
		}
	}
}

// VerifyToken resolves a presented device-token hex string to its server-side
// binding. Only ACTIVE tokens verify; revoked, unknown and malformed tokens
// return errDeviceTokenInvalid (the task 7 auth layer maps that to 401).
func (r *DeviceRegistry) VerifyToken(ctx context.Context, tokenHex string) (DeviceTokenInfo, error) {
	// Tokens are hex over 32 bytes (approve's format); a malformed
	// presentation fails before any DB hit.
	if len(tokenHex) != 64 {
		return DeviceTokenInfo{}, errDeviceTokenInvalid
	}
	if _, err := hex.DecodeString(tokenHex); err != nil {
		return DeviceTokenInfo{}, errDeviceTokenInvalid
	}
	var (
		accountID uuid.UUID
		deviceID  uuid.UUID
		profileID *uuid.UUID
		status    string
	)
	err := r.pool.QueryRow(ctx, `
		SELECT d.account_id, d.id, d.profile_id, dt.status
		FROM device_tokens dt JOIN devices d ON d.id = dt.device_id
		WHERE dt.token_hash = $1`, tokenHashHex(tokenHex)).
		Scan(&accountID, &deviceID, &profileID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return DeviceTokenInfo{}, errDeviceTokenInvalid
	}
	if err != nil {
		return DeviceTokenInfo{}, err
	}
	if status != "active" {
		return DeviceTokenInfo{}, errDeviceTokenInvalid
	}
	return DeviceTokenInfo{AccountID: accountID, DeviceID: deviceID, ProfileID: uuidOrZero(profileID)}, nil
}

// WatchToken registers fn to run when the given device token is revoked (the
// WS device-token sockets of task 7 register here and close on revoke). The
// returned func unregisters fn; double-unregister is a no-op.
//
// Race-closing (the SessionStore.OnRevoke pattern): AFTER registering, the
// token's DB status is checked; an already-revoked or unknown token fires fn
// IMMEDIATELY, so a socket that authenticated just before a revoke cannot
// survive it. fn may therefore run twice (revoke fires it, then the check
// fires it again); it MUST be idempotent - closing a context is.
func (r *DeviceRegistry) WatchToken(ctx context.Context, tokenHex string, fn func()) func() {
	h := tokenHashHex(tokenHex)
	r.mu.Lock()
	w := &tokenWatcher{fn: fn}
	r.tokenWatchers[h] = append(r.tokenWatchers[h], w)
	r.mu.Unlock()
	unwatch := func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		ws := r.tokenWatchers[h]
		for i, cur := range ws {
			if cur == w {
				r.tokenWatchers[h] = append(ws[:i], ws[i+1:]...)
				break
			}
		}
		if len(r.tokenWatchers[h]) == 0 {
			delete(r.tokenWatchers, h)
		}
	}
	var status string
	err := r.pool.QueryRow(ctx, `SELECT status FROM device_tokens WHERE token_hash = $1`, h).Scan(&status)
	if err != nil || status != "active" {
		unwatch()
		fn()
		return func() {}
	}
	return unwatch
}
