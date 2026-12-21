// store.go — persistent session store (ADR-005 MVP, task 5).
//
// Postgres-backed mirror of the in-memory userdata.SessionStore: same
// watcher semantics (fire outside the lock, "already gone -> fn immediately"
// race closer, identity-based unwatch), with the session rows persisted in
// sessions (0010_auth.sql). Tokens are 32 CSPRNG bytes (hex); only their
// SHA-256 hash is stored or compared (privacy rule, 0002/0010 precedent).
//
// This store will satisfy the userdata Sessions interface (task 6); the ctx
// signatures below are FINAL.

package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// SessionTTL is the sliding session lifetime: a session is alive while
	// last_seen_at + SessionTTL >= now() (the DB clock decides; design §5).
	SessionTTL = 30 * 24 * time.Hour

	// sessionTouchInterval coalesces last_seen_at writes: Lookup renews the
	// timestamp only when it is older than this, so a busy session writes at
	// most one renewal per hour instead of one per request.
	sessionTouchInterval = time.Hour

	// revokedMarkerRetention is how long a revoked-set marker survives before
	// the janitor sweep prunes it. A marked token is dead for good - its row
	// is deleted (Revoke) or expired (lazy delete / sweep) and never comes
	// back, because Issue mints a fresh random token - so the window only
	// bounds the map's growth. SessionTTL is generous against any future
	// OnRevoke call site that skips the Lookup-first invariant. (PR #65
	// review replaced the old wholesale-clear, which let a token revoked
	// before a sweep register a watcher that never fires afterwards.)
	revokedMarkerRetention = SessionTTL
)

// revokeWatcher wraps one revocation callback (a live WS socket) so the
// store can unregister it by identity — mirrors userdata.revokeWatcher.
type revokeWatcher struct {
	fn func()
}

// Store maps opaque bearer tokens to accounts, persisting them in the
// sessions table. The watchers map and the revoked set are in-process
// memory (single node): they make the revoke->watch race deterministic
// without a DB round trip in OnRevoke. All maps are keyed by the SHA-256
// hex digest of the token, NEVER the plaintext.
type Store struct {
	pool     *pgxpool.Pool
	mu       sync.Mutex
	watchers map[string][]*revokeWatcher
	revoked  map[string]time.Time // hash -> marked-revoked time (retention pruning)
}

// NewStore builds a session store over the given pool.
func NewStore(pool *pgxpool.Pool) *Store {
	return &Store{
		pool:     pool,
		watchers: make(map[string][]*revokeWatcher),
		revoked:  make(map[string]time.Time),
	}
}

// hashToken returns the SHA-256 hex digest of a bearer token — the sessions
// primary key form (0010_auth.sql). Every DB comparison and every in-memory
// map key uses it; the plaintext token only ever leaves Issue's return.
func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// Issue creates a session for the account and returns the bearer token
// (32 CSPRNG bytes, hex). deviceID "" is stored as NULL (user session); a
// non-empty deviceID marks a device session (0010_auth.sql).
func (s *Store) Issue(ctx context.Context, accountID uuid.UUID, deviceID string) (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf)
	if _, err := s.pool.Exec(ctx,
		`INSERT INTO sessions (token_hash, account_id, device_id) VALUES ($1, $2, nullif($3, ''))`,
		hashToken(token), accountID, deviceID); err != nil {
		return "", err
	}
	return token, nil
}

