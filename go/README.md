# livewire (Go)

Live query synchronisation: a client subscribes to a question, receives its
answer, then every answer after it.

```bash
go get github.com/softwarity/livewire/go
```

There is no registry to publish to — the import path is the repository, and a
version is a git tag. `go/v0.1.0` is what this module is fetched under; the npm
packages carry `v0.1.0` for the same release.

## A server

```go
registry := livewire.NewRegistry(0) // 0 = default coalescing window
registry.Register("messages", &MessagesSource{db: db})

mux.Handle("/my-service/ws", livewire.NewServer(registry, livewire.Options{
    Authorize: func(r *http.Request) bool { return rolesOf(r).Any(known) },
    Refusal:   func(r *http.Request) string { return "no role reached this service" },
}))
```

Registration is explicit. Go has no annotations to discover, and a list of what
a server serves is worth reading anyway.

## A source

```go
type MessagesSource struct{ db *sql.DB; changes chan struct{} }

func (s *MessagesSource) ReadQuery(raw json.RawMessage) (any, error) {
    asked := map[string]any{}
    _ = json.Unmarshal(raw, &asked)
    return query{
        search: livewire.Text(asked, "search"),
        offset: livewire.Whole(asked, "offset", 0),
        limit:  livewire.LimitOf(asked, "limit", 50),
    }, nil
}

func (s *MessagesSource) Key(q any) string { … }        // two identical questions
func (s *MessagesSource) Wake() <-chan struct{} { … }   // what makes it read again
func (s *MessagesSource) Read(ctx context.Context, q any) (livewire.Window, error) { … }
```

## A source that depends on who is asking

A tenant's own rows, a user's own tasks: implement `SourceWithContext` and
register it with `RegisterWithContext`. Same methods as `Source`, but
`ReadQuery` is also given the request that opened the socket, the same for
every subscription of that socket (SPEC §5.5):

```go
func (t tasks) ReadQuery(raw json.RawMessage, opening *http.Request) (any, error) {
	owner := ownerOf(opening)               // who opened the socket, never from raw
	return taskQuery{owner: owner, search: searchOf(raw)}, nil
}

// Who is asking is part of the key: two callers never share a window.
func (t tasks) Key(query any) string { q := query.(taskQuery); return q.owner + "|" + q.search }

registry.RegisterWithContext("tasks", tasks{})
```

Who is asking comes from the opening request, never from the query: the client
writes the query, and could put someone else there. A `Source` is untouched.

## One change, every reader

The registry runs one read per distinct key, and each waits on the channel
`Wake` returns. A send on a Go channel is received once: if `Wake` hands every
read the same channel, a change wakes one of them, and the other filters, or
the other callers of a `SourceWithContext`, stay on what they had.

A source whose keys can differ implements `WakerWithContext` as well. The
registry then calls `WakeContext` instead of `Wake`, once per read, with a
context that ends when that read stops (its last watcher left). Hand each read
its own channel, send on all of them, and forget one when its context ends:

```go
func (s *MessagesSource) WakeContext(ctx context.Context) <-chan struct{} {
	wake := make(chan struct{}, 1)
	s.mutex.Lock()
	s.wakes[wake] = struct{}{}
	s.mutex.Unlock()
	context.AfterFunc(ctx, func() { // the read stopped: forget its channel
		s.mutex.Lock()
		delete(s.wakes, wake)
		s.mutex.Unlock()
	})
	return wake
}

func (s *MessagesSource) changed() { // every read, not one of them
	s.mutex.Lock()
	defer s.mutex.Unlock()
	for wake := range s.wakes {
		select {
		case wake <- struct{}{}:
		default: // already woken: the read will see this change too
		}
	}
}
```

A source without `WakeContext` is woken through `Wake`, as before; a single
channel is right only when every read of the source shares one key.

## A total that comes later

When `count(*)` takes longer than reading a page, count apart:

```go
// Beside Source (or SourceWithContext) and WakeContext, which a Counter needs too.
func (s *MessagesSource) ReadRows(ctx context.Context, q any) (livewire.Window, error) { … } // Read, without counting
func (s *MessagesSource) CountKey(q any) string { return q.(query).search }                  // Key, without offset nor limit
func (s *MessagesSource) Count(ctx context.Context, q any) (int, error) { … }                // ctx ends when nobody waits any more

var _ livewire.Counter = (*MessagesSource)(nil) // one method missing and nothing is deferred: have the compiler say so
```

A client that asks `deferTotal` then gets the rows at once and the total when it is
counted (SPEC §5.6). One that does not ask is answered by `Read`, as before.

- One count per list: every window of it shares the total, whatever its offset.
- Scrolling does not count again. The total is kept 30 seconds after its last
  watcher left, and dropped if anything changes meanwhile.
- A change sends the rows with the total as it was, then the new total.
- The last watcher leaves: the context of a pending count ends.

## What the registry does for you

- **One read per question.** Ten clients asking the same thing share one query.
- **Silence on an unchanged read.** A busy feed does not repaint a screen it did
  not move.
- **Bursts gathered.** A salvo of wakes becomes one read.
- **The diff, per subscription.** A client that joins mid-stream gets a
  snapshot, and its patches are computed against the rows it actually holds.
- **Cleanup.** The last watcher leaves, the read stops and the entry is dropped.

## Too many subscriptions on one connection

```go
livewire.Options{MaxSubscriptionsPerConnection: 20}
```

One more is answered by an error under its id and opens nothing; the connection
and its other subscriptions go on (SPEC §3.4). Moving an open one is not one
more, and an unsubscribe frees a place. No limit unless you set one. It is per
connection, and a user has one per tab: count what one tab opens.

## When what a caller may see has changed

```go
server.Renew(ctx)             // every topic
server.Renew(ctx, "messages") // those alone
```

Every open subscription, on every connection, is read again as if it had just
been opened: `ReadQuery` is called again with the query the client sent
and the request that opened the socket, and the client gets a fresh snapshot
(SPEC §3.5). Call it once the new rights can be read. It returns once
every query was read again; `ctx` bounds that wait, not the work. Not from a
`ReadQuery`.

- **Look the rights up where the query is read, and put them in the query and its
  key.** A source that only looks them up while reading rows may be answered by a
  read already shared.
- A query refused at a renewal closes that subscription, with an error. To empty a
  list rather than close it, answer an empty window.
- Rights carried by the token are as old as the connection: only a reconnection
  brings new ones.

## Commands and notifications

Level 2, and optional.

```go
registry.Handle("flight.acknowledge", func(ctx context.Context, payload json.RawMessage) (any, error) {
    asked := struct{ ID string }{}
    _ = json.Unmarshal(payload, &asked)
    return nil, flights.Acknowledge(ctx, asked.ID)
})

// Something that happened, told once, outside any window.
server.Notify(ctx, "import.finished", map[string]any{"count": 412})
```

Returning an error refuses the command, and its message becomes the reason the
client is given. Every command is answered exactly once, whatever happens -
including one naming something nothing handles.

**What a command changed does not go in its answer.** A list it touched is
republished by its own subscription. Two answers to one question is what this
protocol exists to avoid.

## The one rule to remember

`UpdatedAt` is the version of a row, and **everything the row shows has to be in
it** — not only what a write touched. A value read from the clock changes with
no write behind it, and a version that ignores it makes the server believe the
row unchanged: nothing is published and the client keeps a value that stopped
being true.

See [SPEC.md](../packages/protocol/SPEC.md) for the contract in full. Where this
implementation and the specification disagree, the specification is right.
