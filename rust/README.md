# softwarity-livewire (Rust)

Live query synchronisation: a client subscribes to a question, receives its
answer, then every answer after it. This is the Rust server of the
[Livewire protocol](../packages/protocol/SPEC.md). It passes the same thirty-six
conformance scenarios as the in-memory, NestJS, Go and Quarkus servers, level 2
included.

```toml
[dependencies]
softwarity-livewire = { git = "https://github.com/softwarity/livewire", tag = "v0.8.0" }
# with axum: features = ["axum"]
```

The package is `softwarity-livewire`; the library inside it is `livewire`. It
carries the version of every other package of a release, and the repository's
tag `vX.Y.Z` is that release: cargo finds the crate in `rust/` by its name.

Edition 2024, Tokio, no `unsafe`.

## A source

```rust
use livewire::{query, Error, Opening, Row, Signal, Source, Wake, Window};
use serde_json::Value;

struct Queues { db: Db, changes: Signal }

impl Source for Queues {
    type Query = QueueQuery;

    // The trust boundary: what arrives is JSON off a socket (`Null` if absent).
    fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<QueueQuery, String> {
        Ok(QueueQuery {
            search: query::text(raw, "search"),
            offset: query::whole(raw, "offset", 0),
            limit: query::limit(raw, "limit", 50),
        })
    }

    // Two queries with the same key share one read.
    fn key(&self, q: &QueueQuery) -> String {
        format!("{:?}|{}|{}", q.search, q.offset, q.limit)
    }

    // What makes it read again: called once per shared read, dropped when it stops.
    fn wake(&self, _q: &QueueQuery) -> Wake {
        self.changes.wake()
    }

    // The window as it stands. Whole, never a delta.
    async fn read(&self, q: &QueueQuery) -> Result<Window, Error> {
        let (rows, total) = self.db.page(q).await?;
        Ok(Window::new(rows).total(total))
    }
}
```

`Signal::notify()` wakes every read that follows the signal — every key, not
one of them — and several notifications before a read gets to them are one
reason to read. A list with nothing to follow answers `Wake::never()`; any
`Stream<Item = ()>` will do through `Wake::from_stream`.

A row is an id, a version and what it shows, written flat on the wire:

```rust
Row::new("orders", "v7").with("depth", 412);
Row::of("orders", "v7", &queue)?; // any struct that serialises to an object
```

**Everything a row shows must be in its version** (SPEC §5.1) — including what
is derived from the clock — or the server believes the row unchanged and never
sends it again.

## A server, on any socket

The server owns no socket: it runs on anything that carries text frames.

```rust
use livewire::{Opening, Options, Registry, Server};

let registry = Registry::new();
registry.register("queues", Queues { db, changes: changes.clone() });

let server = Server::new(registry, Options::default().authorize(|opening| {
    match opening.cookie("session") {
        Some(session) if sessions.is_valid(session) => Ok(()),
        _ => Err("sign in first".into()),
    }
}));
```

Then, for each socket, one of:

```rust
// 1. A Stream<Item = String> of the text frames read, and a TextSink to write to.
livewire::serve(&server, Opening::from(parts), incoming, outgoing).await;

// 2. By hand, when the transport has its own loop.
let (connection, mut outbox) = server.open(Opening::from(parts));
// - connection.receive(&text) for every text frame read (never waits);
// - outbox.next().await gives Outgoing::Text(text) to write, or
//   Outgoing::Close { code, reason } to close with, after which nothing follows;
// - drop(connection) when the socket closes: its subscriptions close with it.
```

`TextSink` is two methods, `send(text)` and `close(code, reason)`. `parts` is
the `http::request::Parts` of the upgrade request, as hyper or axum parse it —
`Opening` also converts from an `http::Request`.

### With axum

```rust
let app = axum::Router::new().route("/api/live", livewire::axum::route(server.clone()));
```

Feature `axum`. The upgrade request — headers, cookies, URL, and the extensions
earlier layers attached — becomes the socket's `Opening`.

## Refusing a socket

`Options::authorize` decides from the upgrade request alone (SPEC §1).
`Err(reason)` puts an `error` frame with id `connection` and that reason in the
outbox, then `Outgoing::Close { code: 1008, … }`, in that order: the frame first,
because a refusal arriving as a bare disconnection cannot be told from a network
fault. The connection ignores whatever it is fed after that.

