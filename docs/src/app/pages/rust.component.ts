import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CodeComponent } from '../code/code.component';

@Component({
  selector: 'app-rust',
  imports: [CodeComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <h2>Rust server</h2>

    <app-code lang="toml" [code]="install" />

    <p>
      The crate is <code>softwarity-livewire</code>; the library inside it is <code>livewire</code>. It
      carries the version of every other package of a release, and the git tag <code>vX.Y.Z</code> of the
      repository is that release: cargo finds the crate in <code>rust/</code> by its name.
    </p>

    <h3>A server, on any socket</h3>

    <p>
      The server owns no socket. A transport opens a connection with the upgrade request, feeds it the
      text frames it reads, and writes what its outbox gives. That is the whole adaptation layer — which
      is what lets a server that speaks WebSocket through a stack of its own (RFC 6455 written by hand,
      permessage-deflate, no tungstenite) carry Livewire without a second socket library.
    </p>

    <app-code lang="rust" [code]="server" />

    <p>
      With axum, the <code>axum</code> feature does that wiring: <code>livewire::axum::route(server)</code>
      is a <code>GET</code> route that upgrades, and the request it upgrades — headers, cookies, URL, and
      the extensions earlier layers attached — becomes the socket's <code>Opening</code>.
    </p>

    <h3>A source</h3>

    <app-code lang="rust" [code]="source" />

    <div class="callout">
      <code>wake</code> is called once per shared read — once per distinct key — and dropped when that
      read stops. A <code>Signal</code> wakes every read that follows it, not one of them, and several
      notifications before a read gets to them are one reason to read. A list with nothing to follow
      answers <code>Wake::never()</code>.
    </div>

    <h3>Rows</h3>

    <p>
      A <code>Row</code> carries an id, a version and whatever else the screen shows. It serialises
      <strong>flat</strong>: the fields sit beside <code>id</code> and <code>updatedAt</code>, exactly as
      on every other server, because the conformance suite compares frames and not structs.
    </p>

    <app-code lang="rust" [code]="row" />

    <h3>Who is asking, and who may ask</h3>

    <p>
      <code>read_query</code> is given the request that opened the socket, the same for every
      subscription of it. Who is asking is read there — a header, a cookie, a principal an authentication
      layer put in its extensions — never in the query the client wrote, and it is part of the key: two
      callers asking the same query never share a window.
    </p>

    <app-code lang="rust" [code]="opening" />

    <p>
      A refusal is an <code>error</code> frame with id <code>connection</code> and the reason, then a close
      with code 1008, in that order — the outbox holds both, and the transport writes them like anything
      else.
    </p>

    <h3>A total that comes later</h3>

    <p>
      When counting takes longer than reading a page, count apart: a client asking
      <code>deferTotal</code> gets the rows at once and the total when it is counted. Scrolling does not
      count again, a change does. A client that does not ask is answered as before.
    </p>

    <app-code lang="rust" [code]="deferred" />

    <h3>What the registry does for you</h3>

    <ul>
      <li><strong>One read per question.</strong> Ten clients asking the same thing share one query.</li>
      <li><strong>Silence on an unchanged read.</strong> The window is compared by signature, not by hand.</li>
      <li><strong>Bursts gathered.</strong> A salvo of wakes becomes one read — <code>COALESCE_DEFAULT</code>, 300&nbsp;ms.</li>
      <li><strong>The diff, per subscription.</strong> Computed against the rows that client actually received.</li>
      <li><strong>Back-pressure.</strong> A slow socket makes its subscriptions wait, and the windows superseded meanwhile are skipped.</li>
      <li><strong>Cleanup.</strong> The last watcher leaves, the read stops and the entry is dropped.</li>
      <li><strong>A failed read publishes nothing.</strong> It is logged through <code>tracing</code>; the next wake tries again.</li>
    </ul>

    <h3>Too many subscriptions on one connection</h3>

    <app-code lang="rust" [code]="cap" />

    <p>
      One more is answered by an error under its id and opens nothing; the connection and its other
      subscriptions go on. Moving an open one is not one more, and an unsubscribe frees a place. No limit
      unless you set one. It is per connection, and a user has one per tab: count what one tab opens.
    </p>

    <h3>When what a caller may see has changed</h3>

    <app-code lang="rust" [code]="renewal" />

    <p>
      Every open subscription, on every connection, is read again as if it had just been opened:
      <code>read_query</code> is called again with the query the client sent and the request that opened the
      socket, and the client gets a fresh snapshot. A query it now refuses closes that subscription, with
      an error. Call it inside a Tokio runtime.
    </p>

    <div class="callout warn">
      <strong>Look the rights up where the query is read, and put them in the query and its key.</strong> A
      source that only looks them up while reading rows may be answered by a read already shared. Rights
      carried by the token are as old as the connection: only a reconnection brings new ones.
    </div>

    <h3>Commands and notifications</h3>

    <p>Level 2, and optional. A command is a closure registered by name.</p>

    <app-code lang="rust" [code]="commands" />

    <p>
      An <code>Err</code> refuses the command, and its text becomes the reason the client is given.
      Every command is answered exactly once — including one naming something nothing handles, and one
      whose handler panicked.
    </p>

    <div class="callout warn">
      <strong>What a command changed does not go in its answer.</strong> A list it touched is republished
      by its own subscription. Two answers to one question is what this protocol exists to avoid.
    </div>

    <h3>The one rule to remember</h3>

    <div class="callout warn">
      <code>updated_at</code> is the version of a row, and <strong>everything the row shows has to be in
      it</strong>. It is the same rule as on every other server, for the same reason, and it is the one the
      <a routerLink="/protocol">specification</a> writes in bold.
    </div>

    <h3>Tests</h3>

    <p>
      Unit tests mirror the Go suite, the connection is tested with no socket at all, and the shared
      <a routerLink="/conformance">conformance scenarios</a> are driven against a compiled fixture over a
      real socket — level 2 included.
    </p>

    <app-code lang="bash" [code]="tests" />
  `,
})
export class RustComponent {
  protected readonly cap = `Options::default().max_subscriptions_per_connection(20)`;

  protected readonly renewal = `server.renew();                 // every topic
server.renew_topic("messages"); // that one alone`;

  protected readonly deferred = `impl CountingSource for Queues {
    async fn read_rows(&self, q: &QueueQuery) -> Result<Window, Error> { … } // read, without counting
    fn count_key(&self, q: &QueueQuery) -> String { … }                      // key, without offset nor limit
    async fn count(&self, q: &QueueQuery) -> Result<u64, Error> { … }        // dropped when nobody waits any more
}

registry.register_counting("queues", Queues { db, changes }); // instead of register`;

  protected readonly install = `[dependencies]
softwarity-livewire = { git = "https://github.com/softwarity/livewire", tag = "v0.8.0" }
# with axum: features = ["axum"]`;

  protected readonly server = `let registry = Registry::new();
registry.register("queues", Queues { db, changes: changes.clone() });

let server = Server::new(registry, Options::default().authorize(|opening| {
    match opening.cookie("session") {
        Some(session) if sessions.is_valid(session) => Ok(()),
        _ => Err("sign in first".into()), // said on the socket, then 1008
    }
}));

// Any transport: a Stream of the text frames read, and a TextSink to write to.
livewire::serve(&server, Opening::from(parts), incoming, outgoing).await;

// Or by hand, when the transport has its own loop:
let (connection, mut outbox) = server.open(Opening::from(parts));
// connection.receive(&text) for every text frame read;
// outbox.next().await -> Outgoing::Text(text) | Outgoing::Close { code, reason };
// drop(connection) when the socket closes.`;

  protected readonly source = `struct Queues { db: Db, changes: Signal }

impl Source for Queues {
    type Query = QueueQuery;

    // The trust boundary: what arrives is JSON off a socket.
    fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<QueueQuery, String> {
        Ok(QueueQuery {
            search: query::text(raw, "search"),
            offset: query::whole(raw, "offset", 0),
            limit: query::limit(raw, "limit", 50),
        })
    }

    // What two identical questions share, so they share one read.
    fn key(&self, q: &QueueQuery) -> String {
        format!("{:?}|{}|{}", q.search, q.offset, q.limit)
    }

    // What makes it read again: once per shared read.
    fn wake(&self, _q: &QueueQuery) -> Wake {
        self.changes.wake()
    }

    // The window as it stands. Whole, never a delta.
    async fn read(&self, q: &QueueQuery) -> Result<Window, livewire::Error> {
        let (rows, total) = self.db.page(q).await?;
        Ok(Window::new(rows).total(total))
    }
}

// Somewhere a queue changed:
changes.notify();`;

  protected readonly row = `Row::new("orders", "v7")          // the version - see the rule below
    .with("depth", 412)
    .with("consumers", 3);

Row::of("orders", "v7", &queue)?;  // or any struct that serialises to an object`;

  protected readonly opening = `fn read_query(&self, raw: &Value, opening: &Opening) -> Result<TaskQuery, String> {
    let owner = opening
        .extensions().get::<Principal>()          // what an auth layer attached
        .map(|principal| principal.id.clone())
        .or_else(|| opening.cookie("session").map(owner_of))
        .ok_or("nobody signed in")?;              // never from raw
    Ok(TaskQuery { owner, search: query::text(raw, "search") })
}

fn key(&self, q: &TaskQuery) -> String {
    format!("{}|{:?}", q.owner, q.search)          // two callers never share
}`;

  protected readonly commands = `server.registry().handle("queue.purge", move |payload, opening| {
    let broker = broker.clone();
    async move {
        let name = payload["name"].as_str().ok_or("which queue?")?.to_owned();
        broker.purge(&name, opening.cookie("session")).await.map_err(|e| e.to_string())?;
        Ok(None)
    }
});

// Something that happened, told once, outside any window.
server.notify("import.finished", Some(json!({ "count": 412 })));`;

  protected readonly tests = `cd rust && cargo fmt --check && cargo clippy --all-features --all-targets -- -D warnings
cd rust && cargo test --all-features`;
}
