package mdnsbridge

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fakeBrowse pushes the given entries, then blocks until ctx is canceled -
// the same shape as zeroconf.Browse (blocks until the context is canceled).
func fakeBrowse(entries ...Entry) BrowseFunc {
	return func(ctx context.Context, _ string, ch chan<- Entry) error {
		for _, e := range entries {
			select {
			case ch <- e:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		<-ctx.Done()
		return ctx.Err()
	}
}

// okProbe answers every /echo with a plausible version token.
func okProbe(_ context.Context, _, _ string) (string, bool) { return "3.20", true }

// deadProbe simulates an unreachable instance.
func deadProbe(_ context.Context, _, _ string) (string, bool) { return "", false }

func runBridge(t *testing.T, browse BrowseFunc, probe Prober) (*Bridge, context.CancelFunc) {
	t.Helper()
	b := NewBridge()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- b.Run(ctx, browse, probe) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("Run returned %v after cancel, want nil", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Run did not return after context cancel")
		}
	})
	return b, cancel
}

// waitForInstances polls Instances() until it holds n entries or the deadline
// passes; returns the final snapshot.
func waitForInstances(t *testing.T, b *Bridge, n int) []Instance {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	var got []Instance
	for time.Now().Before(deadline) {
		got = b.Instances()
		if len(got) >= n {
			return got
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("Instances() = %d entries, want >= %d", len(got), n)
	return nil
}

// waitForProbedInstances additionally waits for the /echo probe result: an
// entry is published unverified BEFORE the probe runs (CodeRabbit PR #79), so
// callers asserting status/version must not return on presence alone.
func waitForProbedInstances(t *testing.T, b *Bridge, n int) []Instance {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	var got []Instance
	for time.Now().Before(deadline) {
		got = b.Instances()
		probed := 0
		for _, inst := range got {
			if inst.Status == StatusOK {
				probed++
			}
		}
		if len(got) >= n && probed >= n {
			return got
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("Instances() = %+v, want >= %d entries with a completed (ok) probe", got, n)
	return nil
}

func TestBridgeCollectsAnnouncementsWithTXT(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{
			InstanceName: "TorrServer",
			Host:         "192.168.1.50",
			Port:         8090,
			Text:         []string{"version=3.20", "path=/", "https=8443"},
		},
	), okProbe)

	got := waitForProbedInstances(t, b, 1)
	if len(got) != 1 {
		t.Fatalf("Instances() = %+v, want exactly 1", got)
	}
	want := Instance{
		InstanceName: "TorrServer",
		Host:         "192.168.1.50",
		Port:         8090,
		HTTPSPort:    "8443",
		Version:      "3.20",
		Path:         "/",
		Status:       "ok",
	}
	if got[0] != want {
		t.Errorf("instance = %+v, want %+v", got[0], want)
	}
}

func TestBridgeDedupesByHostPort(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{InstanceName: "First", Host: "192.168.1.50", Port: 8090},
		Entry{InstanceName: "Second", Host: "192.168.1.50", Port: 8090},
	), okProbe)

	got := waitForInstances(t, b, 1)
	// Give the bridge a chance to (wrongly) add a second entry.
	time.Sleep(20 * time.Millisecond)
	got = b.Instances()
	if len(got) != 1 {
		t.Fatalf("Instances() = %d entries, want 1 (dedupe by host:port)", len(got))
	}
	// Greptile PR #79: a re-announcement refreshes announced metadata, so
	// the LATEST announcement wins (in-place renames are picked up); the
	// dedupe guarantee is one entry per host:port, not first-write-wins.
	if got[0].InstanceName != "Second" {
		t.Errorf("kept instance %q, want the latest announcement %q", got[0].InstanceName, "Second")
	}
}

