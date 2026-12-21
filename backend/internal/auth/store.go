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
	revoked  map[string]bool
}

// NewStore builds a session store over the given pool.
func NewStore(pool *pgxpool.Pool) *Store {
	return &Store{
		pool:     pool,
		watchers: make(map[string][]*revokeWatcher),
		revoked:  make(map[string]bool),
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
// A row that exists but is expired is deleted lazily HERE and its hash
// recorded in the revoked set, so a later OnRevoke for that token fires
// immediately instead of registering a watcher that would never fire (the
// row is gone; no future Revoke will come for it).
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
		// Best-effort lazy delete: the token is expired either way, so the
		// revoked mark happens regardless; a failed delete is retried by
		// the next Lookup or the janitor sweep.
		_, _ = s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hash)
		s.mu.Lock()
		s.revoked[hash] = true
		s.mu.Unlock()
	}
	return uuid.Nil, false
}

// Revoke drops a session (logout / token rotation) and fires its revocation
// watchers OUTSIDE the lock (mirrors userdata.SessionStore.Revoke: fn
// cancels a socket context and must not run under the store mutex). The
// hash is recorded in the revoked set whether or not a row existed, so a
// later OnRevoke fires immediately instead of registering a watcher that
// would never fire. No error channel (task 6 interface): the DELETE is
// best-effort — a failed delete leaves the row until the janitor sweep,
// while the in-memory revocation still fires watchers and blocks future
// OnRevoke registrations in this process.
func (s *Store) Revoke(ctx context.Context, token string) {
	hash := hashToken(token)
	_, _ = s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hash)
	s.mu.Lock()
	s.revoked[hash] = true
	ws := s.watchers[hash]
	delete(s.watchers, hash)
	s.mu.Unlock()
	for _, w := range ws {
		w.fn() // outside the lock: fn cancels a socket context
	}
}

// RevokeDeviceSessions revokes every session bound to a device and fires
// their watchers outside the lock (mirrors userdata.SessionStore).
// deviceID "" matches nothing: user sessions carry device_id NULL and
// NULL = "" is not true in SQL — a NULL-safe no-op (intended).
func (s *Store) RevokeDeviceSessions(ctx context.Context, deviceID string) {
	rows, err := s.pool.Query(ctx,
		`DELETE FROM sessions WHERE device_id = $1 RETURNING token_hash`, deviceID)
	if err != nil {
		return // no error channel (task 6 interface): best-effort
	}
	defer rows.Close()
	var hashes []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			continue
		}
		hashes = append(hashes, h)
	}
	if err := rows.Err(); err != nil {
		return
	}
	s.mu.Lock()
	var ws []*revokeWatcher
	for _, h := range hashes {
		s.revoked[h] = true
		ws = append(ws, s.watchers[h]...)
		delete(s.watchers, h)
	}
	s.mu.Unlock()
	for _, w := range ws {
		w.fn() // outside the lock: fn cancels a socket context
	}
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
//  3. Lazy DB expiry does not fire live watchers: when Lookup deletes an
//     expired row it records the hash in the revoked set (so a LATER
//     OnRevoke fires immediately), but watchers registered BEFORE the expiry
//     keep waiting — such a socket ends on its next failed Lookup instead.
func (s *Store) OnRevoke(token string, fn func()) func() {
	hash := hashToken(token)
	s.mu.Lock()
	if s.revoked[hash] {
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
// < now(), DB clock) and returns the number of deleted rows. It then clears
// the revoked set WHOLESALE.
//
// MVP edge (documented, accepted): clearing the set wholesale means a token
// that was revoked before the sweep, then unwatched, then passed to
// OnRevoke AFTER the sweep registers a watcher that never fires (the row is
// gone; no future Revoke will come for it). Otherwise the revoked entries
// would live at most TTL anyway (a revoked token is either deleted by Revoke
// or expires lazily within SessionTTL), so the set stays bounded and the
// janitor sweep is its natural GC point.
func (s *Store) SweepExpired(ctx context.Context) (int, error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM sessions WHERE last_seen_at + $1::interval < now()`, SessionTTL)
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	s.revoked = make(map[string]bool)
	s.mu.Unlock()
	return int(tag.RowsAffected()), nil
}
