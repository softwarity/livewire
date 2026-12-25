// Command conformance stands up a Livewire server exposing exactly what the
// shared scenarios expect, so the TypeScript conformance suite can drive this
// implementation over a real socket.
//
// It is a test fixture, not an example: two sources, one way to make the data
// change, and nothing else.
//
//	go run ./cmd/conformance -addr 127.0.0.1:8080
//
// Sources:
//
//   - `rows`  a list whose newest row arrives at the top
//   - `still` a window that never changes
//   - `mine`  one row, who opened the socket (`?caller=` of its URL)
//   - `counted` a paged list, counted apart from reading it, and slower
//   - `granted` one row, what the caller was last granted (command `grant`)
//
// A connection holds four subscriptions at most, and the command `renew` renews
// them. POST /touch makes an arrival happen.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	livewire "github.com/softwarity/livewire/go"
)

type feed struct {
	mutex    sync.Mutex
	arrivals int
	watchers []chan struct{}
}

func (f *feed) wake() <-chan struct{} {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	watcher := make(chan struct{}, 8)
	f.watchers = append(f.watchers, watcher)
	return watcher
}

func (f *feed) touch() {
	f.mutex.Lock()
	f.arrivals++
	watchers := append([]chan struct{}(nil), f.watchers...)
	f.mutex.Unlock()
	for _, watcher := range watchers {
		select {
		case watcher <- struct{}{}:
		default:
		}
	}
}

func (f *feed) count() int {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	return f.arrivals
}

type rows struct{ feed *feed }

func (r rows) ReadQuery(json.RawMessage) (any, error) { return "", nil }
func (r rows) Key(any) string                         { return "" }
func (r rows) Wake() <-chan struct{}                  { return r.feed.wake() }

func (r rows) Read(context.Context, any) (livewire.Window, error) {
	arrivals := r.feed.count()
	// Newest first, so an arrival pushes the others down without changing
	// them - which is what checks that a row that only moved is not re-sent.
	list := make([]livewire.Row, 0, arrivals+2)
	for index := arrivals; index > 0; index-- {
		list = append(list, livewire.Row{ID: fmt.Sprintf("new-%d", index), UpdatedAt: "v1"})
	}
	list = append(list, livewire.Row{ID: "r1", UpdatedAt: "v1"}, livewire.Row{ID: "r2", UpdatedAt: "v1"})
	total := arrivals + 2
	return livewire.Window{Rows: list, Total: &total}, nil
}

type still struct{ feed *feed }

func (s still) ReadQuery(json.RawMessage) (any, error) { return "", nil }
func (s still) Key(any) string                         { return "" }
func (s still) Wake() <-chan struct{}                  { return s.feed.wake() }

func (s still) Read(context.Context, any) (livewire.Window, error) {
	total := 1
	return livewire.Window{Rows: []livewire.Row{{ID: "always", UpdatedAt: "v1"}}, Total: &total}, nil
}

// mine is who opened the socket, whatever the query claims - SPEC §5.5.
type mine struct{ feed *feed }

func (m mine) ReadQuery(_ json.RawMessage, opening *http.Request) (any, error) {
	if caller := opening.URL.Query().Get("caller"); caller != "" {
		return caller, nil
	}
	return "anonymous", nil
}
func (m mine) Key(query any) string  { return query.(string) }
func (m mine) Wake() <-chan struct{} { return m.feed.wake() }

func (m mine) Read(_ context.Context, query any) (livewire.Window, error) {
	total := 1
	return livewire.Window{Rows: []livewire.Row{{ID: query.(string), UpdatedAt: "v1"}}, Total: &total}, nil
}

// granted is what the caller may see, looked up when the query is read - SPEC
// §3.5. Granted nothing at all, the query is refused.
type granted struct {
	feed   *feed
	rights *sync.Map
}

func (g granted) ReadQuery(_ json.RawMessage, opening *http.Request) (any, error) {
	right, known := g.rights.Load(opening.URL.Query().Get("caller"))
	if !known {
		return "nothing", nil
	}
	if right == "" {
		return nil, errors.New("nothing is granted to you any more")
	}
	return right, nil
}
func (g granted) Key(query any) string  { return query.(string) }
func (g granted) Wake() <-chan struct{} { return g.feed.wake() }

func (g granted) Read(_ context.Context, query any) (livewire.Window, error) {
	total := 1
	return livewire.Window{Rows: []livewire.Row{{ID: query.(string), UpdatedAt: "v1"}}, Total: &total}, nil
}

