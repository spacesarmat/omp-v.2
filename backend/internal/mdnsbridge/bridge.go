// Package mdnsbridge implements the backend-side mDNS discovery bridge
// (ADR-033, option C): it browses _torrserver._tcp announcements on the LAN
// of the backend host and exposes the discovered instances - metadata only,
// never credentials - to authenticated clients. The bridge is opt-in: the
// server only runs it when TORRSERVER_MDNS is enabled, and the instances
// endpoint only exists when a bridge is wired.
package mdnsbridge

import (
	"context"
	"log/slog"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ServiceType is the DNS-SD service TorrServer announces when EnableBonjour
// is set (research 2026-12-08; upstream server/bonjour/bonjour.go).
const ServiceType = "_torrserver._tcp"

// restartBackoff is the pause before a failed browse attempt is retried.
// Browse errors are rare (no interface, transient resolver trouble); half a
// second keeps recovery fast without log-spamming a permanently broken LAN.
const restartBackoff = 500 * time.Millisecond

// maxInstances caps the discovery table: mDNS has no authentication, so any
// LAN device can announce unique host:port values endlessly (Greptile PR #79).
// The cap bounds both memory and the /echo probe fan-out; a real home LAN has
// a handful of TorrServer instances, so 256 is generous.
const maxInstances = 256

// entryTTL is how long an entry survives without a re-announcement; entries
// older than this are swept on the next ingest. TorrServer re-announces
// periodically, so a quiet entry is gone or dead. A var (not const) so tests
// can shorten it.
var entryTTL = 10 * time.Minute

// Entry is one mDNS announcement as seen by the bridge. The zeroconf adapter
// translates zeroconf.ServiceEntry into this shape so the package itself has
// no dependency on the mDNS library.
type Entry struct {
	InstanceName string
	Host         string // resolved IPv4 address of the announcer
	Port         int
	Text         []string // DNS-SD TXT records: version=, path=, https=<port>
}

// BrowseFunc has the shape of zeroconf.Browse: it pushes announcements onto
// ch and blocks until ctx is canceled (or a fatal error occurs).
type BrowseFunc func(ctx context.Context, service string, entries chan<- Entry) error

// Prober verifies a candidate with GET /echo and reports the version token
// and whether the response was plausible (TorrServer-like).
type Prober func(ctx context.Context, host, port string) (version string, ok bool)

// Instance is a discovered TorrServer instance. Metadata only: host, port,
// announced TXT fields and the /echo probe status. No credentials, no tokens
// (ADR-018 Security; ADR-033).
type Instance struct {
	InstanceName string `json:"instanceName"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	HTTPSPort    string `json:"httpsPort,omitempty"` // TXT https=<port>
	Version      string `json:"version,omitempty"`   // TXT version= or /echo token
	Path         string `json:"path,omitempty"`      // TXT path=
	Status       string `json:"status"`              // "ok" | "unverified"
}

// Status values of Instance.
const (
	StatusOK         = "ok"
	StatusUnverified = "unverified"
)

// tableEntry pairs an instance with its last announcement time, so stale
// entries (no re-announcement within entryTTL) can be swept.
type tableEntry struct {
	inst     Instance
	lastSeen time.Time
}

// Bridge collects mDNS announcements into a deduplicated instance table.
// All state is behind mu; Run is the only writer, Instances the only reader.
type Bridge struct {
	mu    sync.Mutex
	byKey map[string]*tableEntry // host:port -> entry
}

// NewBridge builds an empty bridge.
func NewBridge() *Bridge {
	return &Bridge{byKey: make(map[string]*tableEntry)}
}

// Run browses ServiceType until ctx is canceled. Browse runs in a goroutine
// (it blocks until cancellation); announcements are consumed concurrently.
// Browse failures are logged and retried after restartBackoff; cancellation
// ends Run with nil.
func (b *Bridge) Run(ctx context.Context, browse BrowseFunc, probe Prober) error {
	for {
		ch := make(chan Entry, 16)
		done := make(chan error, 1)
		go func() { done <- browse(ctx, ServiceType, ch) }()

		var browseErr error
	consume:
		for browseErr == nil {
			select {
			case e := <-ch:
				b.ingest(ctx, e, probe)
			case browseErr = <-done:
				break consume
			case <-ctx.Done():
				return nil
			}
		}
		// Browse returned: drain what is still buffered, then retry or stop.
	drain:
		for {
			select {
			case e := <-ch:
				b.ingest(ctx, e, probe)
			default:
				break drain
			}
		}
		if ctx.Err() != nil {
			return nil
		}
		slog.Warn("mdns bridge: browse failed, retrying", "err", browseErr, "backoff", restartBackoff)
		select {
		case <-time.After(restartBackoff):
		case <-ctx.Done():
			return nil
		}
	}
}

// ingest records one announcement: dedupe by (host, port) and refresh
// lastSeen on re-announcement, skip unusable hosts, parse the TXT fields,
// sweep stale/overflow entries and probe /echo synchronously so the stored
// status is final when Instances() can see the entry.
func (b *Bridge) ingest(ctx context.Context, e Entry, probe Prober) {
	host := usableHost(e.Host)
	if host == "" {
		return
	}
	key := host + ":" + strconv.Itoa(e.Port)
	now := time.Now()
	b.mu.Lock()
	if existing, ok := b.byKey[key]; ok {
		existing.lastSeen = now
		b.mu.Unlock()
		return
	}
	inst := parseEntry(e, host)
	b.byKey[key] = &tableEntry{inst: inst, lastSeen: now}
	b.evictLocked(now)
	b.mu.Unlock()

	version, ok := probe(ctx, host, strconv.Itoa(e.Port))
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, exists := b.byKey[key]
	if !exists {
		return
	}
	if ok {
		cur.inst.Status = StatusOK
		if cur.inst.Version == "" {
			cur.inst.Version = version
		}
	} else {
		cur.inst.Status = StatusUnverified
	}
}

// evictLocked drops entries not re-announced within entryTTL, then enforces
// maxInstances by evicting the least recently seen entries (Greptile PR #79:
// unauthenticated mDNS announcements must not grow the table without bound).
// Callers hold mu.
func (b *Bridge) evictLocked(now time.Time) {
	for key, entry := range b.byKey {
		if now.Sub(entry.lastSeen) > entryTTL {
			delete(b.byKey, key)
		}
	}
	for len(b.byKey) > maxInstances {
		oldestKey := ""
		oldest := time.Time{}
		first := true
		for key, entry := range b.byKey {
			if first || entry.lastSeen.Before(oldest) {
				oldestKey = key
				oldest = entry.lastSeen
				first = false
			}
		}
		delete(b.byKey, oldestKey)
	}
}

// Instances returns a snapshot sorted by host, then port (deterministic
// rendering order for clients).
func (b *Bridge) Instances() []Instance {
	b.mu.Lock()
	out := make([]Instance, 0, len(b.byKey))
	for _, entry := range b.byKey {
		out = append(out, entry.inst)
	}
	b.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if out[i].Host != out[j].Host {
			return out[i].Host < out[j].Host
		}
		return out[i].Port < out[j].Port
	})
	return out
}

// parseEntry maps one announcement onto an Instance (TXT keys per upstream
// bonjour.go: version=, path=, https=<port>; unknown keys are ignored).
func parseEntry(e Entry, host string) Instance {
	inst := Instance{InstanceName: e.InstanceName, Host: host, Port: e.Port, Status: StatusUnverified}
	for _, record := range e.Text {
		key, value, ok := strings.Cut(record, "=")
		if !ok {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "version":
			inst.Version = value
		case "path":
			inst.Path = value
		case "https":
			inst.HTTPSPort = value
		}
	}
	return inst
}

// usableHost lowercases and validates an announced host: empty, "localhost"
// and loopback addresses are dropped - a loopback announcer is only reachable
// from the backend host itself, where the client's own loopback probe covers
// it (ADR-018; upstream also excludes loopback from announcements).
func usableHost(host string) string {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || h == "localhost" {
		return ""
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return ""
	}
	return h
}
