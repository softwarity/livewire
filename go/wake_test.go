package livewire

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"
	"time"
)

// fanning gives every shared read its own wake channel, and sends on all of
// them: what a source does when one change must reach every key.
type fanning struct {
	mutex    sync.Mutex
	channels map[chan struct{}]struct{}
	version  int
	reads    map[string]int
	single   chan struct{}
}

func newFanning() *fanning {
	return &fanning{channels: map[chan struct{}]struct{}{}, reads: map[string]int{}, single: make(chan struct{}, 1)}
}

func (f *fanning) Key(query any) string { return query.(string) }

// Wake is what a registry that ignored WakeContext would read: one channel
// for every key, so a change would wake one read only.
func (f *fanning) Wake() <-chan struct{} { return f.single }

func (f *fanning) WakeContext(ctx context.Context) <-chan struct{} {
	wake := make(chan struct{}, 1)
	f.mutex.Lock()
	f.channels[wake] = struct{}{}
	f.mutex.Unlock()
	context.AfterFunc(ctx, func() {
		f.mutex.Lock()
		delete(f.channels, wake)
		f.mutex.Unlock()
	})
	return wake
}

func (f *fanning) Read(_ context.Context, query any) (Window, error) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.reads[query.(string)]++
	// A new version on every change, so every read publishes.
	stamp := time.Unix(int64(f.version), 0).UTC().Format(time.RFC3339)
	return Window{Rows: []Row{{ID: "a", UpdatedAt: stamp}}}, nil
}

func (f *fanning) change() {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.version++
	for wake := range f.channels {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	select {
	case f.single <- struct{}{}:
	default:
	}
}

func (f *fanning) readsOf(key string) int {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	return f.reads[key]
}

func (f *fanning) registered() int {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	return len(f.channels)
}

func awaitFanReads(t *testing.T, source *fanning, key string, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if source.readsOf(key) == want {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("reads of %q = %d, want %d", key, source.readsOf(key), want)
}

func awaitRegistered(t *testing.T, source *fanning, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if source.registered() == want {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("registered wake channels = %d, want %d", source.registered(), want)
}

type fanningSource struct{ *fanning }

func (fanningSource) ReadQuery(json.RawMessage) (any, error) { return "", nil }

type fanningWithContext struct{ *fanning }

func (fanningWithContext) ReadQuery(json.RawMessage, *http.Request) (any, error) { return "", nil }

// One change, every key: two shared reads of one source and N changes give
// 2N windows, each read publishing to its own watcher.
func everyReadIsWoken(t *testing.T, source Source, fan *fanning) {
	t.Helper()
	registry := registryOf()
	const changes = 5

	one, leaveOne := registry.Watch("rows", source, "one")
	two, leaveTwo := registry.Watch("rows", source, "two")
	defer leaveOne()
	defer leaveTwo()
	awaitWindow(t, one)
	awaitWindow(t, two)

	delivered := 0
	for i := 1; i <= changes; i++ {
		fan.change()
		awaitFanReads(t, fan, "one", 1+i)
		awaitFanReads(t, fan, "two", 1+i)
		awaitWindow(t, one)
		awaitWindow(t, two)
		delivered += 2
	}
	if delivered != 2*changes {
		t.Fatalf("delivered = %d, want %d", delivered, 2*changes)
	}
}

func TestEveryReadOfASourceWithWakeContextIsWoken(t *testing.T) {
	fan := newFanning()
	everyReadIsWoken(t, fanningSource{fan}, fan)
}

// Registered with RegisterWithContext, the source reaches the registry
// wrapped: its WakeContext must still be found.
func TestEveryReadOfASourceWithContextAndWakeContextIsWoken(t *testing.T) {
	fan := newFanning()
	everyReadIsWoken(t, contextual{fanningWithContext{fan}}, fan)
}

// The context a read is given ends with it: the source forgets the channel,
// or every filter ever typed would stay in its list.
func TestAStoppedReadReleasesItsWakeChannel(t *testing.T) {
	registry, fan := registryOf(), newFanning()

	one, leaveOne := registry.Watch("rows", fanningSource{fan}, "one")
	awaitWindow(t, one)
	two, leaveTwo := registry.Watch("rows", fanningSource{fan}, "two")
	awaitWindow(t, two)
	awaitRegistered(t, fan, 2)

	leaveOne()
	awaitRegistered(t, fan, 1)

	leaveTwo()
	awaitRegistered(t, fan, 0)
}