An authorisation that must await something (a session store) is done by the
transport before `open`, and its result put in the request's extensions, where
`authorize` and the sources read it.

## Who is asking

`read_query` is given the `Opening` of the socket, the same for every
subscription of it (SPEC §5.5):

```rust
opening.header("x-tenant")            // Option<&str>
opening.cookie("session")             // Option<&str>, every Cookie header read
opening.query_param("caller")         // Option<String>, percent-decoded
opening.extensions().get::<Principal>() // what an authentication layer attached
opening.headers() / uri() / method()
```

Who is asking is read there, never in the query, which the client writes and
could fill with someone else — and it is part of the key, so two callers asking
the same query never share a window.

## Too many subscriptions on one connection

```rust
Options::default().max_subscriptions_per_connection(20)
```

One more is answered by an error under its id and opens nothing; the connection
and its other subscriptions go on (SPEC §3.4). Moving an open one is not one
more, and an unsubscribe frees a place. No limit unless you set one. It is per
connection, and a user has one per tab: count what one tab opens.

## When what a caller may see has changed

```rust
server.renew();                 // every topic
server.renew_topic("messages"); // that one alone
```

Every open subscription, on every connection, is read again as if it had just
been opened: `read_query` is called again with the query the client sent
and the request that opened the socket, and the client gets a fresh snapshot
(SPEC §3.5). Call it once the new rights can be read. It returns once
every query was read again, and is called inside a Tokio runtime. Not from a
`read_query`.

- **Look the rights up where the query is read, and put them in the query and its
  key.** A source that only looks them up while reading rows may be answered by a
  read already shared.
- A query refused at a renewal closes that subscription, with an error. To empty a
  list rather than close it, answer an empty window.
- Rights carried by the token are as old as the connection: only a reconnection
  brings new ones.

## Commands and notifications

Level 2 (SPEC §6), optional.

```rust
server.registry().handle("queue.purge", move |payload, opening| {
    let broker = broker.clone();
    async move {
        let name = payload["name"].as_str().ok_or("which queue?")?.to_owned();
        broker.purge(&name).await.map_err(|e| e.to_string())?;
        Ok(None) // or Ok(Some(json!(…))) — never the new state of a list
    }
});

server.notify("import.finished", Some(json!({ "count": 412 })));
```

A command gets exactly one `ack`, whatever happens: done, refused (`Err(reason)`),
a name nothing handles, or a handler that panicked. What it changed reaches the
screens through the subscriptions watching it, not through its answer.

A notification goes to every open socket; one whose outbox is full misses it,
as a reader arriving late would.

## A total that comes later

When `count(*)` takes longer than reading a page, count apart:

```rust
impl CountingSource for Queues {
    async fn read_rows(&self, q: &QueueQuery) -> Result<Window, Error> { … } // read, without counting
    fn count_key(&self, q: &QueueQuery) -> String { … }                      // key, without offset nor limit
    async fn count(&self, q: &QueueQuery) -> Result<u64, Error> { … }        // dropped when nobody waits any more
}

registry.register_counting("queues", Queues { db, changes }); // instead of register
```

A client that asks `deferTotal` then gets the rows at once and the total when it is
counted (SPEC §5.6). One that does not ask is answered by `read`, as before.

- One count per list: every window of it shares the total, whatever its offset.
- Scrolling does not count again. The total is kept 30 seconds after its last
  watcher left, and dropped if anything changes meanwhile.
- A change sends the rows with the total as it was, then the new total.
- The last watcher leaves: a pending count is dropped.

## What the registry does for you

- **One read per question.** Ten clients asking the same thing share one query.
- **Silence on an unchanged read.** A busy feed does not repaint a screen it did
  not move.
- **Bursts gathered.** A salvo of wakes becomes one read (`COALESCE_DEFAULT`,
  300 ms; `Registry::with_coalesce` to change it).
- **The diff, per subscription.** A client that joins mid-stream gets a
  snapshot, and its patches are computed against the rows it actually holds.
- **Back-pressure.** A slow socket makes its subscriptions wait; the windows
  superseded meanwhile are skipped, never queued.
- **Cleanup.** The last watcher leaves, the read stops, its wake is dropped and
  the entry is forgotten.

## Tests

```bash
cargo fmt --check
cargo clippy --all-features --all-targets -- -D warnings
cargo test --all-features
```

The conformance suite (`packages/mock/test/rust-server.spec.ts`) builds
`examples/conformance.rs` and drives it over a real socket.
