package main

// Zeroconf adapter for the ADR-033 mDNS bridge: translates
// zeroconf.ServiceEntry announcements into mdnsbridge.Entry and forwards them
// until the context is canceled. Kept in package main so the mDNS dependency
// stays out of internal packages.

import (
	"context"

	zeroconf "github.com/libp2p/zeroconf/v2"

	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
)

// translateEntries maps one zeroconf announcement onto one bridge Entry per
// resolved IPv4 address. A single announcement can carry several addresses
// (several NICs/VPN adapters); the backend host cannot know which one a
// remote client can reach, so every address becomes its own candidate and
// the client probes reachability (ADR-033: instances are untrusted until the
// client's own /echo probe succeeds).
func translateEntries(e *zeroconf.ServiceEntry) []mdnsbridge.Entry {
	out := make([]mdnsbridge.Entry, 0, len(e.AddrIPv4))
	for _, ip := range e.AddrIPv4 {
		out = append(out, mdnsbridge.Entry{
			InstanceName: e.Instance,
			Host:         ip.String(),
			Port:         e.Port,
			Text:         e.Text,
			Expiry:       e.Expiry,
		})
	}
	return out
}

// browseFn has the shape of zeroconf.Browse; a package var so tests can
// substitute the browse producer and exercise the closed-channel handling
// (Greptile PR #80: regression coverage for the post-merge nil-receive fix).
var browseFn = zeroconf.Browse

// mdnsBrowse adapts zeroconf.Browse (chan of *ServiceEntry, domain defaults
// to "local") to the bridge's BrowseFunc. Returns the browse error when
// browsing ends early; ctx cancellation ends it with ctx.Err().
func mdnsBrowse(ctx context.Context, service string, entries chan<- mdnsbridge.Entry) error {
	raw := make(chan *zeroconf.ServiceEntry, 16)
	browseErr := make(chan error, 1)
	// Capture browseFn BEFORE the goroutine starts (CodeRabbit PR #80): the
	// goroutine must never read the package var after a test restores it.
	fn := browseFn
	go func() {
		err := fn(ctx, service, "", raw)
		browseErr <- err
	}()
	// Select on raw, browseErr AND ctx.Done (CodeRabbit PR #79): zeroconf's
	// Browse can return immediately when newClient fails WITHOUT closing
	// raw, so a range-only loop would block forever on a socket/multicast
	// failure and ignore cancellation. Buffered announcements are drained
	// when browsing finishes normally, so deliveries are not lost.
	// CodeRabbit PR #79 (post-merge): zeroconf CLOSES raw when its mainloop
	// ends (params.done -> close(l.Entries), zeroconf v2.2.0 service.go), so
	// both receives check ok - a closed receive must never feed nil into
	// translateEntries (nil dereference panic).
	for {
		select {
		case e, ok := <-raw:
			if !ok {
				// Browsing ended: prefer a reported Browse error; a nil
				// result means browsing ended by cancellation.
				select {
				case <-ctx.Done():
					return ctx.Err()
				case err := <-browseErr:
					if err != nil {
						return err
					}
					return ctx.Err()
				}
			}
			for _, entry := range translateEntries(e) {
				select {
				case entries <- entry:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
		case err := <-browseErr:
		drain:
			for {
				select {
				case e, ok := <-raw:
					if !ok {
						break drain
					}
					for _, entry := range translateEntries(e) {
						select {
						case entries <- entry:
						case <-ctx.Done():
							return ctx.Err()
						}
					}
				default:
					break drain
				}
			}
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
