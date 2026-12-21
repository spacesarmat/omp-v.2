// handler.go — HTTP surface for passwordless email login (ADR-005 MVP).
//
// Endpoints (design spec §3):
//
//	POST /v1/auth/email/code    request a login code for an email   -> 202
//	POST /v1/auth/email/verify  exchange email+code for a session   -> 200
//	POST /v1/auth/logout        revoke the bearer session           -> 204
//
// Wire contract: errors are {"error":"<code>"} mirroring the userdata
// handler (its writeError is unexported; the small duplication below is
// deliberate). Rate limits answer 429 rate_limited with a Retry-After
// header (userdata handler precedent). X-Forwarded-For is NOT trusted for
// the client IP (userdata/iplimiter.go:8-13, owner decision 2026-12-18).

package auth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/spacesarmat/omp-v.2/backend/internal/userdata"
)

// Compile check: the persistent session store satisfies the userdata
// Sessions seam (task 6) - the whole point of keeping Store here.
var _ userdata.Sessions = (*Store)(nil)

const (
	// CodeRequestLimitPerEmail caps code requests per email per window
	// (design §6: 3 per 15 minutes).
	CodeRequestLimitPerEmail = 3
	codeRequestEmailWindow   = 15 * time.Minute

	// AuthIPLimitPerMin caps requests per client IP per minute on BOTH
	// the code and the verify endpoints (design §6: 5 per minute).
	AuthIPLimitPerMin = 5
	authIPWindow      = time.Minute

	// maxAuthBodyBytes caps the request body: 4 KB is generous for
	// {"email":...,"code":...} payloads.
	maxAuthBodyBytes = 4 << 10
)

// codePattern pins the wire format of a submitted code. A format mismatch
// is reported as invalid_code - uniform with a wrong code, no format oracle.
var codePattern = regexp.MustCompile(`^[0-9]{` + strconv.Itoa(CodeLength) + `}$`)

// Handler serves the /v1/auth/* endpoints.
type Handler struct {
	store            *Store
	pool             *pgxpool.Pool
	provider         EmailProvider
	codeEmailLimiter *userdata.IPLimiter
	codeIPLimiter    *userdata.IPLimiter
	verifyIPLimiter  *userdata.IPLimiter
	audit            *Auditor
	mux              *http.ServeMux
}

// NewHandler wires the auth endpoints. The pool parameter is a
// controller-approved deviation from the plan's 6-param signature: the code
// service and the accounts repository are pool-level functions
// (requestCode/verifyCode/getOrCreateAccountByEmail) and Store does not
// expose its pool.
func NewHandler(store *Store, pool *pgxpool.Pool, provider EmailProvider,
	codeEmailLimiter, codeIPLimiter, verifyIPLimiter *userdata.IPLimiter,
	auditRec *Auditor) *Handler {
	h := &Handler{
		store:            store,
		pool:             pool,
		provider:         provider,
		codeEmailLimiter: codeEmailLimiter,
		codeIPLimiter:    codeIPLimiter,
		verifyIPLimiter:  verifyIPLimiter,
		audit:            auditRec,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/auth/email/code", h.handleEmailCode)
	mux.HandleFunc("POST /v1/auth/email/verify", h.handleEmailVerify)
	mux.HandleFunc("POST /v1/auth/logout", h.handleLogout)
	h.mux = mux
	return h
}

// ServeHTTP routes to the auth endpoints; anything else gets the ServeMux
// default 404/405. Cache-Control: no-store is set HERE, before dispatch,
// so EVERY response of the surface - including the mux-generated 404/405
// that never reaches a handler - is uncacheable (PR #65 review: the
// per-endpoint copies left the default 404/405 without the header; a
// shared proxy caching an auth error body would leak it to the next
// client).
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	h.mux.ServeHTTP(w, r)
}

// auditEvent records an audit row; failures are logged, never surfaced:
// the audit trail is observability, not a security gate (audit.go doc).
func (h *Handler) auditEvent(ctx context.Context, event string, emailHash *string, accountID *uuid.UUID, ip string) {
	if err := h.audit.record(ctx, event, emailHash, accountID, ip); err != nil {
		slog.Default().Warn("auth_audit_failed", "event", event, "error", err)
	}
}

// clientIP extracts the peer IP from the connection address.
// X-Forwarded-For is deliberately NOT trusted (userdata/iplimiter.go:8-13,
// owner decision 2026-12-18): behind a proxy the real client IP must come
// from trusted proxy configuration, never from a spoofable header.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// normalizeEmail applies the storage convention (trim + lowercase): the
// database only ever sees normalized emails (accounts.go doc).
func normalizeEmail(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

// validEmail is the MVP validation gate: non-empty, at most 254 chars,
// exactly one '@', non-empty local and domain parts, no embedded
// whitespace.
func validEmail(email string) bool {
	if email == "" || len(email) > 254 {
		return false
	}
	at := strings.IndexByte(email, '@')
	if at <= 0 || at != strings.LastIndexByte(email, '@') {
		return false // no '@' or more than one
	}
	local, domain := email[:at], email[at+1:]
	if local == "" || domain == "" {
		return false
	}
	return !strings.ContainsAny(local+domain, " \t\r\n")
}

// decodeAuthBody decodes a size-capped JSON body. Over cap -> 413
// body_too_large (userdata writeDecodeError precedent); malformed -> 400
// invalid_body. Returns false after writing the error response.
//
// STRICT single-value decode (PR #65 review): after Decode succeeds the
// decoder must be at EOF - a second JSON value or trailing garbage
// ({"email":"a@b.c"} {"email":"victim@x.y"}) is rejected as invalid_body
// instead of being silently ignored. Trailing whitespace/newlines within
// the cap are tolerated (io.EOF only). The EOF check applies the SAME
// size-error mapping as the first decode: a trailing body that pushes the
// total past the cap is body_too_large (413), not invalid_body (PR #65
// review, Greptile handler.go:178 follow-up).
func decodeAuthBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxAuthBodyBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		} else {
			writeError(w, http.StatusBadRequest, "invalid_body")
		}
		return false
	}
	if _, err := dec.Token(); err != io.EOF {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		} else {
			writeError(w, http.StatusBadRequest, "invalid_body")
		}
		return false
	}
	return true
}