func TestBridgeSkipsLoopbackAndEmptyHosts(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{InstanceName: "Local", Host: "127.0.0.1", Port: 8090},
		Entry{InstanceName: "Named", Host: "localhost", Port: 8090},
		Entry{InstanceName: "V6", Host: "::1", Port: 8090},
		Entry{InstanceName: "NoHost", Host: "", Port: 8090},
		Entry{InstanceName: "Real", Host: "192.168.1.51", Port: 8090},
	), okProbe)

	got := waitForInstances(t, b, 1)
	time.Sleep(20 * time.Millisecond)
	got = b.Instances()
	if len(got) != 1 || got[0].InstanceName != "Real" {
		t.Fatalf("Instances() = %+v, want only the non-loopback announcement", got)
	}
}

func TestBridgeProbeFailureMarksUnverified(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{InstanceName: "Dead", Host: "192.168.1.60", Port: 8090, Text: []string{"version=1.0"}},
	), deadProbe)

	got := waitForInstances(t, b, 1)
	if got[0].Status != "unverified" {
		t.Errorf("Status = %q, want %q for a failed /echo probe", got[0].Status, "unverified")
	}
	if got[0].Version != "1.0" {
		t.Errorf("Version = %q, want the TXT version %q", got[0].Version, "1.0")
	}
}

func TestBridgeEchoVersionFillsMissingTXTVersion(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{InstanceName: "NoTXT", Host: "192.168.1.61", Port: 8090},
	), okProbe)

	got := waitForProbedInstances(t, b, 1)
	if got[0].Version != "3.20" {
		t.Errorf("Version = %q, want the /echo token %q", got[0].Version, "3.20")
	}
	if got[0].Status != "ok" {
		t.Errorf("Status = %q, want %q for a plausible /echo body", got[0].Status, "ok")
	}
}

func TestBridgeInstancesSortedByHostPort(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{InstanceName: "B", Host: "192.168.1.70", Port: 8090},
		Entry{InstanceName: "A", Host: "192.168.1.60", Port: 8090},
		Entry{InstanceName: "C", Host: "192.168.1.60", Port: 8091},
	), okProbe)

	got := waitForInstances(t, b, 3)
	if got[0].InstanceName != "A" || got[1].InstanceName != "C" || got[2].InstanceName != "B" {
		t.Errorf("order = [%s %s %s], want [A C B] (host, then port)",
			got[0].InstanceName, got[1].InstanceName, got[2].InstanceName)
	}
}

func TestBridgeRestartsBrowseAfterError(t *testing.T) {
	calls := 0
	browse := func(ctx context.Context, _ string, ch chan<- Entry) error {
		calls++
		if calls == 1 {
			return context.DeadlineExceeded // transient failure
		}
		select {
		case ch <- Entry{InstanceName: "Late", Host: "192.168.1.80", Port: 8090}:
		case <-ctx.Done():
			return ctx.Err()
		}
		<-ctx.Done()
		return ctx.Err()
	}
	b, _ := runBridge(t, browse, okProbe)

	got := waitForInstances(t, b, 1)
	if got[0].InstanceName != "Late" {
		t.Errorf("instance = %q, want %q (announcement after restart)", got[0].InstanceName, "Late")
	}
	if calls < 2 {
		t.Errorf("browse called %d times, want a restart after the transient error", calls)
	}
}

func TestDefaultProberAcceptsTorrServerEcho(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("3.20\n"))
	}))
	t.Cleanup(srv.Close)
	host, port, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatalf("split host/port: %v", err)
	}
	version, ok := DefaultProber()(context.Background(), host, port)
	if !ok || version != "3.20" {
		t.Errorf("probe = (%q, %v), want (\"3.20\", true)", version, ok)
	}
}

func TestDefaultProberRejectsForeignBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("<html>some other app</html>"))
	}))
	t.Cleanup(srv.Close)
	host, port, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatalf("split host/port: %v", err)
	}
	if _, ok := DefaultProber()(context.Background(), host, port); ok {
		t.Error("probe accepted a non-TorrServer body, want rejection")
	}
}

