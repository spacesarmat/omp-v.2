package userdata

// Task 4.3: the authenticated HTTP/WS surface of the sync domain - session
// store (account_id ONLY from the session, ADR-005), per-account push rate
// limit, the WS notification hub (userdata.changed {seq}; pull stays the
// source of truth per spec «Контракт /v1/sync/*») and the deletion audit sink.
//
// Production wiring (device_tokens / login issuing sessions, durable audit
// sink, platform WS transport) is a follow-up task; this file defines the
// server-side contracts the transport layer plugs into.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
)

// ---- WS event contract ----

// EventUserDataChanged is the only WS notification (spec: WS /v1/events
// carries the notice only; the client then pulls - WS never delivers data).
const EventUserDataChanged = "userdata.changed"

// Event is the WS frame payload: {"event":"userdata.changed","seq":<n>}.
type Event struct {
	Event string `json:"event"`
	Seq   int64  `json:"seq"`
}

// ---- sessions (Bearer token -> account) ----

// Sessions resolves user-session bearers for the authenticated surface.
// Production implementation: auth.Store (persistent, ADR-005 MVP);
// the in-memory SessionStore below serves as the test double.
type Sessions interface {
	Issue(ctx context.Context, accountID uuid.UUID, deviceID string) (string, error)
	Lookup(ctx context.Context, token string) (uuid.UUID, bool)
	Revoke(ctx context.Context, token string) error
	RevokeDeviceSessions(ctx context.Context, deviceID string) error
	OnRevoke(token string, fn func()) func()
}

type sessionEntry struct {
	accountID uuid.UUID
	deviceID  string
	createdAt time.Time
}

// SessionStore maps opaque bearer tokens to accounts. Tokens are 32 CSPRNG
// bytes (hex). In-memory for task 4.3; production issuance lives behind
// device_tokens / login (follow-up).
//
// It implements Sessions. The ctx parameters exist for interface
// compatibility (auth.Store needs them for Postgres) and are IGNORED here:
// the in-memory store has no I/O.
type SessionStore struct {
	mu       sync.Mutex
	sessions map[string]sessionEntry
	watchers map[string][]*revokeWatcher
}

// revokeWatcher wraps one revocation callback (a live WS socket) so the
// store can unregister it by identity.
type revokeWatcher struct {
	fn func()
}

// NewSessionStore builds an empty session store.
func NewSessionStore() *SessionStore {
	return &SessionStore{
		sessions: make(map[string]sessionEntry),
		watchers: make(map[string][]*revokeWatcher),
	}
}

// Issue creates a session for the account and returns the bearer token.
// ctx is ignored (Sessions interface; see SessionStore).
func (s *SessionStore) Issue(_ context.Context, accountID uuid.UUID, deviceID string) (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions[token] = sessionEntry{accountID: accountID, deviceID: deviceID, createdAt: time.Now().UTC()}
	return token, nil
}

// Lookup resolves a bearer token to its account. Unknown tokens are false.
// ctx is ignored (Sessions interface; see SessionStore).
func (s *SessionStore) Lookup(_ context.Context, token string) (uuid.UUID, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.sessions[token]
	if !ok {
		return uuid.UUID{}, false
	}
	return e.accountID, true
}

// Revoke drops a session (logout / token rotation) and fires its revocation
// watchers, so live sockets (WS /v1/events) end their session instead of
// keeping a revoked account's notifications (Greptile PR #43 P1). The
// in-memory double has no I/O and always returns nil (error channel exists
// for interface compatibility with auth.Store, PR #65 review).
// ctx is ignored (Sessions interface; see SessionStore).
func (s *SessionStore) Revoke(_ context.Context, token string) error {
	s.mu.Lock()
	delete(s.sessions, token)
	ws := s.watchers[token]
	delete(s.watchers, token)
	s.mu.Unlock()
	for _, w := range ws {
		w.fn() // outside the lock: fn cancels a socket context
	}
	return nil
}

// OnRevoke registers fn to run when the token is revoked. If the token is
// already gone, fn runs IMMEDIATELY - this closes the race between auth and
// registration (a socket authenticated just before a revoke must not
// survive it). The returned func unregisters fn; call it when the socket
// closes. Double-unregister is a no-op.
func (s *SessionStore) OnRevoke(token string, fn func()) func() {
	s.mu.Lock()
	if _, alive := s.sessions[token]; !alive {
		s.mu.Unlock()
		fn()
		return func() {}
	}
	w := &revokeWatcher{fn: fn}
	s.watchers[token] = append(s.watchers[token], w)
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		ws := s.watchers[token]
		for i, cur := range ws {
			if cur == w {
				s.watchers[token] = append(ws[:i], ws[i+1:]...)
				break
			}
		}
		if len(s.watchers[token]) == 0 {
			delete(s.watchers, token)
		}
	}
}

// RevokeDeviceSessions revokes every session bound to a device: a device
// revoke (task 6) must not leave the device's own sessions alive. The
// sessions map is in-memory and bounded by its issuers' lifetime, so the
// full scan under the mutex is acceptable (plan task 6); watchers fire
// outside the lock, exactly like Revoke. The in-memory double always
// returns nil (error channel for interface compatibility with auth.Store).
// ctx is ignored (Sessions interface; see SessionStore).
func (s *SessionStore) RevokeDeviceSessions(_ context.Context, deviceID string) error {
	s.mu.Lock()
	var ws []*revokeWatcher
	for token, e := range s.sessions {
		if e.deviceID == deviceID {
			ws = append(ws, s.watchers[token]...)
			delete(s.sessions, token) // deleting during range is safe in Go
			delete(s.watchers, token)
		}
	}
	s.mu.Unlock()
	for _, w := range ws {
		w.fn() // outside the lock: fn cancels a socket context
	}
	return nil
}

// ---- push rate limit ----

// DefaultPushLimitPerMin is the default per-account push budget (plan 4.3:
// «например, 60/мин»). Over budget the server answers 429 + Retry-After.
const DefaultPushLimitPerMin = 60

// DefaultBootstrapLimitPerMin is the default per-account bootstrap budget.
// Bootstrap reads the account's WHOLE snapshot (one repeatable-read scan +
// full marshal), so it gets a deliberately stricter budget than push: one
// session must not be able to loop full scans of its own data (Greptile
// PR #43 P2). Over budget: 429 + Retry-After, like push.
const DefaultBootstrapLimitPerMin = 10

