package userdata

import (
	"fmt"
	"testing"
	"time"
)

// ---- IPLimiter (task 4.8) ----

// Fixed-window semantics for the string-keyed limiter: at most limit Allow
// calls pass per key per window, keys are independent, and the budget is
// restored once the window elapsed. Window expiry is induced by direct field
// manipulation, the convention TestPushLimiterSweepIsTimeGated uses.
func TestIPLimiterFixedWindow(t *testing.T) {
	l := NewIPLimiter(2, time.Minute)

	for i := 0; i < 2; i++ {
		if ok, retry := l.Allow("1.2.3.4"); !ok || retry != 0 {
			t.Fatalf("Allow(1.2.3.4) within budget = (%v, %v), want (true, 0)", ok, retry)
		}
	}
	ok, retry := l.Allow("1.2.3.4")
	if ok {
		t.Fatal("third Allow(1.2.3.4) passed a budget of 2")
	}
	if retry <= 0 || retry > time.Minute {
		t.Fatalf("rate-limited Allow retryAfter = %v, want in (0, 1min]", retry)
	}

	// Keys are independent: another key keeps its own budget.
	if ok, _ := l.Allow("5.6.7.8"); !ok {
		t.Fatal("Allow(5.6.7.8) was rate-limited by the 1.2.3.4 window")
	}

	// Once the window elapsed the budget is restored.
	l.mu.Lock()
	l.windows["1.2.3.4"].resetAt = time.Now().Add(-time.Second)
	l.mu.Unlock()
	if ok, retry := l.Allow("1.2.3.4"); !ok || retry != 0 {
		t.Fatalf("Allow(1.2.3.4) after window expiry = (%v, %v), want (true, 0)", ok, retry)
	}
}

// The lazy sweep keeps the map bounded: over the 4096 threshold with expired
// windows, the next Allow reclaims them (same convention as
// TestPushLimiterSweepIsTimeGated, string keys instead of uuids).
func TestIPLimiterSweepBounded(t *testing.T) {
	l := NewIPLimiter(1000, time.Minute)
	expired := time.Now().Add(-time.Hour)

	for i := 0; i < 4097; i++ {
		l.windows[fmt.Sprintf("10.0.%d.%d", i>>8, i&0xff)] = &pushWindow{resetAt: expired}
	}
	if ok, _ := l.Allow("9.9.9.9"); !ok {
		t.Fatal("first Allow rejected")
	}
	if n := len(l.windows); n != 1 {
		t.Fatalf("windows after sweep = %d, want 1 (expired windows reclaimed)", n)
	}
}
