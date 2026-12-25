package main

import (
	"net/http"
)

// ADR-032 (CORS prerequisite): the self-hosted backend serves LAN clients
// whose web origins differ from its own (packaged TV app, hosted dev
// server on another port), and XMLHttpRequest with Content-Type:
// application/json + Authorization triggers an OPTIONS preflight. Without
// this middleware the TV E2E dies at preflight before any handler runs.
//
// Access-Control-Allow-Origin: * is deliberate and safe here: auth is
// Bearer-in-header only — the server sets no cookies and never reads
// ambient credentials, so a malicious web page cannot exploit the relaxed
// policy to reach the API (it would need the token, which CORS never
// grants). Handlers themselves stay the security boundary.
//
// The headers are set BEFORE next.ServeHTTP on the passthrough path so
// they survive any WriteHeader the handlers perform.
func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		// Retry-After drives the pairing poll's 429 backoff; browsers hide
		// non-simple response headers from cross-origin XHR unless exposed
		// here (Greptile PR #78 P1).
		w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
		if r.Method == http.MethodOptions {
			// DELETE serves /v1/userdata (privacy wipe) and /v1/devices/{id}
			// (revoke); X-Pairing-Secret authenticates pairing poll/cancel —
			// omitting either rejects the preflight and breaks those flows
			// cross-origin (Greptile PR #78 P1).
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Client-Version, X-Pairing-Secret")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
