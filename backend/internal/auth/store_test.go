// store_test.go covers the persistent session store (ADR-005 MVP, task 5):
// issue/lookup roundtrip, hash-only storage, sliding TTL with lazy expiry,
// touch coalescing, revoke watchers (in-memory semantics mirrored from
// userdata.SessionStore), device-scoped revoke, and the janitor sweep.
package auth

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// newTestAccount creates a fresh account for a Store test and registers
// cleanup: the account's sessions first (FK), then the account itself.
func newTestAccount(t *testing.T) uuid.UUID {
	t.Helper()
	email := "store-" + uuid.New().String() + "@example.com"
	accountID, _, err := getOrCreateAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("getOrCreateAccountByEmail: %v", err)
	}
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM sessions WHERE account_id = $1`, accountID)
		mustExec(t, `DELETE FROM accounts WHERE email = $1`, email)
	})
	return accountID
}

// lastSeenAt reads the stored last_seen_at for a token hash.
func lastSeenAt(t *testing.T, tokenHash string) time.Time {
	t.Helper()
	var ts time.Time
	if err := testPool.QueryRow(context.Background(),
		`SELECT last_seen_at FROM sessions WHERE token_hash = $1`, tokenHash).Scan(&ts); err != nil {
		t.Fatalf("select last_seen_at: %v", err)
	}
	return ts
}

// dbNow reads the DB clock — the expiry authority (the app clock never
// decides lifetime).
func dbNow(t *testing.T) time.Time {
	t.Helper()
	var ts time.Time
	if err := testPool.QueryRow(context.Background(), `SELECT now()`).Scan(&ts); err != nil {
		t.Fatalf("select now(): %v", err)
	}
	return ts
}

// Issue -> Lookup resolves the same account; the token is 64 lowercase hex
// chars (32 CSPRNG bytes); unknown tokens do not resolve.
func TestStoreIssueLookupRoundtrip(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "device-roundtrip")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if !hex64.MatchString(token) {
		t.Fatalf("token = %q, want 64 lowercase hex chars", token)
	}

	got, ok := store.Lookup(ctx, token)
	if !ok || got != accountID {
		t.Fatalf("Lookup = (%v, %v), want (%v, true)", got, ok, accountID)
	}

	if _, ok := store.Lookup(ctx, strings.Repeat("ab", 32)); ok {
		t.Fatal("unknown token resolved to true")
	}
}

// The plaintext token never reaches the database: sessions.token_hash holds
// its SHA-256 hex digest only (privacy rule, 0002/0010 precedent).
func TestStoreTokenStoredAsHash(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "hash-check")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	var stored string
	if err := testPool.QueryRow(ctx,
		`SELECT token_hash FROM sessions WHERE account_id = $1`, accountID).Scan(&stored); err != nil {
		t.Fatalf("select token_hash: %v", err)
	}
	if stored == token {
		t.Fatal("plaintext token stored in sessions.token_hash")
	}
	if stored != sha256Hex(token) {
		t.Fatalf("token_hash = %q, want sha256 hex of the token", stored)
	}
}

// An expired session (last_seen_at + SessionTTL < now(), DB clock) fails
// Lookup AND its row is deleted lazily by the Lookup itself.
func TestStoreExpiredSession(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "expired")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	hash := sha256Hex(token)
	// 31 days > SessionTTL (30 days): seed the row as expired.
	mustExec(t, `UPDATE sessions SET last_seen_at = now() - interval '31 days' WHERE token_hash = $1`, hash)

	if got, ok := store.Lookup(ctx, token); ok {
		t.Fatalf("Lookup of expired session returned true (%v)", got)
	}

	// Lazy expiry: the expired row is gone from the DB.
	var count int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM sessions WHERE token_hash = $1`, hash).Scan(&count); err != nil {
		t.Fatalf("count expired rows: %v", err)
	}
	if count != 0 {
		t.Fatalf("expired row still present (count = %d), want lazy DELETE", count)
	}
}