// DefaultWipeLimitPerMin is the default per-account budget for
// DELETE /v1/userdata - the strictest on the sync surface. A wipe is the
// most expensive state-changing op (one transaction, the account advisory
// lock, 13 DELETEs + the audit INSERT) and a legitimate client triggers it
// rarely (a user privacy action), so a handful per minute is generous.
// Idempotence does NOT make the endpoint flood-safe: every request holds a
// pool connection for the transaction's lifetime (Greptile PR #46 P2).
// Over budget: 429 + Retry-After, like push/bootstrap.
const DefaultWipeLimitPerMin = 3

// DefaultPollLimitPerIP / DefaultCancelLimitPerIP are the default per-IP
// budgets for the UNAUTHENTICATED pairing read/cancel surface (Greptile PR
// #61: poll and cancel had no rate limit while start/preview/approve had
// one). Poll is a cheap status read and cancel a guarded transition, but
// both hit PostgreSQL on every request and cancel can be replayed with a
// stolen poll secret, so both get the same strict per-IP budget as start
// (owner decision H, 2026-12-18: 5/min/IP, key = RemoteAddr, XFF not
// trusted). Over budget: 429 + Retry-After, like the other pairing limits.
const (
	DefaultPollLimitPerIP   = 5
	DefaultCancelLimitPerIP = 5
)

// pushWindow is one fixed-window counter.
type pushWindow struct {
	count   int
	resetAt time.Time
}

// PushLimiter is a fixed-window per-account rate limiter for POST /v1/sync/push.
type PushLimiter struct {
	mu        sync.Mutex
	limit     int
	window    time.Duration
	windows   map[uuid.UUID]*pushWindow
	nextSweep time.Time
}

// NewPushLimiter builds a limiter: at most limit requests per window per account.
func NewPushLimiter(limit int, window time.Duration) *PushLimiter {
	return &PushLimiter{limit: limit, window: window, windows: make(map[uuid.UUID]*pushWindow)}
}

// Allow reports whether the account may push now and, when it may not, how
// long until the window resets.
func (l *PushLimiter) Allow(accountID uuid.UUID) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	// Lazy sweep keeps the map bounded for long-lived processes. The full
	// scan is TIME-GATED to at most once per window: a map over the 4096
	// threshold must not make every request - including rate-limited ones -
	// pay an O(n) pass under the lock (CodeRabbit PR #43). Between sweeps
	// the map stays bounded by the accounts active within one window, and
	// the per-account expiry check below still reclaims each window on reuse.
	if len(l.windows) > 4096 && now.After(l.nextSweep) {
		for id, w := range l.windows {
			if now.After(w.resetAt) {
				delete(l.windows, id)
			}
		}
		l.nextSweep = now.Add(l.window)
	}
	w, ok := l.windows[accountID]
	if !ok || now.After(w.resetAt) {
		w = &pushWindow{resetAt: now.Add(l.window)}
		l.windows[accountID] = w
	}
	if w.count >= l.limit {
		return false, w.resetAt.Sub(now)
	}
	w.count++
	return true, 0
}

// ---- deletion audit ----

// DeletionAuditEntry records that a deletion was committed. It MUST carry
// account/entity/seq/timestamp only - never personal data (privacy rule;
// plan 4.4 adds the log-hygiene test).
type DeletionAuditEntry struct {
	AccountID uuid.UUID `json:"accountId"`
	Entity    string    `json:"entity"`
	Seq       int64     `json:"seq"`
	At        time.Time `json:"at"`
}

// DeletionAuditor is the deletion audit sink. Record is called AFTER the
// push commit: entries are buffered inside the transaction and discarded on
// rollback, so the sink never sees a deletion that was not committed. A
// failure after the commit surfaces as a *PostCommitAuditError carrying the
// committed push result - the committed deletions stand, the transport still
// publishes the change notice, and an opId retry is idempotent.
type DeletionAuditor interface {
	Record(entry DeletionAuditEntry) error
}

// MemoryDeletionAuditor is the in-memory sink used by tests (durable sink
// wiring is a follow-up with task 4.4).
type MemoryDeletionAuditor struct {
	mu      sync.Mutex
	entries []DeletionAuditEntry
}

// NewMemoryDeletionAuditor builds an empty in-memory auditor.
func NewMemoryDeletionAuditor() *MemoryDeletionAuditor { return &MemoryDeletionAuditor{} }

// Record appends the entry (never fails).
func (m *MemoryDeletionAuditor) Record(entry DeletionAuditEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.entries = append(m.entries, entry)
	return nil
}

// Entries returns a snapshot copy of the recorded entries.
func (m *MemoryDeletionAuditor) Entries() []DeletionAuditEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]DeletionAuditEntry, len(m.entries))
	copy(out, m.entries)
	return out
}

// ---- WS hub ----

// hubSubscriber is one connected client's notification queue.
type hubSubscriber struct {
	ch chan Event
}

const hubQueueDepth = 16

// Connection caps for the WS event hub (Greptile PR #43 P2: without a cap,
// one valid token can pile up sockets - goroutines, hub slots and buffers -
// until the server is exhausted). The caps are checked BEFORE the upgrade,
// so an over-cap client never gets a connection. Per account: phones, TVs
// and desktops of one account stay far below the limit; the global cap
// bounds the whole process. Task 4.3 defaults - tune with load tests.
const (
	hubMaxConnsPerAccount = 8
	hubMaxTotalConns      = 1024
)

// ErrTooManyConnections reports that a hub connection cap (per account or
// server-wide) is reached. The WS handshake maps it to 503.
var ErrTooManyConnections = errors.New("userdata: too many connections")

// Hub fans out per-account WS notifications. Publish is non-blocking: a slow
// subscriber's event is DROPPED - notifications are advisory (spec: the
// periodic pull is the backstop and the source of truth).
type Hub struct {
	mu    sync.Mutex
	subs  map[uuid.UUID]map[*hubSubscriber]struct{}
	total int // live subscribers across all accounts
}

// NewHub builds an empty hub.
func NewHub() *Hub { return &Hub{subs: make(map[uuid.UUID]map[*hubSubscriber]struct{})} }