// counted is `rows` over a longer list, paged, whose total takes its time -
// SPEC §5.6.
type counted struct{ feed *feed }

type countedQuery struct {
	list          string
	offset, limit int
}

var _ livewire.Counter = counted{}

func (c counted) ReadQuery(raw json.RawMessage) (any, error) {
	asked := map[string]any{}
	_ = json.Unmarshal(raw, &asked)
	return countedQuery{
		list:   livewire.Text(asked, "list"),
		offset: livewire.Whole(asked, "offset", 0),
		limit:  livewire.LimitOf(asked, "limit", 50),
	}, nil
}
func (c counted) Key(query any) string {
	asked := query.(countedQuery)
	return fmt.Sprintf("%s|%d|%d", asked.list, asked.offset, asked.limit)
}
func (c counted) CountKey(query any) string                   { return query.(countedQuery).list }
func (c counted) Wake() <-chan struct{}                       { return c.feed.wake() }
func (c counted) WakeContext(context.Context) <-chan struct{} { return c.feed.wake() }

func (c counted) Read(ctx context.Context, query any) (livewire.Window, error) {
	window, _ := c.ReadRows(ctx, query)
	total := c.feed.count() + 5
	window.Total = &total
	return window, nil
}

func (c counted) ReadRows(_ context.Context, query any) (livewire.Window, error) {
	asked := query.(countedQuery)
	list := make([]livewire.Row, 0)
	for index := c.feed.count(); index > 0; index-- {
		list = append(list, livewire.Row{ID: fmt.Sprintf("new-%d", index), UpdatedAt: "v1"})
	}
	for index := 1; index <= 5; index++ {
		list = append(list, livewire.Row{ID: fmt.Sprintf("r%d", index), UpdatedAt: "v1"})
	}
	from := min(asked.offset, len(list))
	return livewire.Window{Rows: list[from:min(from+asked.limit, len(list))]}, nil
}

func (c counted) Count(ctx context.Context, _ any) (int, error) {
	select {
	case <-time.After(100 * time.Millisecond):
		return c.feed.count() + 5, nil
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

func main() {
	address := flag.String("addr", "127.0.0.1:0", "where to listen")
	flag.Parse()

	shared := &feed{}
	// No coalescing: these scenarios are about the protocol, not about how long
	// a burst gathers.
	registry := livewire.NewRegistry(1)
	registry.Register("rows", rows{feed: shared})
	registry.Register("still", still{feed: shared})
	registry.RegisterWithContext("mine", mine{feed: shared})
	registry.Register("counted", counted{feed: shared})
	rights := &sync.Map{}
	registry.RegisterWithContext("granted", granted{feed: shared, rights: rights})

	server := livewire.NewServer(registry, livewire.Options{
		Logger:  slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})),
		Origins: []string{"*"},

		MaxSubscriptionsPerConnection: 4,
	})

	// What a level 2 server must expose for the suite — SPEC §6.
	registry.Handle("touch", func(_ context.Context, _ json.RawMessage) (any, error) {
		shared.touch()
		return nil, nil
	})
	registry.Handle("announce", func(ctx context.Context, _ json.RawMessage) (any, error) {
		server.Notify(ctx, "announcements", map[string]any{"said": "something happened"})
		return nil, nil
	})

	registry.Handle("grant", func(_ context.Context, payload json.RawMessage) (any, error) {
		var asked struct{ Caller, Right string }
		if err := json.Unmarshal(payload, &asked); err != nil {
			return nil, err
		}
		rights.Store(asked.Caller, asked.Right)
		return nil, nil
	})
	registry.Handle("renew", func(ctx context.Context, payload json.RawMessage) (any, error) {
		var asked struct{ Topic string }
		_ = json.Unmarshal(payload, &asked)
		if asked.Topic == "" {
			server.Renew(ctx)
		} else {
			server.Renew(ctx, asked.Topic)
		}
		return nil, nil
	})

	mux := http.NewServeMux()
	mux.Handle("/ws", server)
	mux.HandleFunc("/touch", func(writer http.ResponseWriter, _ *http.Request) {
		shared.touch()
		writer.WriteHeader(http.StatusNoContent)
	})

	listening := &http.Server{Handler: mux}
	listener, err := listen(*address)
	if err != nil {
		panic(err)
	}
	// The port goes to stdout so a test runner that asked for :0 knows where to
	// connect.
	fmt.Printf("listening %s\n", listener.Addr().String())
	_ = listening.Serve(listener)
}

func listen(address string) (net.Listener, error) {
	return net.Listen("tcp", address)
}