// Touch coalescing (design §5): Lookup renews last_seen_at ONLY when it is
// older than sessionTouchInterval (1h).
func TestStoreTouchCoalescing(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	// (a) A fresh session is NOT touched: last_seen_at stays at issue time.
	fresh, err := store.Issue(ctx, accountID, "touch-fresh")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	freshHash := sha256Hex(fresh)
	before := lastSeenAt(t, freshHash)
	if _, ok := store.Lookup(ctx, fresh); !ok {
		t.Fatal("Lookup of fresh session returned false")
	}
	after := lastSeenAt(t, freshHash)
	if !after.Equal(before) {
		t.Fatalf("last_seen_at moved on a fresh Lookup: %v -> %v", before, after)
	}

	// (b) A stale-but-alive session (2h old) IS renewed to ~now().
	stale, err := store.Issue(ctx, accountID, "touch-stale")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	staleHash := sha256Hex(stale)
	mustExec(t, `UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_hash = $1`, staleHash)
	if _, ok := store.Lookup(ctx, stale); !ok {
		t.Fatal("Lookup of stale session returned false")
	}
	renewed := lastSeenAt(t, staleHash)
	now := dbNow(t)
	if now.Sub(renewed) > time.Minute {
		t.Fatalf("stale session not renewed to ~now(): renewed = %v, db now = %v", renewed, now)
	}
}

// Revoke fires the token's watchers exactly once and kills the session.
func TestStoreRevokeFiresWatchers(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "revoke-watchers")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	var calls int32
	store.OnRevoke(token, func() { atomic.AddInt32(&calls, 1) })
	if err := store.Revoke(ctx, token); err != nil {
		t.Fatalf("Revoke: %v", err)
	}
	if calls != 1 {
		t.Fatalf("watcher fired %d times, want 1", calls)
	}
	if _, ok := store.Lookup(ctx, token); ok {
		t.Fatal("revoked token still resolves")
	}
}

// A token revoked BEFORE OnRevoke registration fires fn synchronously (the
// in-memory store's "already gone -> fn immediately" race closer); the
// returned unwatch is a safe no-op and a second Revoke neither panics nor
// double-fires.
func TestStoreOnRevokeAfterRevokeFiresImmediately(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "revoke-first")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if err := store.Revoke(ctx, token); err != nil {
		t.Fatalf("Revoke: %v", err)
	}

	var calls int32
	unwatch := store.OnRevoke(token, func() { atomic.AddInt32(&calls, 1) })
	if calls != 1 {
		t.Fatalf("OnRevoke after Revoke did not fire fn synchronously (calls = %d, want 1)", calls)
	}
	unwatch() // safe no-op
	if err := store.Revoke(ctx, token); err != nil {
		t.Fatalf("second Revoke: %v", err)
	}
	if calls != 1 {
		t.Fatalf("fn fired %d times, want exactly 1", calls)
	}
}

// RevokeDeviceSessions kills every session of the device (watchers firing
// once each) and leaves the user session (device_id NULL) alive.
func TestStoreRevokeDeviceSessions(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	dev1, err := store.Issue(ctx, accountID, "dev-1")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	dev2, err := store.Issue(ctx, accountID, "dev-1")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	user, err := store.Issue(ctx, accountID, "")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	var dev1Calls, dev2Calls int32
	store.OnRevoke(dev1, func() { atomic.AddInt32(&dev1Calls, 1) })
	store.OnRevoke(dev2, func() { atomic.AddInt32(&dev2Calls, 1) })

	if err := store.RevokeDeviceSessions(ctx, "dev-1"); err != nil {
		t.Fatalf("RevokeDeviceSessions: %v", err)
	}

	if _, ok := store.Lookup(ctx, dev1); ok {
		t.Fatal("device session 1 survived RevokeDeviceSessions")
	}
	if _, ok := store.Lookup(ctx, dev2); ok {
		t.Fatal("device session 2 survived RevokeDeviceSessions")
	}
	if got, ok := store.Lookup(ctx, user); !ok || got != accountID {
		t.Fatalf("user session died: (%v, %v)", got, ok)
	}
	if dev1Calls != 1 || dev2Calls != 1 {
		t.Fatalf("device watchers fired %d/%d times, want 1/1", dev1Calls, dev2Calls)
	}
}

