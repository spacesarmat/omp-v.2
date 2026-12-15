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
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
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

type sessionEntry struct {
	accountID uuid.UUID
	deviceID  string
	createdAt time.Time
}

// SessionStore maps opaque bearer tokens to accounts. Tokens are 32 CSPRNG
// bytes (hex). In-memory for task 4.3; production issuance lives behind
// device_tokens / login (follow-up).
type SessionStore struct {
	mu       sync.Mutex
	sessions map[string]sessionEntry
}

// NewSessionStore builds an empty session store.
func NewSessionStore() *SessionStore {
	return &SessionStore{sessions: make(map[string]sessionEntry)}
}

// Issue creates a session for the account and returns the bearer token.
func (s *SessionStore) Issue(accountID uuid.UUID, deviceID string) (string, error) {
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
func (s *SessionStore) Lookup(token string) (uuid.UUID, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.sessions[token]
	if !ok {
		return uuid.UUID{}, false
	}
	return e.accountID, true
}

// Revoke drops a session (logout / token rotation).
func (s *SessionStore) Revoke(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, token)
}

// ---- push rate limit ----

// DefaultPushLimitPerMin is the default per-account push budget (plan 4.3:
// «например, 60/мин»). Over budget the server answers 429 + Retry-After.
const DefaultPushLimitPerMin = 60

// pushWindow is one fixed-window counter.
type pushWindow struct {
	count   int
	resetAt time.Time
}

// PushLimiter is a fixed-window per-account rate limiter for POST /v1/sync/push.
type PushLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	windows map[uuid.UUID]*pushWindow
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
	// Lazy sweep keeps the map bounded for long-lived processes.
	if len(l.windows) > 4096 {
		for id, w := range l.windows {
			if now.After(w.resetAt) {
				delete(l.windows, id)
			}
		}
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

// DeletionAuditor is the deletion audit sink. Record is called inside the
// push transaction and is fail-closed: a non-nil error aborts the push.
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

// Hub fans out per-account WS notifications. Publish is non-blocking: a slow
// subscriber's event is DROPPED - notifications are advisory (spec: the
// periodic pull is the backstop and the source of truth).
type Hub struct {
	mu   sync.Mutex
	subs map[uuid.UUID]map[*hubSubscriber]struct{}
}

// NewHub builds an empty hub.
func NewHub() *Hub { return &Hub{subs: make(map[uuid.UUID]map[*hubSubscriber]struct{})} }

// Subscribe registers a notification subscriber; the returned cancel func
// unregisters it and closes the channel.
func (h *Hub) Subscribe(accountID uuid.UUID) (<-chan Event, func()) {
	sub := &hubSubscriber{ch: make(chan Event, hubQueueDepth)}
	h.mu.Lock()
	set := h.subs[accountID]
	if set == nil {
		set = make(map[*hubSubscriber]struct{})
		h.subs[accountID] = set
	}
	set[sub] = struct{}{}
	h.mu.Unlock()
	return sub.ch, func() {
		h.mu.Lock()
		if set, ok := h.subs[accountID]; ok {
			delete(set, sub)
			if len(set) == 0 {
				delete(h.subs, accountID)
			}
		}
		h.mu.Unlock()
		close(sub.ch)
	}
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

// ---- HTTP handler ----

// Handler serves the authenticated sync surface:
//
//	POST /v1/sync/push      (session + rate limit)
//	GET  /v1/sync/pull      (session)
//	POST /v1/sync/bootstrap (session)
//	GET  /v1/events         (WS, session on the handshake)
//
// The account is resolved ONLY from the bearer session (ADR-005): any
// accountId/account_id key in a request body is ignored (PushRequest has no
// such field, so smuggling is structurally impossible).
type Handler struct {
	svc      *Service
	sessions *SessionStore
	limiter  *PushLimiter
	hub      *Hub
	mux      *http.ServeMux
}

// NewHandler wires the sync HTTP surface.
func NewHandler(svc *Service, sessions *SessionStore, limiter *PushLimiter, hub *Hub) *Handler {
	h := &Handler{svc: svc, sessions: sessions, limiter: limiter, hub: hub}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/sync/push", h.handlePush)
	mux.HandleFunc("GET /v1/sync/pull", h.handlePull)
	mux.HandleFunc("POST /v1/sync/bootstrap", h.handleBootstrap)
	mux.HandleFunc("GET /v1/events", h.handleEvents)
	h.mux = mux
	return h
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.mux.ServeHTTP(w, r) }

const bearerPrefix = "Bearer "

// auth resolves the request's bearer token to an account.
func (h *Handler) auth(r *http.Request) (uuid.UUID, bool) {
	hdr := r.Header.Get("Authorization")
	if !strings.HasPrefix(hdr, bearerPrefix) {
		return uuid.UUID{}, false
	}
	token := strings.TrimSpace(hdr[len(bearerPrefix):])
	if token == "" {
		return uuid.UUID{}, false
	}
	return h.sessions.Lookup(token)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func (h *Handler) handlePush(w http.ResponseWriter, r *http.Request) {
	accountID, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if allowed, retry := h.limiter.Allow(accountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	// Hard cap on the wire body before parsing (spec: 256 KiB push body).
	r.Body = http.MaxBytesReader(w, r.Body, MaxPushBodyBytes)
	var req PushRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	resp, err := h.svc.Push(r.Context(), accountID, req)
	if err != nil {
		switch {
		case errors.Is(err, ErrBatchTooLarge):
			writeError(w, http.StatusBadRequest, "batch_too_large")
		case errors.Is(err, ErrBodyTooLarge):
			writeError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		case errors.Is(err, ErrFullResyncRequired):
			// Rule 6: the request cursor sits below retained_seq - the whole
			// batch was rejected. The code is the CLIENT contract string
			// (UserDataErrorCode 'FULL_RESYNC_REQUIRED'; the client accepts
			// any error carrying it - modules/userdata/src/sync/pull.ts
			// isFullResyncRequired) and triggers the bootstrap path.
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

func anyApplied(resp PushResponse) bool {
	for _, item := range resp.Results {
		if item.Status == "applied" {
			return true
		}
	}
	return false
}

func (h *Handler) handlePull(w http.ResponseWriter, r *http.Request) {
	accountID, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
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
	resp, err := h.svc.Pull(r.Context(), accountID, cursor, limit)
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
	accountID, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	resp, err := h.svc.Bootstrap(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

const wsWriteTimeout = 10 * time.Second

func (h *Handler) handleEvents(w http.ResponseWriter, r *http.Request) {
	accountID, ok := h.auth(r)
	if !ok {
		// Reject BEFORE any upgrade so a client without a session never
		// gets a connection.
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	// Subscribe BEFORE Accept: once the client's dial completes the
	// subscription is guaranteed active (no missed first event).
	events, unsub := h.hub.Subscribe(accountID)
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
	for {
		select {
		case <-ctx.Done():
			return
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