// TestEvictLockedExpiresStaleAndCapsTable checks the two anti-spam guards
// (Greptile PR #79) deterministically: entries past entryTTL are dropped and
// the table never exceeds maxInstances (least recently seen evicted first).
func TestEvictLockedExpiresStaleAndCapsTable(t *testing.T) {
	now := time.Now()
	b := NewBridge()
	// expiresAt is the eviction deadline (CodeRabbit PR #79 TTL finding):
	// past values expire, future values survive the TTL sweep and compete
	// only in the least-recently-seen cap eviction.
	b.byKey["a:1"] = &tableEntry{inst: Instance{Host: "a", Port: 1}, lastSeen: now.Add(-2 * entryTTL), expiresAt: now.Add(-time.Second)}
	b.byKey["stale:4"] = &tableEntry{inst: Instance{Host: "stale", Port: 4}, lastSeen: now.Add(-2 * entryTTL), expiresAt: now.Add(-time.Second)}
	b.byKey["b:2"] = &tableEntry{inst: Instance{Host: "b", Port: 2}, lastSeen: now.Add(-time.Second), expiresAt: now.Add(entryTTL)}
	for i := 0; i < maxInstances-1; i++ {
		b.byKey[strconv.Itoa(i)+":3"] = &tableEntry{inst: Instance{Port: 3}, lastSeen: now, expiresAt: now.Add(entryTTL)}
	}
	b.byKey["fresh:5"] = &tableEntry{inst: Instance{Host: "fresh", Port: 5}, lastSeen: now, expiresAt: now.Add(entryTTL)}

	b.evictLocked(now)

	if _, ok := b.byKey["a:1"]; ok {
		t.Error("entry a:1 survived, want expiry past entryTTL")
	}
	if _, ok := b.byKey["stale:4"]; ok {
		t.Error("entry stale:4 survived, want expiry past entryTTL")
	}
	if _, ok := b.byKey["b:2"]; ok {
		t.Error("entry b:2 survived, want least-recently-seen evicted at the cap")
	}
	if _, ok := b.byKey["fresh:5"]; !ok {
		t.Error("entry fresh:5 evicted, want the newest entry kept at the cap")
	}
	if len(b.byKey) > maxInstances {
		t.Errorf("table holds %d entries, want <= cap %d", len(b.byKey), maxInstances)
	}
}

