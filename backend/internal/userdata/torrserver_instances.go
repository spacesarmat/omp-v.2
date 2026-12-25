package userdata

// ADR-033 (owner-approved 2026-12-25): the opt-in backend mDNS discovery
// bridge endpoint. GET /v1/torrserver/instances serves the LAN instances
// discovered by the mdnsbridge package - metadata only, never credentials
// (ADR-018 Security). Kept in its own file so the plan-task-4.6 grep gate
// (no external torrent client in backend production code) can allowlist
// exactly the sanctioned ADR-033 surface.

import (
	"math"
	"net/http"
	"strconv"

	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
)

// SetMDNS wires the optional mDNS discovery bridge after construction.
// Callers: the composition root when TORRSERVER_MDNS is on, and tests
// exercising the instances endpoint. A nil bridge keeps the endpoint at 404
// (opt-in default off).
func (h *Handler) SetMDNS(bridge *mdnsbridge.Bridge, limiter *PushLimiter) {
	h.mdns = bridge
	h.mdnsLimiter = limiter
}

// registerInstancesRoute adds the discovery endpoint to the handler mux.
// Always registered; a nil bridge answers 404 - the endpoint is simply
// unavailable (negative check per ADR-033 spike plan).
func (h *Handler) registerInstancesRoute(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/torrserver/instances", h.handleInstances)
}

// handleInstances serves GET /v1/torrserver/instances. Auth: session or
// device token (authSync - TVs hold device tokens after QR pairing).
// Budget: per account (mdnsLimiter, 429 + Retry-After). Payload: metadata
// only - host/port/TXT fields/probe status, no credentials, ever.
func (h *Handler) handleInstances(w http.ResponseWriter, r *http.Request) {
	if h.mdns == nil {
		http.NotFound(w, r)
		return
	}
	principal, _, err := h.authSync(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	if allowed, retry := h.mdnsLimiter.Allow(principal.AccountID); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retry.Seconds()))))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"instances": h.mdns.Instances()})
}
