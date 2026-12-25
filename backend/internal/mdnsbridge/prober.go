package mdnsbridge

import (
	"context"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// echoVersionPattern mirrors the client module's plausibility check
// (modules/torrserver/src/discovery/candidates.ts): a TorrServer answers
// /echo with a short version token; another app occupying the port answers
// with HTML, JSON or garbage.
var echoVersionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+~-]{0,31}$`)

// DefaultProber builds the production Prober: GET http://host:port/echo with
// a 2s timeout; the body must be a short plausible version token.
func DefaultProber() Prober {
	return func(ctx context.Context, host, port string) (string, bool) {
		client := &http.Client{
			Timeout: 2 * time.Second,
			// Greptile PR #79: never follow redirects. The announcer is an
			// untrusted LAN device; a 3xx to a loopback/protected URL would
			// make the backend issue that GET before any body check.
			// ErrUseLastResponse surfaces the redirect itself as a non-200,
			// which fails the StatusCode check below.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet,
			"http://"+net.JoinHostPort(host, port)+"/echo", nil)
		if err != nil {
			return "", false
		}
		resp, err := client.Do(req)
		if err != nil {
			return "", false
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			return "", false
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 1024))
		if err != nil {
			return "", false
		}
		token := strings.TrimSpace(string(body))
		if !echoVersionPattern.MatchString(token) {
			return "", false
		}
		return token, true
	}
}