// TestBridgeSweepsStaleEntryOnIngest proves the sweep is wired into ingest:
// an entry not re-announced within entryTTL is gone once the next
// announcement triggers a sweep.
func TestBridgeSweepsStaleEntryOnIngest(t *testing.T) {
	orig := entryTTL
	entryTTL = 40 * time.Millisecond
	t.Cleanup(func() { entryTTL = orig })

	browse := func(ctx context.Context, _ string, ch chan<- Entry) error {
		select {
		case ch <- Entry{InstanceName: "Old", Host: "192.168.1.90", Port: 8090}:
		case <-ctx.Done():
			return ctx.Err()
		}
		// Old ages past the TTL (sleeps only overshoot, so the margin holds).
		select {
		case <-time.After(80 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
		select {
		case ch <- Entry{InstanceName: "New", Host: "192.168.1.91", Port: 8090}:
		case <-ctx.Done():
			return ctx.Err()
		}
		<-ctx.Done()
		return ctx.Err()
	}
	b, _ := runBridge(t, browse, okProbe)

	waitForInstances(t, b, 1) // Old is present before it expires
	deadline := time.Now().Add(2 * time.Second)
	var names []string
	for time.Now().Before(deadline) {
		got := b.Instances()
		names = nil
		for _, inst := range got {
			names = append(names, inst.InstanceName)
		}
		if len(names) == 1 && names[0] == "New" {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("instances = %v, want only [New] (Old expired without re-announcement)", names)
}

// TestBridgeRefreshesAnnouncedMetadataOnReannounce (Greptile PR #79): a
// re-announcement from the same host:port refreshes name/TXT metadata and,
// once reprobeInterval passes, re-probes /echo - a failed first probe
// recovers and in-place server updates are picked up.
func TestBridgeRefreshesAnnouncedMetadataOnReannounce(t *testing.T) {
	orig := reprobeInterval
	reprobeInterval = 20 * time.Millisecond
	t.Cleanup(func() { reprobeInterval = orig })

	var probes int32
	probe := func(_ context.Context, _, _ string) (string, bool) {
		if atomic.AddInt32(&probes, 1) == 1 {
			return "", false // first probe fails -> unverified
		}
		return "9.99", true // re-probe succeeds -> verified
	}
	browse := func(ctx context.Context, _ string, ch chan<- Entry) error {
		select {
		case ch <- Entry{InstanceName: "Old", Host: "192.168.1.77", Port: 8090,
			Text: []string{"version=3.10"}}:
		case <-ctx.Done():
			return ctx.Err()
		}
		// Age past reprobeInterval so the re-announcement triggers a probe.
		select {
		case <-time.After(60 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
		select {
		case ch <- Entry{InstanceName: "New", Host: "192.168.1.77", Port: 8090,
			Text: []string{"version=3.20", "path=/tv", "https=8443"}}:
		case <-ctx.Done():
			return ctx.Err()
		}
		<-ctx.Done()
		return ctx.Err()
	}
	b, _ := runBridge(t, browse, probe)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		got := b.Instances()
		if len(got) == 1 && got[0].InstanceName == "New" && got[0].Version == "3.20" &&
			got[0].Path == "/tv" && got[0].HTTPSPort == "8443" && got[0].Status == StatusOK {
			if atomic.LoadInt32(&probes) < 2 {
				t.Errorf("probes = %d, want >= 2 (re-probe on re-announcement)", probes)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("instance not refreshed: %+v", b.Instances())
}

// TestBridgeEvictsStaleEntryOnRead (Greptile PR #79): entries expire on
// read too - a stable LAN with only re-announcements must still drop
// departed servers after entryTTL (eviction used to run only on insert).
func TestBridgeEvictsStaleEntryOnRead(t *testing.T) {
	orig := entryTTL
	entryTTL = 40 * time.Millisecond
	t.Cleanup(func() { entryTTL = orig })

	b := NewBridge()
	b.byKey["192.168.1.50:8090"] = &tableEntry{
		inst:       Instance{Host: "192.168.1.50", Port: 8090, Status: StatusOK},
		lastSeen:   time.Now(),
		lastProbed: time.Now(),
		expiresAt:  time.Now().Add(entryTTL),
	}
	if got := b.Instances(); len(got) != 1 {
		t.Fatalf("Instances() = %d entries before TTL, want 1", len(got))
	}
	time.Sleep(80 * time.Millisecond)
	if got := b.Instances(); len(got) != 0 {
		t.Fatalf("Instances() = %d entries after TTL, want 0 (read-time sweep)", len(got))
	}
}

// TestDefaultProberRejectsRedirect (Greptile PR #79): a 3xx from an
// untrusted announcer must NOT be followed - ErrUseLastResponse surfaces
// the redirect as a non-200 response, which fails the probe even when the
// redirect target would answer with a plausible version token.
func TestDefaultProberRejectsRedirect(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("3.20"))
	}))
	t.Cleanup(target.Close)
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	t.Cleanup(redirector.Close)

	host, portStr, err := net.SplitHostPort(strings.TrimPrefix(redirector.URL, "http://"))
	if err != nil {
		t.Fatalf("split redirector address: %v", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("parse redirector port: %v", err)
	}
	if _, ok := DefaultProber()(context.Background(), host, strconv.Itoa(port)); ok {
		t.Error("probe followed a redirect to a plausible body, want rejection")
	}
}
