package mdnsbridge

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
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

func TestBridgeCollectsAnnouncementsWithTXT(t *testing.T) {
	b, _ := runBridge(t, fakeBrowse(
		Entry{
			InstanceName: "TorrServer",
			Host:         "192.168.1.50",
			Port:         8090,
			Text:         []string{"version=3.20", "path=/", "https=8443"},
		},
	), okProbe)

	got := waitForInstances(t, b, 1)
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
	if got[0].InstanceName != "First" {
		t.Errorf("kept instance %q, want the first announcement %q", got[0].InstanceName, "First")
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

	got := waitForInstances(t, b, 1)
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