// Lookup resolves a bearer token to its account. The expiry check runs in
// the database (last_seen_at + SessionTTL >= now(), DB clock decides).
//
// A row that exists but is expired is deleted lazily HERE (with an expiry
// predicate: a concurrently renewed row is never killed), its hash recorded
// in the revoked set and its watchers fired - a live socket ends immediately
// instead of surviving until its next failed Lookup (PR #65 review, CWE-613).
// A later OnRevoke for that token likewise fires immediately.
//
// No error channel (task 6 interface): a database error fails CLOSED —
// (uuid.Nil, false) — because an auth check that cannot reach the database
// must not admit the session.
func (s *Store) Lookup(ctx context.Context, token string) (uuid.UUID, bool) {
	hash := hashToken(token)
	var accountID uuid.UUID
	err := s.pool.QueryRow(ctx,
		`SELECT account_id FROM sessions WHERE token_hash = $1 AND last_seen_at + $2::interval >= now()`,
		hash, SessionTTL).Scan(&accountID)
	if err == nil {
		// Alive: renew last_seen_at, write-coalesced in ONE statement —
		// only rows older than sessionTouchInterval are touched. A failed
		// renewal must not fail the (successful) lookup, so the error is
		// dropped; the janitor sweep bounds staleness either way.
		_, _ = s.pool.Exec(ctx,
			`UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND last_seen_at < now() - $2::interval`,
			hash, sessionTouchInterval)
		return accountID, true
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, false // DB error: fail closed
	}
	// No live row: distinguish EXPIRED (lazy delete + revoked mark) from
	// never-issued (plain false).
	var exists bool
	if err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM sessions WHERE token_hash = $1)`, hash).Scan(&exists); err != nil {
		return uuid.Nil, false
	}
	if exists {
		// Lazy delete WITH the expiry predicate (PR #65 review): a lookup
		// that renewed this row concurrently between the two statements is
		// NOT killed - RowsAffected 0 means the token is alive again, so no
		// revoked mark and no watcher fire.
		tag, err := s.pool.Exec(ctx,
			`DELETE FROM sessions WHERE token_hash = $1 AND last_seen_at + $2::interval < now()`,
			hash, SessionTTL)
		if err != nil {
			// Cleanup UNCONFIRMED: a failed DELETE proves nothing - the row
			// may have just been renewed by a concurrent lookup (PR #65
			// review, CodeRabbit store.go:152). Fail closed WITHOUT marking
			// or firing expiry watchers; the next Lookup or the janitor
			// sweep retries the cleanup.
			return uuid.Nil, false
		}
		if tag.RowsAffected() == 0 {
			return uuid.Nil, false // concurrently renewed: still alive
		}
		s.markRevoked(hash) // CONFIRMED dead: mark + fire watchers outside the lock
	}
	return uuid.Nil, false
}

// markRevoked records the hash in the revoked set (timestamped for the
// sweep's retention pruning) and fires its watchers OUTSIDE the lock. Every
// path that has proven a token dead (Revoke, lazy expiry, device revoke,
// janitor sweep) funnels through here, so watchers fire exactly once and a
// later OnRevoke short-circuits to fn immediately.
func (s *Store) markRevoked(hash string) {
	s.mu.Lock()
	s.revoked[hash] = time.Now()
	ws := s.watchers[hash]
	delete(s.watchers, hash)
	s.mu.Unlock()
	for _, w := range ws {
		w.fn() // outside the lock: fn cancels a socket context
	}
}

// Revoke drops a session (logout / token rotation) and fires its revocation
// watchers (markRevoked). The DELETE's error is RETURNED (PR #65 review): a
// failed delete leaves the row ALIVE, so the caller must surface the failure
// (the auth logout handler answers 500 and the client retries) instead of
// reporting a revocation that did not happen. On error the in-memory state
// is NOT touched - the token is still valid, so marking it revoked or killing
// its live sockets would be wrong; a retry re-runs the whole revoke.
func (s *Store) Revoke(ctx context.Context, token string) error {
	hash := hashToken(token)
	if _, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hash); err != nil {
		return err
	}
	s.markRevoked(hash)
	return nil
}

// RevokeDeviceSessions revokes every session bound to a device and fires
// their watchers via markRevoked (mirrors userdata.SessionStore). The
// DELETE's error is RETURNED and the in-memory state is untouched on failure
// (PR #65 review): the device-revoke handler answers 500 instead of
// reporting a revocation that did not happen.
//
// The DELETE runs inside a transaction and the watchers fire only AFTER
// Commit (PR #65 review, CodeRabbit store.go:212): with an autocommit
// DELETE ... RETURNING, a failure while reading the returned hashes would
// leave the rows committed but un-notified - a retry then deletes zero rows
// and the device's live sockets would never end. With the transaction a read
// failure rolls the delete back, so a retry revokes again. (The residual
// window - a failed Commit acknowledgment after the rows were applied -
// would need a durable revocation marker to close fully; the single-node
// MVP relies on the handler's 500 + client retry.)
// deviceID "" matches nothing: user sessions carry device_id NULL and
// NULL = "" is not true in SQL — a NULL-safe no-op (intended).
func (s *Store) RevokeDeviceSessions(ctx context.Context, deviceID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after Commit
	rows, err := tx.Query(ctx,
		`DELETE FROM sessions WHERE device_id = $1 RETURNING token_hash`, deviceID)
	if err != nil {
		return err
	}
	var hashes []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return err // rollback restores the rows: a retry revokes again
		}
		hashes = append(hashes, h)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, h := range hashes {
		s.markRevoked(h) // marks + fires watchers outside the lock, AFTER commit
	}
	return nil
}

// OnRevoke registers fn to run when the token is revoked. If the token was
// already revoked in THIS process (its hash is in the revoked set), fn runs
// IMMEDIATELY — the race closer mirrored from userdata.SessionStore.OnRevoke
// (a socket authenticated just before a revoke must not survive it). The
// returned func unregisters fn by identity; double-unwatch is a no-op.
//
// OnRevoke is synchronous and memory-only (no ctx, no DB) by design. Three
// deliberate deviations from the in-memory store (controller ruling R4):
//
//  1. "Already gone" is judged ONLY by the in-memory revoked set, never by a
//     synchronous DB check: a token that was never issued (or whose row was
//     already removed by the janitor sweep) registers a watcher that simply
//     never fires, instead of the in-memory store's "fn immediately". The
//     DB check would cost one query per socket connect.
//
//  2. Cross-node revokes are invisible: the revoked set and watchers live
//     in this process only (single-node MVP). A revoke executed on another
//     node does not fire this node's watchers.
//
//  3. Lazy DB expiry DOES fire live watchers (PR #65 review fix): when
//     Lookup or SweepExpired deletes an expired row it funnels the hash
//     through markRevoked — recorded in the revoked set AND watchers
//     registered BEFORE the expiry fire then. The closure is
//     CLEANUP-TRIGGERED, not deadline-triggered: no expiry timer exists,
//     so a responsive socket stays open until the next Lookup on that
//     token or a janitor sweep processes the expiry (automatic sweeping is
//     deferred - plan F7). (The old MVP edge documented here — watchers
//     keep waiting after lazy expiry — is gone.)
func (s *Store) OnRevoke(token string, fn func()) func() {
	hash := hashToken(token)
	s.mu.Lock()
	if _, marked := s.revoked[hash]; marked {
		s.mu.Unlock()
		fn()
		return func() {}
	}
	w := &revokeWatcher{fn: fn}
	s.watchers[hash] = append(s.watchers[hash], w)
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		ws := s.watchers[hash]
		for i, cur := range ws {
			if cur == w {
				s.watchers[hash] = append(ws[:i], ws[i+1:]...)
				break
			}
		}
		if len(s.watchers[hash]) == 0 {
			delete(s.watchers, hash)
		}
	}
}

// SweepExpired deletes every expired session row (last_seen_at + SessionTTL
// < now(), DB clock) and returns the number of deleted rows. Every deleted
// hash is funneled through markRevoked (recorded in the revoked set + its
// watchers fired): a live socket whose row just expired ends when the sweep
// processes it, not only on its next failed Lookup (PR #65 review,
// CWE-613). The DELETE runs inside a transaction and the watchers fire only
// AFTER Commit (PR #65 review, CodeRabbit store.go:212 sibling): with an
// autocommit DELETE ... RETURNING, a failure while reading the returned
// hashes would leave the rows committed but un-notified - a retry then
// deletes zero rows and the live sockets would never end. With the
// transaction a read failure rolls the delete back, so the next sweep
// retries. The revoked set is NOT cleared wholesale - markers are pruned
// by age (revokedMarkerRetention) in pruneRevokedMarkers, so a token
// revoked before the sweep still short-circuits OnRevoke correctly after
// it (the wholesale clear registered watchers that never fired).
func (s *Store) SweepExpired(ctx context.Context) (int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after Commit
	rows, err := tx.Query(ctx,
		`DELETE FROM sessions WHERE last_seen_at + $1::interval < now() RETURNING token_hash`,
		SessionTTL)
	if err != nil {
		return 0, err
	}
	var hashes []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return 0, err // rollback restores the rows: the next sweep retries
		}
		hashes = append(hashes, h)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	for _, h := range hashes {
		s.markRevoked(h) // marks + fires watchers outside the lock, AFTER commit
	}
	s.pruneRevokedMarkers()
	return len(hashes), nil
}

// pruneRevokedMarkers drops revoked-set markers older than
// revokedMarkerRetention (PR #65 review: bounded map growth without the
// wholesale-clear hole). A marked token stays dead for good either way -
// its row is deleted or expired and never comes back (Issue mints a fresh
// random token) - so the retention window only bounds memory; a later
// OnRevoke for an un-marked hash simply registers a watcher that no future
// event will fire, which the janitor sweep re-covers (the row is gone by
// then, and every expiry path fires watchers via markRevoked).
func (s *Store) pruneRevokedMarkers() {
	cutoff := time.Now().Add(-revokedMarkerRetention)
	s.mu.Lock()
	for h, marked := range s.revoked {
		if marked.Before(cutoff) {
			delete(s.revoked, h)
		}
	}
	s.mu.Unlock()
}
