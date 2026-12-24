package livewire

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// slow is a fanning source that can count apart: its counts are counted, and
// held until the test lets them go. Its queries are `list:offset`.
type slow struct {
	*fanning
	counts    atomic.Int32
	cancelled atomic.Int32
	total     atomic.Int32
	held      chan struct{}
}

var _ Counter = (*slow)(nil)

func newSlow() *slow {
	source := &slow{fanning: newFanning(), held: make(chan struct{}, 16)}
	source.total.Store(40)
	return source
}

func (s *slow) ReadQuery(raw json.RawMessage) (any, error) { return string(raw), nil }

func (s *slow) Read(ctx context.Context, query any) (Window, error) {
	window, err := s.fanning.Read(ctx, query)
	total := int(s.total.Load())
	window.Total = &total
	return window, err
}

func (s *slow) ReadRows(context.Context, any) (Window, error) {
	return Window{Rows: []Row{row("a")}}, nil
}

func (s *slow) CountKey(query any) string {
	list, _, _ := strings.Cut(query.(string), ":")
	return list
}

func (s *slow) Count(ctx context.Context, _ any) (int, error) {
	s.counts.Add(1)
	select {
	case <-s.held:
		return int(s.total.Load()), nil
	case <-ctx.Done():
		s.cancelled.Add(1)
		return 0, ctx.Err()
	}
}

