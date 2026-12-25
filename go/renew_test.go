package livewire

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The cap on a connection's subscriptions (SPEC §3.4) and their renewal (§3.5).

// gated answers by what its caller may see, looked up when the query is read.
type gated struct {
	mutex sync.Mutex
	right string
	// reading, when set, is called by ReadQuery once it has looked the right up.
	reading func()
	raws    []string
	callers []string
}

func (g *gated) grant(right string) {
	g.mutex.Lock()
	defer g.mutex.Unlock()
	g.right = right
}

func (g *gated) ReadQuery(raw json.RawMessage, opening *http.Request) (any, error) {
	g.mutex.Lock()
	right, reading := g.right, g.reading
	g.raws = append(g.raws, string(raw))
	g.callers = append(g.callers, opening.URL.Query().Get("caller"))
	g.mutex.Unlock()
	if reading != nil {
		reading()
	}
	switch right {
	case "":
		return nil, errors.New("not any more")
	case "panic":
		panic("the lookup blew up")
	}
	return right, nil
}

func (g *gated) Key(query any) string  { return query.(string) }
func (g *gated) Wake() <-chan struct{} { return make(chan struct{}) }
func (g *gated) Read(_ context.Context, query any) (Window, error) {
	return Window{Rows: []Row{{ID: query.(string), UpdatedAt: "v1"}}}, nil
}

