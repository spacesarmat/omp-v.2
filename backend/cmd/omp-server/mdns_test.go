package main

import (
	"net"
	"testing"

	zeroconf "github.com/libp2p/zeroconf/v2"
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