// release lets that many counts answer.
func (s *slow) release(counts int) {
	for range counts {
		s.held <- struct{}{}
	}
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func awaitTotal(t *testing.T, windows <-chan Window, want int) {
	t.Helper()
	window := awaitWindow(t, windows)
	if window.Total == nil || *window.Total != want {
		t.Fatalf("total = %s, want %d", numberOrNil(window.Total), want)
	}
}

func nothingMore(t *testing.T, windows <-chan Window) {
	t.Helper()
	select {
	case window, open := <-windows:
		if open {
			t.Fatalf("published %+v", window)
		}
	case <-time.After(80 * time.Millisecond):
	}
}

func (r *Registry) countsHeld() int {
	r.mutex.RLock()
	defer r.mutex.RUnlock()
	return len(r.counts)
}

func TestTheRowsDoNotWaitForADeferredTotal(t *testing.T) {
	registry, source := registryOf(), newSlow()
	windows, leave := registry.watch("rows", source, "a:0", true)
	defer leave()

	first := awaitWindow(t, windows)
	if first.Total != nil || len(first.Rows) != 1 {
		t.Fatalf("first window = %+v, want the rows and no total", first)
	}
	source.release(1)
	awaitTotal(t, windows, 40)
	nothingMore(t, windows)
	if source.readsOf("a:0") != 0 {
		t.Fatal("the read that counts was used")
	}
}

func TestAWatcherThatDidNotAskIsReadAsBefore(t *testing.T) {
	registry, source := registryOf(), newSlow()
	deferred, leaveDeferred := registry.watch("rows", source, "a:0", true)
	defer leaveDeferred()
	awaitWindow(t, deferred)

	// The same question, beside one that defers: whole at once.
	windows, leave := registry.Watch("rows", source, "a:0")
	defer leave()
	awaitTotal(t, windows, 40)
}

func TestASourceThatCannotCountApartIsReadAsBefore(t *testing.T) {
	registry, source := registryOf(), newCounting()
	windows, leave := registry.watch("rows", source, "a", true)
	defer leave()
	awaitWindow(t, windows)
	if source.reads.Load() != 1 || registry.countsHeld() != 0 {
		t.Fatalf("reads = %d, totals held = %d", source.reads.Load(), registry.countsHeld())
	}
}

func TestScrollingReusesTheTotalAndAnotherListCountsItsOwn(t *testing.T) {
	registry, source := registryOf(), newSlow()
	windows, leave := registry.watch("rows", source, "a:0", true)
	awaitWindow(t, windows)
	source.release(1)
	awaitTotal(t, windows, 40)
	leave()

	scrolled, leaveScrolled := registry.watch("rows", source, "a:50", true)
	defer leaveScrolled()
	awaitTotal(t, scrolled, 40)
	if source.counts.Load() != 1 {
		t.Fatalf("counts = %d, want 1", source.counts.Load())
	}

	filtered, leaveFiltered := registry.watch("rows", source, "b:0", true)
	defer leaveFiltered()
	if window := awaitWindow(t, filtered); window.Total != nil {
		t.Fatalf("another list was given the total %d", *window.Total)
	}
	eventually(t, "the other list was not counted", func() bool { return source.counts.Load() == 2 })
}

func TestAChangeCountsAgainAndKeepsTheTotalMeanwhile(t *testing.T) {
	registry, source := registryOf(), newSlow()
	windows, leave := registry.watch("rows", source, "a:0", true)
	defer leave()
	awaitWindow(t, windows)
	source.release(1)
	awaitTotal(t, windows, 40)

	source.total.Store(41)
	source.change()
	eventually(t, "not counted again", func() bool { return source.counts.Load() == 2 })
	nothingMore(t, windows) // the rows did not move, and the old total still stands
	source.release(1)
	awaitTotal(t, windows, 41)
}

func TestLeavingCancelsThePendingCount(t *testing.T) {
	registry, source := registryOf(), newSlow()
	windows, leave := registry.watch("rows", source, "a:0", true)
	awaitWindow(t, windows)
	eventually(t, "never counted", func() bool { return source.counts.Load() == 1 })

	leave()
	eventually(t, "the count was not cancelled", func() bool { return source.cancelled.Load() == 1 })
	eventually(t, "a wake was left behind", func() bool { return source.registered() == 0 })
	if registry.countsHeld() != 0 {
		t.Fatal("the total was kept")
	}
}

func TestATotalNobodyWatchesIsDroppedByAChangeAndByTime(t *testing.T) {
	registry, source := registryOf(), newSlow()
	settle := func() {
		windows, leave := registry.watch("rows", source, "a:0", true)
		awaitWindow(t, windows)
		source.release(1)
		awaitTotal(t, windows, 40)
		leave()
	}

	settle()
	if registry.countsHeld() != 1 {
		t.Fatal("the total did not outlive its watcher")
	}
	source.change()
	eventually(t, "an outdated total was kept", func() bool { return registry.countsHeld() == 0 })

	registry.linger = 20 * time.Millisecond
	settle()
	eventually(t, "the total was never forgotten", func() bool { return registry.countsHeld() == 0 })
	eventually(t, "a wake was left behind", func() bool { return source.registered() == 0 })
}

// A total lingering is taken over by the next window, whose life is its own.
func TestALingeringTotalTakenOverIsNotForgotten(t *testing.T) {
	registry, source := registryOf(), newSlow()
	registry.linger = 30 * time.Millisecond
	windows, leave := registry.watch("rows", source, "a:0", true)
	awaitWindow(t, windows)
	source.release(1)
	awaitTotal(t, windows, 40)
	leave()

	scrolled, leaveScrolled := registry.watch("rows", source, "a:50", true)
	defer leaveScrolled()
	awaitTotal(t, scrolled, 40)
	time.Sleep(80 * time.Millisecond)
	if registry.countsHeld() != 1 {
		t.Fatal("a total somebody watches was forgotten")
	}
}

type brokenCount struct{ *slow }

func (f brokenCount) Count(context.Context, any) (int, error) {
	f.counts.Add(1)
	return 0, errors.New("the database is gone")
}

func TestAFailedCountLeavesTheRows(t *testing.T) {
	registry, source := registryOf(), brokenCount{newSlow()}
	windows, leave := registry.watch("rows", source, "a:0", true)
	defer leave()
	awaitWindow(t, windows)
	nothingMore(t, windows)
}

// A SourceWithContext is asked what it can do through its wrapper.
type slowWithContext struct{ *slow }

func (s slowWithContext) ReadQuery(json.RawMessage, *http.Request) (any, error) { return "a:0", nil }

func TestASourceWithContextDefersToo(t *testing.T) {
	registry, source := registryOf(), newSlow()
	registry.RegisterWithContext("mine", slowWithContext{source})
	windows, leave := registry.watch("mine", registry.Find("mine"), "a:0", true)
	defer leave()
	if window := awaitWindow(t, windows); window.Total != nil {
		t.Fatal("the total was not deferred")
	}
	source.release(1)
	awaitTotal(t, windows, 40)
}

// The newest window is the one a slow watcher finds: it used to be dropped for
// the unread one, and stayed unsaid until the next change.
func TestASlowWatcherIsHandedTheNewestWindow(t *testing.T) {
	registry, source := registryOf(), newSlow()
	windows, leave := registry.watch("rows", source, "a:0", true)
	defer leave()
	eventually(t, "never counted", func() bool { return source.counts.Load() == 1 })
	time.Sleep(20 * time.Millisecond) // the rows are published, and unread
	source.release(1)
	time.Sleep(40 * time.Millisecond)
	awaitTotal(t, windows, 40)
	nothingMore(t, windows)
}

func TestOnlyTrueAsksForADeferredTotal(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"id":"a","deferTotal":true}`:   true,
		`{"id":"a","deferTotal":false}`:  false,
		`{"id":"a","deferTotal":"true"}`: false,
		`{"id":"a","deferTotal":1}`:      false,
		`{"id":"a"}`:                     false,
	} {
		var frame subscribeFrame
		if err := json.Unmarshal([]byte(raw), &frame); err != nil || frame.defersTotal() != want {
			t.Errorf("%s: defers = %v, want %v (%v)", raw, frame.defersTotal(), want, err)
		}
	}
}