// Subscribe registers a notification subscriber; the returned cancel func
// unregisters it and closes the channel. It fails with
// ErrTooManyConnections when the per-account or the server-wide cap is
// reached - the caller must reject the handshake BEFORE the upgrade.
func (h *Hub) Subscribe(accountID uuid.UUID) (<-chan Event, func(), error) {
	sub := &hubSubscriber{ch: make(chan Event, hubQueueDepth)}
	h.mu.Lock()
	set := h.subs[accountID]
	if len(set) >= hubMaxConnsPerAccount || h.total >= hubMaxTotalConns {
		h.mu.Unlock()
		return nil, nil, ErrTooManyConnections
	}
	if set == nil {
		set = make(map[*hubSubscriber]struct{})
		h.subs[accountID] = set
	}
	set[sub] = struct{}{}
	h.total++
	h.mu.Unlock()
	return sub.ch, func() {
		h.mu.Lock()
		if set, ok := h.subs[accountID]; ok {
			delete(set, sub)
			if len(set) == 0 {
				delete(h.subs, accountID)
			}
		}
		h.total--
		h.mu.Unlock()
		close(sub.ch)
	}, nil
}

// Publish delivers ev to every subscriber of the account (drop-on-full).
func (h *Hub) Publish(accountID uuid.UUID, ev Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs[accountID] {
		select {
		case sub.ch <- ev:
		default: // advisory semantics: never block a push on a slow client
		}
	}
}

// LiveConnections returns the number of live WS sockets currently subscribed
// for the account. It backs the devices count of GET /v1/sync/state (the
// spec defines devices as the account's live WS connections). The count is
// per-process, consistent with the hub connection caps.
func (h *Hub) LiveConnections(accountID uuid.UUID) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs[accountID])
}

// ---- HTTP handler ----

// Handler serves the authenticated sync surface:
//
//	POST   /v1/sync/push      (session + rate limit)
//	GET    /v1/sync/pull      (session)
//	POST   /v1/sync/bootstrap (session)
//	DELETE /v1/userdata       (session; task 4.4 privacy wipe)
//	GET    /v1/events         (WS, session on the handshake)
//
// The account is resolved ONLY from the bearer session (ADR-005): any
// accountId/account_id key in a request body is ignored (PushRequest has no
// such field, so smuggling is structurally impossible).
type Handler struct {
	svc              *Service
	sessions         Sessions
	pushLimiter      *PushLimiter
	bootstrapLimiter *PushLimiter
	wipeLimiter      *PushLimiter
	// registerLimiter throttles POST /v1/devices/register per account
	// (ADR-030 phase 3, owner decision 5: 10/min - the same fixed-window
	// PushLimiter as push/bootstrap/wipe).
	registerLimiter *PushLimiter
	hub             *Hub
	mux             *http.ServeMux
	// pairing serves the unauthenticated /v1/pairing/* surface (task 4.8).
	pairing *PairingService
	// startLimiter / previewLimiter / approveLimiter / pollLimiter /
	// cancelLimiter throttle the pairing endpoints (task 5 wires the routes;
	// the fields and the NewHandler params are fixed here so the signature
	// stays stable). pollLimiter/cancelLimiter landed with the PR #61
	// Greptile finding: the unauthenticated read/cancel surface had no
	// budget while start/preview/approve did.
	startLimiter   *IPLimiter
	previewLimiter *IPLimiter
	approveLimiter *IPLimiter
	pollLimiter    *IPLimiter
	cancelLimiter  *IPLimiter
	// devices serves the /v1/devices surface (task 6): session-only list +
	// revoke; the device-token actor routing lands in task 7. ADR-030 phase
	// 3 extends it with POST /v1/devices/register (session-only, throttled
	// by registerLimiter).
	devices *DeviceRegistry
	// mdns/mdnsLimiter back the ADR-033 discovery instances endpoint (the
	// handler lives in its own file, allowlisted by the plan-4.6 grep gate):
	// a nil bridge means the opt-in backend mDNS bridge is off and the
	// endpoint answers 404. Set via SetMDNS; the field-not-param posture
	// mirrors wsKeepaliveInterval.
	mdns        *mdnsbridge.Bridge
	mdnsLimiter *PushLimiter
	// wsKeepaliveInterval / wsPongTimeout drive the /v1/events keepalive:
	// one ping per interval, and a peer that misses the pong window (dead or
	// silently gone) has its socket closed (Greptile PR #43 P2: without an
	// idle timeout a silent client holds goroutines, a hub slot and buffers
	// forever). Fields, not params, so tests can shorten them.
	wsKeepaliveInterval time.Duration
	wsPongTimeout       time.Duration
}