// SweepExpired deletes exactly the expired rows (DB clock) and reports the
// count; fresh sessions survive.
func TestStoreSweepExpired(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	fresh, err := store.Issue(ctx, accountID, "sweep-fresh")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	expired1 := sha256Hex("sweep-expired-1")
	expired2 := sha256Hex("sweep-expired-2")
	mustExec(t, `INSERT INTO sessions (token_hash, account_id, device_id, last_seen_at)
	              VALUES ($1, $2, NULL, now() - interval '31 days')`, expired1, accountID)
	mustExec(t, `INSERT INTO sessions (token_hash, account_id, device_id, last_seen_at)
	              VALUES ($1, $2, NULL, now() - interval '35 days')`, expired2, accountID)

	// n == 2 holds because no other test leaves expired rows behind: the
	// only 31d+ seed (TestStoreExpiredSession) is consumed by its Lookup's
	// lazy DELETE, and tests run sequentially without t.Parallel.
	n, err := store.SweepExpired(ctx)
	if err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}
	if n != 2 {
		t.Fatalf("SweepExpired = %d, want 2", n)
	}

	var count int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM sessions WHERE token_hash = ANY($1)`,
		[]string{expired1, expired2}).Scan(&count); err != nil {
		t.Fatalf("count swept rows: %v", err)
	}
	if count != 0 {
		t.Fatalf("expired rows still present after sweep: %d", count)
	}

	if got, ok := store.Lookup(ctx, fresh); !ok || got != accountID {
		t.Fatalf("fresh session died in sweep: (%v, %v)", got, ok)
	}
}

// Issue with deviceID "" stores device_id NULL (user session); Lookup works
// and RevokeDeviceSessions("") is a NULL-safe no-op.
func TestStoreDeviceIDNullable(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	hash := sha256Hex(token)

	var isNull bool
	if err := testPool.QueryRow(ctx,
		`SELECT device_id IS NULL FROM sessions WHERE token_hash = $1`, hash).Scan(&isNull); err != nil {
		t.Fatalf("select device_id: %v", err)
	}
	if !isNull {
		t.Fatal("device_id is not NULL for empty deviceID")
	}

	if got, ok := store.Lookup(ctx, token); !ok || got != accountID {
		t.Fatalf("Lookup of user session: (%v, %v)", got, ok)
	}

	// NULL = '' is not true in SQL: the empty-device revoke must match
	// nothing, so the user session survives.
	if err := store.RevokeDeviceSessions(ctx, ""); err != nil {
		t.Fatalf("RevokeDeviceSessions(\"\"): %v", err)
	}
	if got, ok := store.Lookup(ctx, token); !ok || got != accountID {
		t.Fatalf("user session died after RevokeDeviceSessions(\"\"): (%v, %v)", got, ok)
	}
}

// Unwatch unregisters the watcher (identity-based); double-unwatch is a
// no-op; a revoked-but-unwatched token must NOT fire the removed fn.
func TestStoreOnRevokeUnwatch(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "unwatch")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	var calls int32
	unwatch := store.OnRevoke(token, func() { atomic.AddInt32(&calls, 1) })
	unwatch()
	unwatch() // double-unwatch: no panic
	if err := store.Revoke(ctx, token); err != nil {
		t.Fatalf("Revoke: %v", err)
	}
	if calls != 0 {
		t.Fatalf("unwatched watcher fired %d times, want 0", calls)
	}
}

// Lazy expiry FIRES the token's watchers (PR #65 review, CWE-613): a live
// socket whose row just expired ends immediately instead of surviving until
// its next failed Lookup. The expired row is also marked revoked, so a
// LATER OnRevoke fires fn synchronously.
func TestStoreLazyExpiryFiresWatchers(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	token, err := store.Issue(ctx, accountID, "lazy-expiry")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	hash := sha256Hex(token)
	mustExec(t, `UPDATE sessions SET last_seen_at = now() - interval '31 days' WHERE token_hash = $1`, hash)

	var calls int32
	store.OnRevoke(token, func() { atomic.AddInt32(&calls, 1) })

	if _, ok := store.Lookup(ctx, token); ok {
		t.Fatal("Lookup of expired session returned true")
	}
	if calls != 1 {
		t.Fatalf("watcher fired %d times on lazy expiry, want 1", calls)
	}

	// The revoked mark survives the expiry: OnRevoke fires immediately.
	var later int32
	store.OnRevoke(token, func() { atomic.AddInt32(&later, 1) })
	if later != 1 {
		t.Fatalf("OnRevoke after lazy expiry did not fire fn synchronously (calls = %d, want 1)", later)
	}
}

// SweepExpired FIRES the watchers of every row it deletes (PR #65 review,
// CWE-613) and marks them revoked for later OnRevoke short-circuits.
func TestStoreSweepExpiredFiresWatchers(t *testing.T) {
	ctx := context.Background()
	accountID := newTestAccount(t)
	store := NewStore(testPool)

	expiredToken := "sweep-fire-" + uuid.New().String()
	hash := sha256Hex(expiredToken)
	mustExec(t, `INSERT INTO sessions (token_hash, account_id, device_id, last_seen_at)
	              VALUES ($1, $2, NULL, now() - interval '31 days')`, hash, accountID)

	var calls int32
	store.OnRevoke(expiredToken, func() { atomic.AddInt32(&calls, 1) })

	n, err := store.SweepExpired(ctx)
	if err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}
	if n < 1 {
		t.Fatalf("SweepExpired = %d, want >= 1 (the seeded expired row)", n)
	}
	if calls != 1 {
		t.Fatalf("watcher fired %d times on sweep, want 1", calls)
	}

	var later int32
	store.OnRevoke(expiredToken, func() { atomic.AddInt32(&later, 1) })
	if later != 1 {
		t.Fatalf("OnRevoke after sweep did not fire fn synchronously (calls = %d, want 1)", later)
	}
}

// pruneRevokedMarkers (via SweepExpired) drops markers older than
// revokedMarkerRetention but KEEPS fresh ones (PR #65 review replaced the
// wholesale clear: a token revoked moments before a sweep must still
// short-circuit OnRevoke).
func TestStoreSweepExpiredPrunesOldMarkers(t *testing.T) {
	ctx := context.Background()
	store := NewStore(testPool)

	freshToken := "marker-fresh-" + uuid.New().String()
	oldToken := "marker-old-" + uuid.New().String()
	if err := store.Revoke(ctx, freshToken); err != nil {
		t.Fatalf("Revoke fresh: %v", err)
	}
	if err := store.Revoke(ctx, oldToken); err != nil {
		t.Fatalf("Revoke old: %v", err)
	}
	// Backdate the old marker past the retention window.
	store.mu.Lock()
	store.revoked[hashToken(oldToken)] = time.Now().Add(-revokedMarkerRetention - time.Hour)
	store.mu.Unlock()

	if _, err := store.SweepExpired(ctx); err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}

	store.mu.Lock()
	_, freshKept := store.revoked[hashToken(freshToken)]
	_, oldKept := store.revoked[hashToken(oldToken)]
	store.mu.Unlock()
	if !freshKept {
		t.Fatal("fresh revoked marker was pruned by the sweep")
	}
	if oldKept {
		t.Fatal("old revoked marker survived the sweep (retention pruning broken)")
	}

	// The pruned token still fails closed: its row is gone, so Lookup is
	// false and OnRevoke simply registers a watcher (no future fire) -
	// the documented, accepted edge.
	if _, ok := store.Lookup(ctx, oldToken); ok {
		t.Fatal("pruned-marker token still resolves")
	}
}

// Revoke/RevokeDeviceSessions RETURN the DELETE error (PR #65 review): with
// an unreachable database the store must not panic and must surface the
// failure - the caller (logout / device-revoke handler) answers 500 and
// retries. On error the in-memory revoked state is NOT touched.
func TestStoreRevokeReturnsError(t *testing.T) {
	accountID := newTestAccount(t)
	// Issue on the REAL pool first: the dead-pool store must fail at the
	// DELETE, not at the seed.
	token, err := NewStore(testPool).Issue(context.Background(), accountID, "err-check")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	deadPool, err := pgxpool.New(context.Background(), "postgres://nopw@127.0.0.1:1/nopw")
	if err != nil {
		t.Fatalf("build dead pool: %v", err)
	}
	defer deadPool.Close()
	store := NewStore(deadPool)

	if err := store.Revoke(context.Background(), token); err == nil {
		t.Fatal("Revoke on an unreachable database returned nil, want error")
	}
	if err := store.RevokeDeviceSessions(context.Background(), "err-check"); err == nil {
		t.Fatal("RevokeDeviceSessions on an unreachable database returned nil, want error")
	}
}
