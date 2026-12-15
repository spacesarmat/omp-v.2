package userdata

import (
	"sync"
	"testing"

	"github.com/google/uuid"
)

// TestHubLiveConnections covers the devices count behind GET /v1/sync/state:
// the number of live WS sockets per account. It must stay race-free against
// Subscribe/Publish (run with -race).
func TestHubLiveConnections(t *testing.T) {
	h := NewHub()

	acc := uuid.New()
	if got := h.LiveConnections(acc); got != 0 {
		t.Fatalf("LiveConnections for unknown account = %d, want 0", got)
	}

	_, unsubFirst, err := h.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}
	_, unsubSecond, err := h.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}
	_, unsubOther, err := h.Subscribe(uuid.New())
	if err != nil {
		t.Fatal(err)
	}

	if got := h.LiveConnections(acc); got != 2 {
		t.Fatalf("LiveConnections with two subs = %d, want 2", got)
	}

	unsubFirst()
	if got := h.LiveConnections(acc); got != 1 {
		t.Fatalf("LiveConnections after one unsub = %d, want 1", got)
	}

	unsubSecond()
	unsubOther()
	if got := h.LiveConnections(acc); got != 0 {
		t.Fatalf("LiveConnections after all unsubs = %d, want 0", got)
	}

	// Race surface: Publish and LiveConnections on the same hub with a live
	// subscriber must not race on the subscriber map.
	_, unsubRace, err := h.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubRace()

	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				h.Publish(acc, Event{Event: EventUserDataChanged, Seq: 1})
			}
		}
	}()
	for i := 0; i < 100; i++ {
		_ = h.LiveConnections(acc)
	}
	close(stop)
	wg.Wait()
}