func renewable(t *testing.T, options Options) (*Server, *manual, *gated, func(caller string) *client) {
	t.Helper()
	registry := NewRegistry(10 * time.Millisecond)
	rows, source := newManual(), &gated{right: "north"}
	registry.Register("rows", rows)
	registry.RegisterWithContext("gated", source)
	server := NewServer(registry, options)
	listening := httptest.NewServer(server)
	t.Cleanup(listening.Close)

	return server, rows, source, func(caller string) *client {
		address := "ws" + strings.TrimPrefix(listening.URL, "http") + "?caller=" + caller
		socket, _, err := websocket.Dial(context.Background(), address, nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		t.Cleanup(func() { _ = socket.CloseNow() })
		return &client{t: t, socket: socket}
	}
}

func (c *client) subscribe(id, topic string) {
	c.t.Helper()
	c.send(SubscribeEvent, map[string]any{"id": id, "topic": topic, "query": map[string]any{"q": id}})
}

func (c *client) expect(id, kind string) map[string]any {
	c.t.Helper()
	frame := c.receive()
	if frame["id"] != id || frame["type"] != kind {
		c.t.Fatalf("got %v, want a %s for %q", frame, kind, id)
	}
	return frame
}

func firstRow(frame map[string]any) any {
	return frame["rows"].([]any)[0].(map[string]any)["id"]
}

func TestNoCapUnlessToldTo(t *testing.T) {
	_, _, _, dial := renewable(t, Options{})
	client := dial("alice")
	for index := range 50 {
		id := "s-" + strconv.Itoa(index)
		client.subscribe(id, "rows")
		client.expect(id, "snapshot")
	}
}

func TestOneSubscriptionTooManyIsRefusedAlone(t *testing.T) {
	server, rows, _, dial := renewable(t, Options{MaxSubscriptionsPerConnection: 2})
	client := dial("alice")
	client.subscribe("a", "rows")
	client.expect("a", "snapshot")
	client.subscribe("b", "gated")
	client.expect("b", "snapshot")

	client.subscribe("c", "rows")
	if frame := client.expect("c", "error"); frame["reason"] != "Too many subscriptions on this connection: 2 at most" {
		t.Errorf("reason = %v", frame["reason"])
	}
	if open := reads(server); open != 2 {
		t.Errorf("%d reads are open, want 2", open)
	}
	rows.moveTo(Row{ID: "r1", UpdatedAt: "v1"})
	client.expect("a", "patch")

	// Moving is not one more.
	client.subscribe("a", "rows")
	client.expect("a", "snapshot")
	// Another connection has places of its own.
	other := dial("bob")
	other.subscribe("a", "rows")
	other.expect("a", "snapshot")
	// And a closed one leaves its place.
	client.send(UnsubscribeEvent, map[string]any{"id": "b"})
	client.subscribe("c", "rows")
	client.expect("c", "snapshot")
}

func reads(server *Server) int {
	server.registry.mutex.Lock()
	defer server.registry.mutex.Unlock()
	return len(server.registry.windows)
}

func TestRenewAsksTheSourceAgainOnEveryConnection(t *testing.T) {
	server, _, source, dial := renewable(t, Options{})
	alice, bob := dial("alice"), dial("bob")
	for _, client := range []*client{alice, bob} {
		client.subscribe("g", "gated")
		if frame := client.expect("g", "snapshot"); firstRow(frame) != "north" {
			t.Fatalf("got %v", frame)
		}
	}

	source.grant("south")
	server.Renew(context.Background())
	for _, client := range []*client{alice, bob} {
		frame := client.expect("g", "snapshot")
		if firstRow(frame) != "south" || frame["sequence"] != 1.0 {
			t.Errorf("got %v, want south numbered 1", frame)
		}
	}

	source.mutex.Lock()
	defer source.mutex.Unlock()
	for _, raw := range source.raws {
		if raw != `{"q":"g"}` {
			t.Errorf("the query was read as %s", raw)
		}
	}
	asked := strings.Join(source.callers[2:], ",")
	if asked != "alice,bob" && asked != "bob,alice" {
		t.Errorf("asked again for %s", asked)
	}
}

func TestRenewStartsTheSequenceOver(t *testing.T) {
	server, rows, _, dial := renewable(t, Options{})
	client := dial("alice")
	client.subscribe("a", "rows")
	client.expect("a", "snapshot")
	rows.moveTo(Row{ID: "r1", UpdatedAt: "v1"})
	client.expect("a", "patch")

	server.Renew(context.Background())
	if frame := client.expect("a", "snapshot"); frame["sequence"] != 1.0 {
		t.Errorf("sequence = %v, want 1", frame["sequence"])
	}
	// One snapshot, and nothing more from the subscription it replaced.
	client.nothing(50 * time.Millisecond)
}

func TestAQueryRefusedAtARenewalClosesThatSubscriptionAlone(t *testing.T) {
	for _, right := range []string{"", "panic"} {
		server, _, source, dial := renewable(t, Options{MaxSubscriptionsPerConnection: 2})
		client := dial("alice")
		client.subscribe("g", "gated")
		client.expect("g", "snapshot")
		client.subscribe("r", "rows")
		client.expect("r", "snapshot")

		source.grant(right)
		server.Renew(context.Background())
		answers := map[any]any{}
		for range 2 {
			frame := client.receive()
			answers[frame["id"]] = frame["type"]
		}
		if answers["g"] != "error" || answers["r"] != "snapshot" {
			t.Errorf("right %q: got %v", right, answers)
		}

		// Its place is free, and nothing brings it back.
		source.grant("north")
		server.Renew(context.Background(), "gated")
		client.subscribe("s", "rows")
		client.expect("s", "snapshot")
	}
}

// Reopening while ranging over the map renewed some of them twice.
func TestRenewReadsEachSubscriptionOnce(t *testing.T) {
	server, _, source, dial := renewable(t, Options{})
	client := dial("alice")
	for _, id := range []string{"a", "b", "c", "d", "e", "f"} {
		client.subscribe(id, "gated")
		client.expect(id, "snapshot")
	}
	client.send(UnsubscribeEvent, map[string]any{"id": "a"})
	client.subscribe("b", "gated") // read after the unsubscribe
	client.expect("b", "snapshot")

	for round := range 20 {
		source.mutex.Lock()
		source.raws = nil
		source.mutex.Unlock()
		server.Renew(context.Background())
		source.mutex.Lock()
		asked := len(source.raws)
		source.mutex.Unlock()
		if asked != 5 {
			t.Fatalf("round %d: the source was asked %d times for 5 subscriptions", round, asked)
		}
	}
}

// A client that stopped reading must not hold the renewal of the others, nor
// the command that asked for it. Its socket is busy: the write lock is taken.
func TestRenewDoesNotWaitForASocketToTakeItsRefusal(t *testing.T) {
	server, _, source, dial := renewable(t, Options{})
	client := dial("alice")
	client.subscribe("g", "gated")
	client.expect("g", "snapshot")
	var stuck *connection
	server.listeners.Range(func(_, value any) bool {
		stuck = value.(*connection)
		return false
	})

	stuck.writing.Lock()
	source.grant("")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	server.Renew(ctx)
	if ctx.Err() != nil {
		t.Error("Renew waited for a socket that takes nothing")
	}
	// Subscribed again before the refusal could be said: it is not said after.
	source.grant("south")
	client.subscribe("g", "gated")
	for deadline := time.Now().Add(2 * time.Second); reads(server) == 0 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	stuck.writing.Unlock()
	client.expect("g", "snapshot")
	client.nothing(100 * time.Millisecond)
}

func TestRenewOneTopic(t *testing.T) {
	server, _, _, dial := renewable(t, Options{})
	client := dial("alice")
	client.subscribe("g", "gated")
	client.expect("g", "snapshot")
	client.subscribe("r", "rows")
	client.expect("r", "snapshot")

	server.Renew(context.Background(), "gated")
	client.expect("g", "snapshot")
	client.nothing(100 * time.Millisecond)
}

// A subscribe that looked its right up before it changed, and has not opened yet
// when the renewal is asked for: the renewal waits for it, and renews it.
func TestRenewWaitsForASubscribeUnderWay(t *testing.T) {
	server, _, source, dial := renewable(t, Options{})
	client := dial("alice")
	looked, proceed := make(chan struct{}), make(chan struct{})
	var once sync.Once
	source.reading = func() {
		once.Do(func() {
			close(looked)
			<-proceed
		})
	}
	client.subscribe("g", "gated")
	<-looked
	source.grant("south")

	// The wait is bounded by the context, the work is not.
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	server.Renew(ctx)
	if ctx.Err() == nil {
		t.Fatal("Renew returned before the subscribe under way was read again")
	}
	close(proceed)

	// The first may never be sent, replaced before it was: the last one counts.
	for {
		if firstRow(client.expect("g", "snapshot")) == "south" {
			return
		}
	}
}

// Nothing is left behind by renewals racing subscribes, unsubscribes and a
// connection that closes.
func TestRenewWhileSubscriptionsComeAndGo(t *testing.T) {
	server, _, _, dial := renewable(t, Options{})
	client := dial("alice")
	go func() {
		for {
			if _, _, err := client.socket.Read(context.Background()); err != nil {
				return
			}
		}
	}()

	var renewing sync.WaitGroup
	for range 4 {
		renewing.Add(1)
		go func() {
			defer renewing.Done()
			for range 50 {
				server.Renew(context.Background())
			}
		}()
	}
	for index := range 100 {
		id := "s-" + strconv.Itoa(index%5)
		client.subscribe(id, "rows")
		if index%3 == 0 {
			client.send(UnsubscribeEvent, map[string]any{"id": id})
		}
	}
	_ = client.socket.CloseNow()
	renewing.Wait()

	for deadline := time.Now().Add(2 * time.Second); reads(server) != 0; {
		if time.Now().After(deadline) {
			t.Fatalf("%d reads are still open on a closed connection", reads(server))
		}
		time.Sleep(10 * time.Millisecond)
	}
}
