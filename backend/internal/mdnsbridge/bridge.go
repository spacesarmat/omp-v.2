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
// older than this are swept on the next ingest or read. TorrServer
// re-announces periodically, so a quiet entry is gone or dead. A var (not
// const) so tests can shorten it.
var entryTTL = 10 * time.Minute

// reprobeInterval bounds how often a re-announcement triggers a fresh /echo
// probe of an already-known instance (Greptile PR #79: metadata refresh and
// reachability recheck must not fan out probes on every announcement).
var reprobeInterval = entryTTL / 2

// Entry is one mDNS announcement as seen by the bridge. The zeroconf adapter
// translates zeroconf.ServiceEntry into this shape so the package itself has
// no dependency on the mDNS library.
type Entry struct {
	InstanceName string
	Host         string // resolved IPv4 address of the announcer
	Port         int
	Text         []string // DNS-SD TXT records: version=, path=, https=<port>
	// Expiry is the announced record expiry (zeroconf ServiceEntry.Expiry);
	// zero means unknown. CodeRabbit PR #79: the bridge evicts by the
	// announced TTL - TorrServer announces with a 3200 s default, so the
	// pinned browser suppresses re-delivery until then and a 10-minute
	// lastSeen sweep would hide live servers for most of each cycle.
	Expiry time.Time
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
// entries (no re-announcement within entryTTL) can be swept, and with the
// last probe time so re-probes stay bounded (Greptile PR #79).
type tableEntry struct {
	inst       Instance
	lastSeen   time.Time
	lastProbed time.Time
	// expiresAt is the eviction deadline: the announced record expiry when
	// present, else lastSeen + entryTTL (CodeRabbit PR #79 TTL finding).
	expiresAt time.Time
	// versionFromTXT records whether inst.Version came from an announced
	// TXT record: TXT values keep precedence, probe-derived values may be
	// refreshed by later probes (CodeRabbit PR #79 version-source finding).
	versionFromTXT bool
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

// ingest records one announcement: dedupe by (host, port), refresh
// lastSeen on re-announcement, skip unusable hosts, parse the TXT fields,
// sweep stale/overflow entries and probe /echo so the stored status is
// final when Instances() can see the entry.
//
// Re-announcements (Greptile PR #79) are not no-ops: they refresh the
// announced metadata (instance name, TXT version/path/https - a server
// updated in place keeps announcing the same host:port) and re-probe
// /echo on a bounded schedule (reprobeInterval), so a failed first probe
// recovers and stale status does not outlive the server.
func (b *Bridge) ingest(ctx context.Context, e Entry, probe Prober) {
	host := usableHost(e.Host)
	if host == "" {
		return
	}
	key := host + ":" + strconv.Itoa(e.Port)
	now := time.Now()
	reprobe := false
	b.mu.Lock()
	if existing, ok := b.byKey[key]; ok {
		existing.lastSeen = now
		fresh := parseEntry(e, host)
		// Only overwrite fields the new announcement actually carries, so a
		// TXT-less announcement cannot wipe a probe-discovered version.
		if fresh.InstanceName != "" {
			existing.inst.InstanceName = fresh.InstanceName
		}
		// TXT fields are REPLACED from the supplied record set, including
		// removal when the announcement omits them (CodeRabbit PR #79: a
		// server that drops https= must not keep advertising HTTPS).
		existing.inst.HTTPSPort = fresh.HTTPSPort
		existing.inst.Path = fresh.Path
		// Version: an announced TXT value wins; when the announcement omits
		// it, keep a probe-derived version but drop a stale TXT-derived one
		// (the announcement changed).
		if fresh.Version != "" {
			existing.inst.Version = fresh.Version
			existing.versionFromTXT = true
		} else if existing.versionFromTXT {
			existing.inst.Version = ""
			existing.versionFromTXT = false
		}
		existing.expiresAt = expiryFor(e, now)
		reprobe = now.Sub(existing.lastProbed) > reprobeInterval
		if reprobe {
			existing.lastProbed = now
		}
		b.mu.Unlock()
		if !reprobe {
			return
		}
	} else {
		inst := parseEntry(e, host)
		b.byKey[key] = &tableEntry{
			inst:           inst,
			lastSeen:       now,
			lastProbed:     now,
			expiresAt:      expiryFor(e, now),
			versionFromTXT: inst.Version != "",
		}
		b.evictLocked(now)
		b.mu.Unlock()
	}

	version, ok := probe(ctx, host, strconv.Itoa(e.Port))
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, exists := b.byKey[key]
	if !exists {
		return
	}
	if ok {
		cur.inst.Status = StatusOK
		// A successful probe fills an empty version and REFRESHES an earlier
		// probe-derived version (server upgraded in place), while an
		// announced TXT version keeps precedence (CodeRabbit PR #79).
		if !cur.versionFromTXT && version != "" {
			cur.inst.Version = version
		}
	} else {
		cur.inst.Status = StatusUnverified
	}
}

// expiryFor is the eviction deadline for one announcement: the announced
// record expiry when it lies in the future, else lastSeen + entryTTL as the
// bound for entries that never carry a usable TTL (CodeRabbit PR #79).
func expiryFor(e Entry, now time.Time) time.Time {
	if e.Expiry.After(now) {
		return e.Expiry
	}
	return now.Add(entryTTL)
}

// evictLocked drops entries not re-announced within entryTTL, then enforces
// maxInstances by evicting the least recently seen entries (Greptile PR #79:
// unauthenticated mDNS announcements must not grow the table without bound).
// Callers hold mu.
func (b *Bridge) evictLocked(now time.Time) {
	for key, entry := range b.byKey {
		if now.After(entry.expiresAt) {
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
// rendering order for clients). It also sweeps stale/overflow entries
// (Greptile PR #79): eviction previously ran only after an INSERT, so on a
// stable LAN where every announcement is a re-announcement, nothing swept
// and departed servers never expired. Reading is the natural sweep point.
func (b *Bridge) Instances() []Instance {
	b.mu.Lock()
	b.evictLocked(time.Now())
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

// usableHost lowercases and validates an announced host: empty, "localhost",
// loopback and link-local addresses are dropped - a loopback announcer is only
// reachable from the backend host itself, where the client's own loopback
// probe covers it (ADR-018; upstream also excludes loopback from
// announcements). IP literals outside the private LAN scope (RFC1918 / IPv6
// ULA) are rejected too: the bridge must enforce its destination boundary
// BEFORE issuing the /echo probe (CodeRabbit PR #79 SSRF CWE-918 +
// destination-boundary findings; repo security rules forbid link-local
// access). Hostnames are not resolved here - the same caveat the finding
// states; the probe itself carries no credentials and refuses redirects.
func usableHost(host string) string {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || h == "localhost" {
		return ""
	}
	if ip := net.ParseIP(h); ip != nil && !ip.IsPrivate() {
		return ""
	}
	return h
}