// NewHandler wires the sync HTTP surface.
func NewHandler(svc *Service, sessions Sessions, pushLimiter *PushLimiter, bootstrapLimiter *PushLimiter, wipeLimiter *PushLimiter, registerLimiter *PushLimiter, hub *Hub, pairing *PairingService, startLimiter *IPLimiter, previewLimiter *IPLimiter, approveLimiter *IPLimiter, pollLimiter *IPLimiter, cancelLimiter *IPLimiter, devices *DeviceRegistry) *Handler {
	h := &Handler{
		svc:                 svc,
		sessions:            sessions,
		pushLimiter:         pushLimiter,
		bootstrapLimiter:    bootstrapLimiter,
		wipeLimiter:         wipeLimiter,
		registerLimiter:     registerLimiter,
		hub:                 hub,
		pairing:             pairing,
		startLimiter:        startLimiter,
		previewLimiter:      previewLimiter,
		approveLimiter:      approveLimiter,
		pollLimiter:         pollLimiter,
		cancelLimiter:       cancelLimiter,
		devices:             devices,
		wsKeepaliveInterval: wsKeepaliveIntervalDefault,
		wsPongTimeout:       wsPongTimeoutDefault,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/sync/push", h.handlePush)
	mux.HandleFunc("GET /v1/sync/pull", h.handlePull)
	mux.HandleFunc("POST /v1/sync/bootstrap", h.handleBootstrap)
	mux.HandleFunc("GET /v1/sync/state", h.handleSyncState)
	mux.HandleFunc("DELETE /v1/userdata", h.handleWipeUserData)
	mux.HandleFunc("GET /v1/events", h.handleEvents)
	// Pairing surface (task 4.8). The literal start/preview/approve routes win
	// over the {pairingId} wildcard by Go 1.22+ ServeMux precedence.
	mux.HandleFunc("POST /v1/pairing/start", h.handlePairingStart)
	mux.HandleFunc("GET /v1/pairing/preview", h.handlePairingPreview)
	mux.HandleFunc("POST /v1/pairing/approve", h.handlePairingApprove)
	mux.HandleFunc("POST /v1/pairing/{pairingId}/cancel", h.handlePairingCancel)
	mux.HandleFunc("GET /v1/pairing/{pairingId}", h.handlePairingPoll)
	// Device registry: GET list is session-only (owner decision п.6); DELETE
	// accepts both kinds - a session revokes any device of the account, a
	// device token revokes only its own (task 7 actor routing).
	mux.HandleFunc("GET /v1/devices", h.handleDevicesList)
	mux.HandleFunc("DELETE /v1/devices/{deviceId}", h.handleDeviceRevoke)
	// ADR-030 phase 3: session-only device registration. The literal route
	// wins over the {deviceId} wildcard by Go 1.22+ ServeMux precedence;
	// a device-token principal is rejected with 403 BEFORE the body read.
	mux.HandleFunc("POST /v1/devices/register", h.handleDeviceRegister)
	// ADR-033 discovery endpoint: always registered; a nil bridge (default,
	// bridge flag off) answers 404 - the endpoint is simply unavailable.
	h.registerInstancesRoute(mux)
	h.mux = mux
	return h
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.mux.ServeHTTP(w, r) }

const bearerPrefix = "Bearer "

// clientVersionHeader carries the client's self-declared app version on
// push requests (ADR-030 phase 3, D5.2/F4): it gates the deviceId
// verification in Service.Push. Absent or old = legacy behavior (the gate
// stays off for that client - dark launch).
const clientVersionHeader = "X-Client-Version"

// auth resolves the request's bearer token to an account. It also returns
// the token itself: /v1/events needs it to watch session revocation.
// SESSION-ONLY: surfaces outside the device-token sync subset (privacy wipe,
// pairing preview/approve, GET /v1/devices) stay on auth - a device token
// never authenticates them (owner decision п.6).
func (h *Handler) auth(r *http.Request) (account uuid.UUID, token string, ok bool) {
	hdr := r.Header.Get("Authorization")
	if !strings.HasPrefix(hdr, bearerPrefix) {
		return uuid.UUID{}, "", false
	}
	token = strings.TrimSpace(hdr[len(bearerPrefix):])
	if token == "" {
		return uuid.UUID{}, "", false
	}
	account, ok = h.sessions.Lookup(r.Context(), token)
	return account, token, ok
}

// authPrincipal is the server-side identity a request authenticates to
// (task 4.8, owner decision п.6): a user session or a paired device's token.
// Kind selects the scope rules - the sync subset accepts both; every other
// surface stays session-only via auth.
type authPrincipal struct {
	Kind      string // authKindSession | authKindDevice
	AccountID uuid.UUID
	DeviceID  uuid.UUID // the device-token's device; zero for sessions
	ProfileID uuid.UUID // the device-token's server-bound profile; zero for sessions
}

const (
	authKindSession = "session"
	authKindDevice  = "device"
)

// authSync failure sentinels. errAuthUnauthorized covers a missing,
// malformed, unknown or revoked bearer (401); errAuthInfra covers a FAILURE
// OF THE TOKEN BACKEND itself (pool/network) - callers must answer that as
// 5xx so the client retries with the same bearer instead of treating a
// healthy credential as dead and re-pairing (CodeRabbit PR #61 wave-3 Minor).
var (
	errAuthUnauthorized = errors.New("userdata: unauthorized")
	errAuthInfra        = errors.New("userdata: auth backend failure")
)

// authSync resolves the request's bearer for the SYNC subset: a user session
// first, then an active device token. It also returns the raw token -
// /v1/events needs it to watch revocation (session or device). A revoked,
// unknown or malformed bearer fails closed as errAuthUnauthorized; a
// token-backend failure returns a wrapped errAuthInfra instead (the two map
// onto 401 and 5xx respectively - writeAuthError).
func (h *Handler) authSync(r *http.Request) (authPrincipal, string, error) {
	hdr := r.Header.Get("Authorization")
	if !strings.HasPrefix(hdr, bearerPrefix) {
		return authPrincipal{}, "", errAuthUnauthorized
	}
	token := strings.TrimSpace(hdr[len(bearerPrefix):])
	if token == "" {
		return authPrincipal{}, "", errAuthUnauthorized
	}
	if accountID, ok := h.sessions.Lookup(r.Context(), token); ok {
		return authPrincipal{Kind: authKindSession, AccountID: accountID}, token, nil
	}
	info, err := h.devices.VerifyToken(r.Context(), token)
	if err != nil {
		if errors.Is(err, errDeviceTokenInvalid) {
			return authPrincipal{}, "", errAuthUnauthorized
		}
		// Pool/network failure: NOT an invalid credential. errors.Join keeps
		// the sentinel for errors.Is and the cause in the message.
		return authPrincipal{}, "", errors.Join(errAuthInfra, err)
	}
	return authPrincipal{
		Kind:      authKindDevice,
		AccountID: info.AccountID,
		DeviceID:  info.DeviceID,
		ProfileID: info.ProfileID,
	}, token, nil
}

// writeAuthError maps an authSync failure onto the wire contract: a dead or
// missing credential is 401 "unauthorized"; a token-backend failure is 500
// "internal" (the handler's generic 5xx) so the client can retry with the
// same bearer instead of re-pairing (CodeRabbit PR #61 wave-3 Minor).
func writeAuthError(w http.ResponseWriter, err error) {
	if errors.Is(err, errAuthInfra) {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeError(w, http.StatusUnauthorized, "unauthorized")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

// writeDecodeError maps a push-body decode failure onto the client contract:
// the capped reader fails with *http.MaxBytesError when the wire body is over
// the cap - a SIZE violation (413), not a malformed body (400) (Greptile /
// CodeRabbit PR #43).
func writeDecodeError(w http.ResponseWriter, err error) {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		writeError(w, http.StatusRequestEntityTooLarge, "body_too_large")
	} else {
		writeError(w, http.StatusBadRequest, "invalid_body")
	}
}

// pairingSecretHeader carries the one-time poll secret on GET /v1/pairing/{id}.
const pairingSecretHeader = "X-Pairing-Secret"

// handlePairingPoll serves GET /v1/pairing/{pairingId}. The poll secret is the
// ONLY credential (this surface is unauthenticated). Every "not available"
// outcome - unknown id, malformed id, missing/wrong secret, grace expired -
// collapses onto 404 pairing_not_found with an identical body, so the gate
// cannot reveal whether a pairing exists (spec pairing rule; CWE-287 family).
// Only infrastructure failures return 500. Rate limit: pollLimiter by client
// IP (Greptile PR #61: the unauthenticated read surface had no budget while
// start/preview/approve did; 5/min/IP, owner decision H).
func (h *Handler) handlePairingPoll(w http.ResponseWriter, r *http.Request) {
	// CodeRabbit PR #61 wave-4 Minor: the approved poll response carries the
	// bearer deviceToken. no-store goes on EVERY outcome (the header is set
	// before any write): a shared cache keyed by URL must never store the
	// credential. start/approve are POST (not cacheable per RFC 9111), so
	// poll is the only GET surface on the pairing path that needs this.
	w.Header().Set("Cache-Control", "no-store")
	// Rate limit BEFORE anything else: the limiter is the cheapest gate on
	// an unauthenticated surface (same posture as start).
	if allowed, retry := h.pollLimiter.Allow(clientIP(r)); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	// Malformed id: reject as not-found WITHOUT a DB hit (a non-uuid path
	// value would otherwise surface as a 500-class cast error, which would
	// itself differentiate the malformed case).
	pairingID, err := uuid.Parse(r.PathValue("pairingId"))
	if err != nil {
		writeError(w, http.StatusNotFound, "pairing_not_found")
		return
	}
	res, err := h.pairing.Poll(r.Context(), pairingID.String(), r.Header.Get(pairingSecretHeader))
	if err != nil {
		if errors.Is(err, errPairingNotFound) {
			writeError(w, http.StatusNotFound, "pairing_not_found")
			return
		}
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// clientIP extracts the client IP for the pairing rate-limit keys. The port
// is stripped: an ephemeral source port would fragment the per-IP budget.
// X-Forwarded-For is NOT trusted (owner decision 2026-12-18; see iplimiter.go
// for the reverse-proxy limitation and its follow-up).
func clientIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// startRequest is the POST /v1/pairing/start body. deviceName and platform
// are REQUIRED (the pairing row stores them NOT NULL and the phone's preview
// shows them to the user before approving); appVersion is optional.
type startRequest struct {
	DeviceName string `json:"deviceName"`
	Platform   string `json:"platform"`
	AppVersion string `json:"appVersion"`
}

// handlePairingStart serves POST /v1/pairing/start (spec pairing contract;
// tracker 4.8). Unauthenticated BY DESIGN: the TV has no credentials before
// pairing, so the per-IP rate limiter is the abuse control (owner decision
// 2026-12-18: key = RemoteAddr, XFF not trusted). The QR api= field derives
// from the request origin (r.TLS scheme + r.Host); forwarded headers are NOT
// trusted (same owner decision), so behind a TLS-terminating proxy the api
// field would carry http:// - the client's origin cross-check (spec rule 9)
// then rejects the pairing fail-closed until a deploy-config public origin
// lands (follow-up, same category as the XFF decision).
func (h *Handler) handlePairingStart(w http.ResponseWriter, r *http.Request) {
	if allowed, retry := h.startLimiter.Allow(clientIP(r)); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	// Same size-before-parse discipline as the approve body: the contract is
	// three short strings, so the shared 4 KiB cap already bounds abuse.
	r.Body = http.MaxBytesReader(w, r.Body, maxApproveBodyBytes)
	// Pointer decode + trailing-object check (approve/push discipline: the
	// null literal must not pass as a valid request).
	var req *startRequest
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(&req); err != nil {
		writeDecodeError(w, err)
		return
	}
	if req == nil || req.DeviceName == "" || req.Platform == "" {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		writeDecodeError(w, err)
		return
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	res, err := h.pairing.Start(r.Context(), StartInput{
		DeviceName: req.DeviceName,
		Platform:   req.Platform,
		AppVersion: req.AppVersion,
		APIHost:    scheme + "://" + r.Host,
		ClientIP:   clientIP(r),
	})
	if err != nil {
		// ErrPairingCodesExhausted and infrastructure failures land here
		// alike: the TV simply retries (no pairing row is left behind).
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handlePairingPreview serves GET /v1/pairing/preview?userCode=|pairingId=
// (spec pairing contract; CodeRabbit PR #8 round 2: the pre-approval display
// lookup). Session-only - a device token is not valid here (owner decision
// п.6; the real device-token auth layer lands in task 7). Rate limit:
// previewLimiter by client IP. Rejections are 200 {status:"rejected",code:...}
// bodies per the spec (lowercase snake codes per the task 2 ruling).
func (h *Handler) handlePairingPreview(w http.ResponseWriter, r *http.Request) {
	accountID, _, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if allowed, retry := h.previewLimiter.Allow(clientIP(r)); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	userCode := r.URL.Query().Get("userCode")
	pairingID := r.URL.Query().Get("pairingId")
	if userCode == "" && pairingID == "" {
		writeError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	res, err := h.pairing.Preview(r.Context(), accountID, userCode, pairingID)
	if err != nil {
		switch {
		case errors.Is(err, errPairingCodeInvalid):
			writeJSON(w, http.StatusOK, map[string]string{"status": "rejected", "code": "pairing_code_invalid"})
		case errors.Is(err, errPairingNotPending):
			writeJSON(w, http.StatusOK, map[string]string{"status": "rejected", "code": "pairing_not_pending"})
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// maxApproveBodyBytes caps the approve wire body: the contract is three
// short strings, so a kilobyte-scale cap already bounds abuse (same
// size-before-parse discipline as the push body, Greptile PR #43).
const maxApproveBodyBytes = 4096

// approveRequest is the POST /v1/pairing/approve body. pairingId is REQUIRED
// (CodeRabbit PR #8 round 2: confirmation and approval bind to ONE pending
// pairing instance - a bare userCode is rejected with 400).
type approveRequest struct {
	PairingID string `json:"pairingId"`
	ProfileID string `json:"profileId"`
	SourceURL string `json:"sourceUrl"`
}

// handlePairingApprove serves POST /v1/pairing/approve (spec pairing
// contract). Session-only, rate limited PER ACCOUNT (plan Global Constraints:
// 10/min; the IPLimiter key is a string, the account id namespaces it). Wire
// codes are lowercase snake per the task 2 ruling (the plan's SCREAMING
// spellings for the 422s are superseded).
func (h *Handler) handlePairingApprove(w http.ResponseWriter, r *http.Request) {
	accountID, _, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if allowed, retry := h.approveLimiter.Allow("account:" + accountID.String()); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxApproveBodyBytes)
	// Pointer decode + trailing-object check: the push-body discipline (the
	// null literal must not pass as a valid request; trailing bytes would
	// escape the size cap).
	var req *approveRequest
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(&req); err != nil {
		writeDecodeError(w, err)
		return
	}
	if req == nil || req.PairingID == "" {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		writeDecodeError(w, err)
		return
	}
	res, err := h.pairing.Approve(r.Context(), accountID, ApproveInput{
		PairingID: req.PairingID,
		ProfileID: req.ProfileID,
		SourceURL: req.SourceURL,
	})
	if err != nil {
		switch {
		case errors.Is(err, errPairingNotFound):
			writeError(w, http.StatusNotFound, "pairing_not_found")
		case errors.Is(err, errPairingNotPending):
			writeError(w, http.StatusConflict, "pairing_not_pending")
		case errors.Is(err, errPairingExpired):
			writeError(w, http.StatusGone, "pairing_expired")
		case errors.Is(err, errPairingProfileInvalid):
			writeError(w, http.StatusUnprocessableEntity, "pairing_profile_invalid")
		case errors.Is(err, ErrPairingSourceURLInvalid):
			writeError(w, http.StatusUnprocessableEntity, "pairing_source_url_invalid")
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handlePairingCancel serves POST /v1/pairing/{pairingId}/cancel (spec: TV or
// phone; task 6). The TV presents the poll secret, a phone presents a session.
// An unresolvable bearer is NOT 401 here: cancel accepts the secret path, so
// a failed session resolution simply means "no session" and the service
// answers 403 (errPairingForbidden). Rate limit: cancelLimiter by client IP
// (Greptile PR #61: the unauthenticated surface had no budget while
// start/preview/approve did; 5/min/IP, owner decision H).
func (h *Handler) handlePairingCancel(w http.ResponseWriter, r *http.Request) {
	// Rate limit BEFORE anything else: cancel hits PostgreSQL on every
	// request and can be replayed with a stolen poll secret.
	if allowed, retry := h.cancelLimiter.Allow(clientIP(r)); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	accountID, _, ok := h.auth(r)
	err := h.pairing.Cancel(r.Context(), r.PathValue("pairingId"),
		r.Header.Get(pairingSecretHeader), accountID, ok)
	if err != nil {
		switch {
		case errors.Is(err, errPairingNotFound):
			writeError(w, http.StatusNotFound, "pairing_not_found")
		case errors.Is(err, errPairingForbidden):
			writeError(w, http.StatusForbidden, "forbidden")
		case errors.Is(err, errPairingNotPending):
			writeError(w, http.StatusConflict, "pairing_not_pending")
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "cancelled"})
}

// handleDevicesList serves GET /v1/devices (spec: the account's device list,
// user-session only - a device token is not valid here, owner decision п.6;
// the authSync layer of task 7 deliberately does NOT widen this surface).
func (h *Handler) handleDevicesList(w http.ResponseWriter, r *http.Request) {
	accountID, _, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	devices, err := h.devices.List(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

// handleDeviceRevoke serves DELETE /v1/devices/{deviceId} (spec: user-session
// revokes ANY device of the account; a device token revokes ONLY its own -
// self-revocation / TV logout, owner decision п.6). Auth accepts BOTH kinds
// (authSync): the device-token actor rule is enforced by DeviceRegistry.Revoke
// (cross-account -> 404 first, then same-account siblings -> 403). On success
// the device's sessions are revoked too (SessionStore.RevokeDeviceSessions)
// and its token watchers fired inside the registry, so live sockets end
// immediately.
func (h *Handler) handleDeviceRevoke(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	accountID := principal.AccountID
	deviceID, err := uuid.Parse(r.PathValue("deviceId"))
	if err != nil {
		writeError(w, http.StatusNotFound, "device_not_found") // malformed: no DB hit (task 4 ruling)
		return
	}
	// Actor routing: a device token may revoke ONLY its own device; a session
	// passes a nil actor (any device of the account).
	var actorDeviceID *uuid.UUID
	if principal.Kind == authKindDevice {
		actorDeviceID = &principal.DeviceID
	}
	if err := h.devices.Revoke(r.Context(), accountID, deviceID, actorDeviceID); err != nil {
		switch {
		case errors.Is(err, errDeviceNotFound):
			writeError(w, http.StatusNotFound, "device_not_found")
		case errors.Is(err, errDeviceForbidden):
			writeError(w, http.StatusForbidden, "device_forbidden")
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	// Session revocation is NOT best-effort (PR #65 review): a failed
	// DELETE leaves the device's sessions ALIVE, so the handler answers
	// 500 and the client retries (the whole revoke is idempotent -
	// DeviceRegistry.Revoke and the sessions DELETE are both no-ops on
	// re-run). Report success only after both commits landed.
	if err := h.sessions.RevokeDeviceSessions(r.Context(), deviceID.String()); err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "revoked"})
}

// maxRegisterBodyBytes caps the register wire body: the contract is three
// short strings (name up to 100 runes, platform up to 50), so the shared
// 4 KiB cap already bounds abuse - the same size-before-parse discipline as
// the approve body (Greptile PR #43). An over-cap body fails as 413 via
// writeDecodeError.
const maxRegisterBodyBytes = 4096

// registerRequest is the POST /v1/devices/register body (ADR-030 phase 3):
// the client's device UUID and its self-reported name/platform. All three
// fields are REQUIRED (empty -> 400 invalid_body; a malformed deviceId ->
// 400 invalid_device_id; over-limit name/platform -> the Register sentinels
// mapped to 400 invalid_name / invalid_platform).
type registerRequest struct {
	DeviceID string `json:"deviceId"`
	Name     string `json:"name"`
	Platform string `json:"platform"`
}

// handleDeviceRegister serves POST /v1/devices/register (ADR-030 phase 3,
// owner decisions 1-5). SESSION-ONLY: a device-token principal is rejected
// with 403 BEFORE the body is read - registration is a session-scope action
// and token issuance stays with pairing approve (decision 2). Rate limited
// PER ACCOUNT (registerLimiter, 10/min, owner decision 5) like push.
// Wire codes (decision 5): 400 invalid_body / invalid_device_id /
// invalid_name / invalid_platform; 403 forbidden; 409 device_account_conflict
// (fail-closed, decision 1 - transfer only via re-pairing); 429 rate_limited
// + Retry-After. Only the registry sentinels are mapped: Register absorbs
// the common 23505 race with a bounded retry, and any driver error that
// still escapes lands on the generic 500 (the client retries and
// converges).
// The handler issues no token and does not fire watchers - Register owns
// both (D3.4 rotation fires the token watchers post-commit).
func (h *Handler) handleDeviceRegister(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	if principal.Kind == authKindDevice {
		// Registration is session-scope only: reject BEFORE reading the
		// body (a device token must never re-register - not even its own
		// device; re-pairing is the only token path).
		writeError(w, http.StatusForbidden, "forbidden")
		return
	}
	accountID := principal.AccountID
	if allowed, retry := h.registerLimiter.Allow(accountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxRegisterBodyBytes)
	// Pointer decode + trailing-object check (the approve/push discipline:
	// the null literal must not pass as a valid request; trailing bytes would
	// escape the size cap).
	var req *registerRequest
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(&req); err != nil {
		writeDecodeError(w, err)
		return
	}
	if req == nil || req.DeviceID == "" || req.Name == "" || req.Platform == "" {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		writeDecodeError(w, err)
		return
	}
	deviceID, err := uuid.Parse(req.DeviceID)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_device_id")
		return
	}
	if err := h.devices.Register(r.Context(), accountID, RegisterInput{
		DeviceID: deviceID,
		Name:     req.Name,
		Platform: req.Platform,
	}); err != nil {
		switch {
		case errors.Is(err, errRegisterNameInvalid):
			writeError(w, http.StatusBadRequest, "invalid_name")
		case errors.Is(err, errRegisterPlatformInvalid):
			writeError(w, http.StatusBadRequest, "invalid_platform")
		case errors.Is(err, errDeviceAccountConflict):
			writeError(w, http.StatusConflict, "device_account_conflict")
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"status":   "registered",
		"deviceId": deviceID.String(),
	})
}

func (h *Handler) handlePush(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	accountID := principal.AccountID
	if allowed, retry := h.pushLimiter.Allow(accountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	// Hard cap on the wire body before parsing (spec: 256 KiB push body).
	r.Body = http.MaxBytesReader(w, r.Body, MaxPushBodyBytes)
	dec := json.NewDecoder(r.Body)
	// Decode into a POINTER: a top-level JSON null leaves it nil instead of
	// filling a zero-value struct, so the null literal cannot sneak through
	// as an empty (but "successful") push (CodeRabbit PR #43). An empty-ops
	// object stays valid.
	var req *PushRequest
	if err := dec.Decode(&req); err != nil {
		writeDecodeError(w, err)
		return
	}
	if req == nil {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	// The body must be exactly ONE JSON object: trailing bytes (garbage or
	// a second object) would escape the size cap and slip past validation
	// (Greptile PR #43 P2). Trailing whitespace is fine (decoder EOF).
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		// The second decode can hit the wire cap too (trailing bytes over
		// 256 KiB): classify it like the first - size violation, not
		// malformed body (CodeRabbit PR #43).
		writeDecodeError(w, err)
		return
	}
	// Device-token scope (task 4.8, owner decision п.6): thread the
	// server-side profile binding into the push pipeline. Sessions leave it
	// nil (full account scope); the binding is NEVER taken from the body.
	if principal.Kind == authKindDevice {
		req.deviceScope = &pushScope{profileID: principal.ProfileID}
		// Owner decision 3 (ADR-030 phase 3): a device-token principal must
		// push under its OWN token's device. Threaded as an unexported field
		// (never from the body); Service.Push enforces it under an active
		// verification gate.
		req.principalDeviceID = &principal.DeviceID
	}
	// ADR-030 phase 3 (D5.2/F4): the client's self-declared version gates
	// the deviceId verification. Unexported field: the wire body cannot
	// smuggle a version in (see PushRequest.clientVersion).
	req.clientVersion = r.Header.Get(clientVersionHeader)
	resp, err := h.svc.Push(r.Context(), accountID, *req)
	if err != nil {
		// A post-commit audit failure carries the COMMITTED result (typed
		// error): the data changed, so the WS notice is still owed before
		// the 500 below (CodeRabbit PR #43). The client retries by opId -
		// the commit is idempotent.
		var postCommit *PostCommitAuditError
		if errors.As(err, &postCommit) && anyApplied(resp) {
			h.hub.Publish(accountID, Event{Event: EventUserDataChanged, Seq: resp.Cursor})
		}
		switch {
		case errors.Is(err, ErrBatchTooLarge):
			writeError(w, http.StatusBadRequest, "batch_too_large")
		case errors.Is(err, ErrBodyTooLarge):
			writeError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		case errors.Is(err, ErrFullResyncRequired):
			// Rule 6 / wipe signal: the request cursor sits outside the
			// deliverable range (below retained_seq, or above last_seq -
			// the latter means a pre-wipe device or a broken client,
			// Greptile PR #46 P1) - the whole batch was rejected. The code
			// is the CLIENT contract string (UserDataErrorCode
			// 'FULL_RESYNC_REQUIRED'; the client accepts any error carrying
			// it - modules/userdata/src/sync/pull.ts isFullResyncRequired)
			// and triggers the bootstrap path.
			writeError(w, http.StatusConflict, "FULL_RESYNC_REQUIRED")
		default:
			writeError(w, http.StatusInternalServerError, "internal")
		}
		return
	}
	// WS notice AFTER a successful commit (advisory; pull is the source of
	// truth). The committed cursor is informational for the client (spec).
	if anyApplied(resp) {
		h.hub.Publish(accountID, Event{Event: EventUserDataChanged, Seq: resp.Cursor})
	}
	writeJSON(w, http.StatusOK, resp)
}

// anyApplied reports whether the push result owes a userdata.changed notice:
// an applied op, OR an op that changed data without coming back "applied" -
// the torrent conflict-raise flips metadata_conflict at a fresh seq (the
// internal dataChanged marker; CodeRabbit PR #52 / Greptile PR #52 G3). A
// repeat conflict leaves dataChanged false and stays silent.
func anyApplied(resp PushResponse) bool {
	for _, item := range resp.Results {
		if item.Status == "applied" || item.dataChanged {
			return true
		}
	}
	return false
}

func (h *Handler) handlePull(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	accountID := principal.AccountID
	q := r.URL.Query()
	cursor := int64(0)
	if raw := q.Get("cursor"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "invalid_cursor")
			return
		}
		cursor = n
	}
	limit := 0 // 0 -> service default
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			writeError(w, http.StatusBadRequest, "invalid_limit")
			return
		}
		limit = n
	}
	// Generation (ADR-029): the last wipe_generation the client observed.
	// Optional; absent means 0 (pre-generation clients). A garbage or
	// negative value is a 400 - never a silent 0 and never a 500.
	generation := int64(0)
	if raw := q.Get("generation"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "invalid_generation")
			return
		}
		generation = n
	}
	resp, err := h.svc.Pull(r.Context(), accountID, cursor, limit, generation)
	if err != nil {
		if errors.Is(err, ErrFullResyncRequired) {
			// Rule 6: same client contract as push (409 + the exact
			// UserDataErrorCode string; the client full-resyncs).
			writeError(w, http.StatusConflict, "FULL_RESYNC_REQUIRED")
			return
		}
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	accountID := principal.AccountID
	// Bootstrap reads the account's WHOLE snapshot in one repeatable-read
	// transaction: throttle it like push (stricter budget) so one valid
	// session cannot loop full scans of its own data (Greptile PR #43 P2).
	if allowed, retry := h.bootstrapLimiter.Allow(accountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	resp, err := h.svc.Bootstrap(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleWipeUserData serves DELETE /v1/userdata (task 4.4 privacy wipe):
// clears every account-scoped userdata row in one transaction, resets the
// seq cursor and records the wipe in the durable audit. Idempotent: a
// repeat call returns the same 200 without changing anything. The account
// is resolved ONLY from the bearer session (ADR-005) - there is no body to
// smuggle an accountId through. Rate limited (strictest budget on the sync
// surface): idempotence prevents data damage but NOT pool exhaustion -
// every request holds a connection for the transaction's lifetime, so one
// stolen session must not be able to flood the endpoint (Greptile PR #46).
func (h *Handler) handleWipeUserData(w http.ResponseWriter, r *http.Request) {
	accountID, _, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if allowed, retry := h.wipeLimiter.Allow(accountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	res, err := h.svc.WipeUserData(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handleSyncState serves GET /v1/sync/state: the account's current sync
// cursor, the number of live WS connections (devices) and the server time.
// Informational only - clients must NOT use the cursor here for sync
// decisions (spec: pull/push/bootstrap remain the source of truth). No rate
// limit: a cheap indexed read, like pull.
func (h *Handler) handleSyncState(w http.ResponseWriter, r *http.Request) {
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	accountID := principal.AccountID
	cursor, err := h.svc.CurrentSeq(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, SyncStateResponse{
		Cursor:     cursor,
		Devices:    h.hub.LiveConnections(accountID),
		ServerTime: nowFn(),
	})
}

const wsWriteTimeout = 10 * time.Second

const (
	// wsKeepaliveIntervalDefault is the keepalive ping cadence for
	// /v1/events sockets.
	wsKeepaliveIntervalDefault = 30 * time.Second
	// wsPongTimeoutDefault is the window a peer gets to answer a keepalive
	// ping; missing it means the peer is dead or silently gone and its
	// socket is closed (Greptile PR #43 P2: no idle timeout left silent
	// clients holding goroutines, a hub slot and buffers forever).
	wsPongTimeoutDefault = 10 * time.Second
)

func (h *Handler) handleEvents(w http.ResponseWriter, r *http.Request) {
	principal, token, err := h.authSync(r)
	if err != nil {
		// Reject BEFORE any upgrade so a client without a valid credential
		// never gets a connection (session OR device token - task 4.8). A
		// token-backend failure is 5xx, not 401 (CodeRabbit PR #61
		// wave-3 Minor): the client retries instead of re-pairing.
		if errors.Is(err, errAuthInfra) {
			http.Error(w, "internal", http.StatusInternalServerError)
		} else {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}
		return
	}
	accountID := principal.AccountID
	// Connection caps (per account and server-wide) BEFORE the upgrade:
	// one token must not be able to exhaust the server with sockets
	// (Greptile PR #43 P2).
	events, unsub, err := h.hub.Subscribe(accountID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "too_many_connections")
		return
	}
	// Subscribe BEFORE Accept: once the client's dial completes the
	// subscription is guaranteed active (no missed first event).
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		unsub()
		return
	}
	defer func() {
		unsub()
		conn.CloseNow()
	}()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// Revocation ends the SOCKET, not just future handshakes: logout /
	// token rotation / compromise cancels this connection's context
	// (Greptile PR #43 P1). Both watcher kinds run fn immediately when the
	// credential is already gone, so the auth->register race cannot leave a
	// revoked socket alive either (the OnRevoke / WatchToken patterns).
	if principal.Kind == authKindDevice {
		// Device-token socket (task 4.8): revoked via device self-revocation
		// or an owner session's revoke of the device.
		unwatch := h.devices.WatchToken(r.Context(), token, cancel)
		defer unwatch()
	} else {
		unwatch := h.sessions.OnRevoke(token, cancel)
		defer unwatch()
	}

	// Drain client frames (notifications are server->client only); a read
	// error means the client is gone, which cancels the write loop.
	go func() {
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				cancel()
				return
			}
		}
	}()

	// Keepalive: one ping per interval reaps dead peers - a client that
	// stops answering pings is dropped after the pong timeout instead of
	// holding its resources forever.
	ticker := time.NewTicker(h.wsKeepaliveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pctx, pcancel := context.WithTimeout(ctx, h.wsPongTimeout)
			err := conn.Ping(pctx)
			pcancel()
			if err != nil {
				return
			}
		case ev, ok := <-events:
			if !ok {
				return
			}
			buf, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			wctx, wcancel := context.WithTimeout(ctx, wsWriteTimeout)
			err = conn.Write(wctx, websocket.MessageText, buf)
			wcancel()
			if err != nil {
				return
			}
		}
	}
}
