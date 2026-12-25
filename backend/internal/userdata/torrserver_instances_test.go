package userdata

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
)

// ---- /v1/torrserver/instances (ADR-033 backend bridge) ----

// startFakeBridge runs a bridge over a single canned announcement with a
// passing /echo probe; returns the bridge and a cancel func.
func startFakeBridge(t *testing.T) (*mdnsbridge.Bridge, context.CancelFunc) {
	t.Helper()
	bridge := mdnsbridge.NewBridge()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go bridge.Run(ctx,
		func(ctx context.Context, _ string, ch chan<- mdnsbridge.Entry) error {
			select {
			case ch <- mdnsbridge.Entry{
				InstanceName: "TorrServer",
				Host:         "192.168.1.50",
				Port:         8090,
				Text:         []string{"version=3.20", "path=/"},
			}:
			case <-ctx.Done():
				return ctx.Err()
			}
			<-ctx.Done()
			return ctx.Err()
		},
		func(context.Context, string, string) (string, bool) { return "3.20", true })
	// Wait for the announcement AND its /echo probe result: the bridge
	// publishes entries unverified before probing (CodeRabbit PR #79), so a
	// presence-only wait can hand the handler an unverified entry.
	deadline := time.Now().Add(2 * time.Second)
	probed := false
	for !probed && time.Now().Before(deadline) {
		for _, inst := range bridge.Instances() {
			if inst.Status == mdnsbridge.StatusOK {
				probed = true
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !probed {
		t.Fatal("fake bridge produced no probed instance")
	}
	return bridge, cancel
}

func TestHandleTorrServerInstancesDisabled(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	// No SetMDNS call: the bridge is off (default) -> endpoint unavailable.
	resp, err := http.Get(ts.srv.URL + "/v1/torrserver/instances")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d, want 404 when the bridge is disabled", resp.StatusCode)
	}
}

func TestHandleTorrServerInstancesUnauthorized(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	bridge, _ := startFakeBridge(t)
	ts.handler.SetMDNS(bridge, NewPushLimiter(10, time.Minute))

	resp, err := http.Get(ts.srv.URL + "/v1/torrserver/instances")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401 without a bearer", resp.StatusCode)
	}
}

func TestHandleTorrServerInstancesList(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	bridge, _ := startFakeBridge(t)
	ts.handler.SetMDNS(bridge, NewPushLimiter(10, time.Minute))

	token := ts.token(t, newUUID())
	req, err := http.NewRequest(http.MethodGet, ts.srv.URL+"/v1/torrserver/instances", nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200", resp.StatusCode)
		return
	}
	var body struct {
		Instances []mdnsbridge.Instance `json:"instances"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Instances) != 1 {
		t.Fatalf("instances = %+v, want exactly 1", body.Instances)
	}
	got := body.Instances[0]
	if got.Host != "192.168.1.50" || got.Port != 8090 || got.Status != mdnsbridge.StatusOK ||
		got.Version != "3.20" || got.Path != "/" || got.InstanceName != "TorrServer" {
		t.Errorf("instance = %+v, want the announced metadata with status ok", got)
	}
}

func TestHandleTorrServerInstancesRateLimited(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	bridge, _ := startFakeBridge(t)
	// Budget exhausted: every account request is over budget.
	ts.handler.SetMDNS(bridge, NewPushLimiter(0, time.Minute))

	token := ts.token(t, newUUID())
	req, err := http.NewRequest(http.MethodGet, ts.srv.URL+"/v1/torrserver/instances", nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("status = %d, want 429", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Error("missing Retry-After header on 429")
	}
}
