package main

import (
	"context"
	"errors"
	"net"
	"testing"

	zeroconf "github.com/libp2p/zeroconf/v2"

	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
)

func TestTranslateEntriesTakesAllIPv4AndPassesTXT(t *testing.T) {
	e := &zeroconf.ServiceEntry{
		ServiceRecord: zeroconf.ServiceRecord{Instance: "TorrServer"},
		HostName:      "torrserver.local",
		Port:          8090,
		Text:          []string{"version=3.20", "path=/"},
		AddrIPv4:      []net.IP{net.ParseIP("172.19.0.1"), net.ParseIP("192.168.1.50")},
	}

	got := translateEntries(e)
	if len(got) != 2 {
		t.Fatalf("entries = %d, want one per announced IPv4 (client probes reachability)", len(got))
	}
	if got[0].Host != "172.19.0.1" || got[1].Host != "192.168.1.50" {
		t.Errorf("hosts = [%s %s], want both announced IPv4 addresses", got[0].Host, got[1].Host)
	}
	for _, entry := range got {
		if entry.Port != 8090 || entry.InstanceName != "TorrServer" || len(entry.Text) != 2 {
			t.Errorf("entry = %+v, want port/name/TXT carried on every IP", entry)
		}
	}
}

func TestTranslateEntriesWithoutIPv4IsEmpty(t *testing.T) {
	e := &zeroconf.ServiceEntry{Port: 8090, AddrIPv4: nil}
	if got := translateEntries(e); len(got) != 0 {
		t.Errorf("entries = %d, want none when no IPv4 resolved", len(got))
	}
}

// Regression tests for the post-merge CodeRabbit fix (PR #79/#80): zeroconf
// CLOSES the entries channel when its mainloop ends, so mdnsBrowse must never
// feed a closed receive into translateEntries (nil dereference panic).
// Greptile PR #80: the closed-channel handling had no test coverage.

func TestMDNSBrowseClosedChannelBeforeResultDoesNotPanic(t *testing.T) {
	restore := browseFn
	t.Cleanup(func() { browseFn = restore })

	// Greptile PR #80: the browse goroutine inside mdnsBrowse reads browseFn
	// when it is scheduled, which can happen AFTER the test returns and
	// cleanup restores browseFn (data race + real zeroconf.Browse call).
	// mdnsBrowse now captures browseFn before starting the goroutine
	// (CodeRabbit PR #80), so the restore cannot race with the read; the
	// started signal additionally makes the closed-receive path deterministic
	// (CodeRabbit: cancel must not beat close(entries)).
	started := make(chan struct{})
	browseFn = func(ctx context.Context, service, domain string, entries chan<- *zeroconf.ServiceEntry, _ ...zeroconf.ClientOption) error {
		close(entries) // closed before any result is reported
		close(started)
		<-ctx.Done() // never returns on its own; cancellation ends it
		return ctx.Err()
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- mdnsBrowse(ctx, "_test._tcp", make(chan mdnsbridge.Entry, 4))
	}()
	<-started // browseFn has been read; cleanup's restore cannot race with it
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("mdnsBrowse err = %v, want context.Canceled", err)
	}
}

func TestMDNSBrowseDeliversBufferedEntriesThenClosedChannel(t *testing.T) {
	restore := browseFn
	t.Cleanup(func() { browseFn = restore })

	browseFn = func(ctx context.Context, service, domain string, entries chan<- *zeroconf.ServiceEntry, _ ...zeroconf.ClientOption) error {
		entries <- &zeroconf.ServiceEntry{
			ServiceRecord: zeroconf.ServiceRecord{Instance: "a"},
			Port:          8090,
			AddrIPv4:      []net.IP{net.ParseIP("192.168.1.10")},
		}
		close(entries) // completed browse: buffered entries then closure
		return nil
	}

	out := make(chan mdnsbridge.Entry, 4)
	err := mdnsBrowse(context.Background(), "_test._tcp", out)
	// CodeRabbit PR #80: Background() is never cancelled and the fake returns
	// nil, so every path here must return exactly nil - do not accept
	// context.Canceled, which would mask a regression.
	if err != nil {
		t.Fatalf("mdnsBrowse err = %v, want nil", err)
	}
	close(out)
	var got []mdnsbridge.Entry
	for e := range out {
		got = append(got, e)
	}
	if len(got) != 1 || got[0].Host != "192.168.1.10" {
		t.Fatalf("entries = %+v, want the buffered announcement delivered", got)
	}
}

func TestMDNSBrowseReturnsBrowseError(t *testing.T) {
	restore := browseFn
	t.Cleanup(func() { browseFn = restore })

	want := errors.New("browse failed")
	browseFn = func(ctx context.Context, service, domain string, entries chan<- *zeroconf.ServiceEntry, _ ...zeroconf.ClientOption) error {
		close(entries)
		return want
	}

	if err := mdnsBrowse(context.Background(), "_test._tcp", make(chan mdnsbridge.Entry, 4)); err != want {
		t.Fatalf("mdnsBrowse err = %v, want %v", err, want)
	}
}