// writeRateLimited answers 429 with the Retry-After header (integer
// seconds, userdata handler precedent) and audits the rate_limited event.
func (h *Handler) writeRateLimited(w http.ResponseWriter, r *http.Request, retry time.Duration, emailHash *string) {
	w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
	h.auditEvent(r.Context(), "rate_limited", emailHash, nil, clientIP(r))
	writeError(w, http.StatusTooManyRequests, "rate_limited")
}

// handleEmailCode serves POST /v1/auth/email/code. The response is a
// uniform 202 for existing AND new emails (no existence oracle); delivery
// failures are 500 and are NOT audited as code_requested.
func (h *Handler) handleEmailCode(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := clientIP(r)

	var body struct {
		Email string `json:"email"`
	}
	if !decodeAuthBody(w, r, &body) {
		return
	}

	if ok, retry := h.codeIPLimiter.Allow(ip); !ok {
		h.writeRateLimited(w, r, retry, nil)
		return
	}

	email := normalizeEmail(body.Email)
	if !validEmail(email) {
		writeError(w, http.StatusBadRequest, "invalid_email")
		return
	}

	if ok, retry := h.codeEmailLimiter.Allow(email); !ok {
		eh := hashEmail(email)
		h.writeRateLimited(w, r, retry, &eh)
		return
	}

	plain, err := requestCode(ctx, h.pool, email)
	if err != nil {
		slog.Default().Warn("auth_code_request_failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	if err := h.provider.Send(ctx, EmailMessage{To: email, Code: plain}); err != nil {
		eh := hashEmail(email)
		slog.Default().Warn("auth_email_send_failed", "email_hash", eh, "error", err)
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}

	eh := hashEmail(email)
	h.auditEvent(ctx, "code_requested", &eh, nil, ip)
	w.WriteHeader(http.StatusAccepted)
}

// handleEmailVerify serves POST /v1/auth/email/verify. CodeOK mints a
// user session (deviceID "") and creates the account on first use;
// CodeInvalid/CodeExhausted map onto invalid_code and CodeExpired onto
// code_expired (R3 wire mapping).
func (h *Handler) handleEmailVerify(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := clientIP(r)

	var body struct {
		Email string `json:"email"`
		Code  string `json:"code"`
	}
	if !decodeAuthBody(w, r, &body) {
		return
	}

	if ok, retry := h.verifyIPLimiter.Allow(ip); !ok {
		h.writeRateLimited(w, r, retry, nil)
		return
	}

	email := normalizeEmail(body.Email)
	if !validEmail(email) {
		writeError(w, http.StatusBadRequest, "invalid_email")
		return
	}
	// A malformed code is reported exactly like a wrong code: the format
	// check must not become an oracle for "this code exists in this shape".
	if !codePattern.MatchString(body.Code) {
		writeError(w, http.StatusUnauthorized, "invalid_code")
		return
	}

	res, err := verifyCode(ctx, h.pool, email, body.Code)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	eh := hashEmail(email)
	switch res {
	case CodeOK:
		accountID, _, err := getOrCreateAccountByEmail(ctx, h.pool, email)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal")
			return
		}
		token, err := h.store.Issue(ctx, accountID, "")
		if err != nil {
			// The code is already consumed; the client simply requests a
			// fresh one. Acceptable for the MVP (plan note).
			writeError(w, http.StatusInternalServerError, "internal")
			return
		}
		h.auditEvent(ctx, "code_verified", &eh, &accountID, ip)
		h.auditEvent(ctx, "login", nil, &accountID, ip)
		writeJSON(w, http.StatusOK, map[string]string{
			"token":     token,
			"accountId": accountID.String(),
		})
	case CodeInvalid, CodeExhausted:
		h.auditEvent(ctx, "code_rejected", &eh, nil, ip)
		writeError(w, http.StatusUnauthorized, "invalid_code")
	case CodeExpired:
		h.auditEvent(ctx, "code_rejected", &eh, nil, ip)
		writeError(w, http.StatusUnauthorized, "code_expired")
	}
}

// handleLogout serves POST /v1/auth/logout. SESSION-ONLY for the MVP
// (controller ruling): device tokens are revoked through /v1/devices/{id}
// and answer 401 here. No body is read.
func (h *Handler) handleLogout(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := clientIP(r)

	const bearer = "Bearer "
	authz := r.Header.Get("Authorization")
	if !strings.HasPrefix(authz, bearer) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	token := strings.TrimSpace(authz[len(bearer):])
	if token == "" {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	accountID, ok := h.store.Lookup(ctx, token)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	// Revoke errors are NOT swallowed (PR #65 review): a failed DELETE
	// leaves the session ALIVE, so answering 204 would tell the client a
	// logout that did not happen. The store left the in-memory state
	// untouched on error, so a retry re-runs the whole revoke.
	if err := h.store.Revoke(ctx, token); err != nil {
		slog.Default().Warn("auth_logout_revoke_failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	h.auditEvent(ctx, "logout", nil, &accountID, ip)
	w.WriteHeader(http.StatusNoContent)
}

// writeJSON/writeError mirror the userdata wire ({"error":"<code>"}).
// The userdata copies are unexported, so this is deliberate minimal
// duplication rather than an exported refactor of another package.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}
