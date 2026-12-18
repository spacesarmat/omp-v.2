package userdata

import (
	"sync"
	"time"
)

// IPLimiter is a fixed-window rate limiter keyed by string, used for the
// unauthenticated pairing endpoints where the key is the client IP taken from
// RemoteAddr. X-Forwarded-For is NOT trusted: behind a reverse proxy every
// client IP collapses onto the proxy's single key, which is stricter (safe)
// but coarse - trusted-proxy + XFF parsing is a separate follow-up task
// (owner decision 2026-12-18; the limitation is recorded in the spec).
//
// Semantics mirror PushLimiter (handler.go): fixed window, lazy TIME-GATED
// sweep over the 4096-key threshold, per-key expiry reclaimed on reuse.
type IPLimiter struct {
	mu        sync.Mutex
	limit     int
	window    time.Duration
	windows   map[string]*pushWindow
	nextSweep time.Time
}

// NewIPLimiter builds a limiter: at most limit requests per window per key.
func NewIPLimiter(limit int, window time.Duration) *IPLimiter {
	return &IPLimiter{limit: limit, window: window, windows: make(map[string]*pushWindow)}
}

// Allow reports whether the key may make a request now and, when it may not,
// how long until the window resets.
func (l *IPLimiter) Allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	// Lazy sweep keeps the map bounded for long-lived processes. The full
	// scan is TIME-GATED to at most once per window: a map over the 4096
	// threshold must not make every request - including rate-limited ones -
	// pay an O(n) pass under the lock (same rationale as PushLimiter,
	// CodeRabbit PR #43). Between sweeps the map stays bounded by the keys
	// active within one window, and the per-key expiry check below still
	// reclaims each window on reuse.
	if len(l.windows) > 4096 && now.After(l.nextSweep) {
		for k, w := range l.windows {
			if now.After(w.resetAt) {
				delete(l.windows, k)
			}
		}
		l.nextSweep = now.Add(l.window)
	}
	w, ok := l.windows[key]
	if !ok || now.After(w.resetAt) {
		w = &pushWindow{resetAt: now.Add(l.window)}
		l.windows[key] = w
	}
	if w.count >= l.limit {
		return false, w.resetAt.Sub(now)
	}
	w.count++
	return true, 0
}
