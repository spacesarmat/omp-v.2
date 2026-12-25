package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// ADR-032 (CORS prerequisite): cross-origin LAN HTTP from the TV/desktop/
// mobile web apps requires the server to answer the OPTIONS preflight and
// mark responses as CORS-allowed. Auth is Bearer-in-header only (sessions
// live in client storage; the server sets no cookies), so Access-Control-
// Allow-Origin: * grants nothing an attacker does not already need the
// token to obtain. The headers never weaken the auth handlers themselves:
// they only let an authorized client READ what it already asked for.
func TestWithCORSAnswersPreflight(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("preflight must not reach the handlers: %s", r.Method)
	})
	srv := withCORS(next)

	req := httptest.NewRequest(http.MethodOptions, "/v1/auth/request-code", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want 204", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("ACAO = %q, want *", got)
	}
	methods := rec.Header().Get("Access-Control-Allow-Methods")
	for _, m := range []string{"GET", "POST", "DELETE", "OPTIONS"} {
		if !strings.Contains(methods, m) {
			t.Errorf("ACAM = %q, missing %s", methods, m)
		}
	}
	headers := rec.Header().Get("Access-Control-Allow-Headers")
	for _, h := range []string{"Authorization", "Content-Type", "X-Client-Version", "X-Pairing-Secret"} {
		if !strings.Contains(headers, h) {
			t.Errorf("ACAH = %q, missing %s", headers, h)
		}
	}
	if rec.Header().Get("Access-Control-Max-Age") == "" {
		t.Error("Access-Control-Max-Age missing: preflight would repeat per request")
	}
}

func TestWithCORSPassesThroughAndMarksResponses(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Handler-Marker", "seen")
		w.WriteHeader(http.StatusTeapot)
		_, _ = w.Write([]byte("payload"))
	})
	srv := withCORS(next)

	for _, method := range []string{http.MethodGet, http.MethodPost} {
		req := httptest.NewRequest(method, "/v1/sync/pull", nil)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)

		if rec.Code != http.StatusTeapot {
			t.Fatalf("%s: status = %d, want handler status (passthrough broken)", method, rec.Code)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
			t.Errorf("%s: ACAO = %q, want * (client cannot read the response cross-origin)", method, got)
		}
		// Retry-After drives the pairing poll's 429 backoff (pairingClient
		// reads headers['retry-after']); without Expose-Headers the browser
		// hides it from getAllResponseHeaders() cross-origin (Greptile P1).
		if got := rec.Header().Get("Access-Control-Expose-Headers"); !strings.Contains(got, "Retry-After") {
			t.Errorf("%s: Access-Control-Expose-Headers = %q, want Retry-After", method, got)
		}
		if rec.Header().Get("X-Handler-Marker") != "seen" {
			t.Errorf("%s: handler headers lost", method)
		}
		if body := rec.Body.String(); body != "payload" {
			t.Errorf("%s: body = %q", method, body)
		}
	}
}

func TestWithCORSPreflightDoesNotDependOnRouteExistence(t *testing.T) {
	// Browsers preflight the exact URL; the middleware must answer before
	// routing, otherwise an unknown-at-mux-time path would break the app.
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	srv := withCORS(next)
	req := httptest.NewRequest(http.MethodOptions, "/v1/future-endpoint", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight on unmounted path = %d, want 204", rec.Code)
	}
}
