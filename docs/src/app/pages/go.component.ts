import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CodeComponent } from '../code/code.component';

@Component({
  selector: 'app-go',
  imports: [CodeComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <h2>Go server</h2>

    <app-code lang="bash" [code]="install" />

    <p>
      There is no registry to publish a Go module to: the import path <em>is</em> the repository, and a
      version is a git tag. A release posts two tags at once — <code>v0.1.0</code> for the npm packages
      and <code>go/v0.1.0</code> for this module — so the two sides of one wire never carry different
      numbers.
    </p>

    <h3>A server</h3>

    <p>
      One <code>http.Handler</code>, mounted wherever the application wants it. No framework, no
      reflection, no init-time magic.
    </p>

    <app-code lang="go" [code]="server" />

    <p>
      Registration is explicit. Go has no annotations to discover — and a list of what a server serves is
      worth reading anyway.
    </p>

    <h3>A source</h3>

    <app-code lang="go" [code]="source" />

    <div class="callout">
      <code>Wake()</code> must not be closed while the source is in use. A source with nothing to follow
      returns a channel that never sends.
    </div>

    <div class="callout">
      One read runs per distinct key, and a send on a Go channel is received once: a single
      <code>Wake()</code> channel wakes one of those reads per change. A source whose keys can differ
      (filters, or who is asking) implements <code>WakerWithContext</code> as well: the registry calls
      <code>WakeContext(ctx)</code> once per read instead, with a context that ends when that read stops,
      and the source hands each read its own channel, sends on all of them, and forgets one when its
      context ends (<code>context.AfterFunc</code>). See the module's README for the code.
    </div>

    <h3>Rows</h3>

    <p>
      A <code>Row</code> carries an id, a version and whatever else the screen shows. It marshals
      <strong>flat</strong>: the fields sit beside <code>id</code> and <code>updatedAt</code>, exactly as
      they do on the TypeScript side, because the conformance suite compares frames and not structs.
    </p>

    <app-code lang="go" [code]="row" />

    <h3>A source that depends on who is asking</h3>

    <p>
      A tenant's own rows, a user's own tasks: the source is also given the request that opened the
      socket, the same for every subscription of that socket. Who is asking is read there, never in the
      query the client wrote, and it is part of the key: two callers asking the same query never share
      a window.
    </p>

    <app-code lang="go" [code]="contextual" />

    <h3>A total that comes later</h3>

    <p>
      When counting takes longer than reading a page, count apart: a client asking
      <code>deferTotal</code> gets the rows at once and the total when it is counted. Scrolling does not
      count again, a change does. A client that does not ask is answered as before.
    </p>

    <app-code lang="go" [code]="deferred" />

    <h3>What the registry does for you</h3>

    <ul>
      <li><strong>One read per question.</strong> Ten clients asking the same thing share one query.</li>
      <li><strong>Silence on an unchanged read.</strong> The window is compared by signature, not by hand.</li>
      <li><strong>Bursts gathered.</strong> A salvo of wakes becomes one read — <code>CoalesceDefault</code>, 300&nbsp;ms.</li>
      <li><strong>The diff, per subscription.</strong> Computed against the rows that client actually received.</li>
      <li><strong>Cleanup.</strong> The last watcher leaves, the pump stops and the entry is dropped.</li>
      <li><strong>A failed read publishes nothing.</strong> It is logged; the subscription stays open and the next wake tries again.</li>
    </ul>

    <h3>Too many subscriptions on one connection</h3>

    <app-code lang="go" [code]="cap" />

    <p>
      One more is answered by an error under its id and opens nothing; the connection and its other
      subscriptions go on. Moving an open one is not one more, and an unsubscribe frees a place. No limit
      unless you set one. It is per connection, and a user has one per tab: count what one tab opens.
    </p>

    <h3>When what a caller may see has changed</h3>

    <app-code lang="go" [code]="renewal" />

    <p>
      Every open subscription, on every connection, is read again as if it had just been opened:
      <code>ReadQuery</code> is called again with the query the client sent and the request that opened the
      socket, and the client gets a fresh snapshot. A query it now refuses closes that subscription, with
      an error. <code>ctx</code> bounds the wait, not the work.
    </p>

    <div class="callout warn">
      <strong>Look the rights up where the query is read, and put them in the query and its key.</strong> A
      source that only looks them up while reading rows may be answered by a read already shared. Rights
      carried by the token are as old as the connection: only a reconnection brings new ones.
    </div>

    <h3>Commands and notifications</h3>

    <p>Level 2, and optional. Registration is explicit, as it is for a source.</p>

    <app-code lang="go" [code]="commands" />

    <p>
      Returning an error refuses the command, and its message becomes the reason the client is given.
      Every command is answered exactly once — including one naming something nothing handles.
    </p>

    <div class="callout warn">
      <strong>What a command changed does not go in its answer.</strong> A list it touched is republished
      by its own subscription. Two answers to one question is what this protocol exists to avoid.
    </div>

    <h3>The one rule to remember</h3>

    <div class="callout warn">
      <code>UpdatedAt</code> is the version of a row, and <strong>everything the row shows has to be in
      it</strong>. It is the same rule as on the NestJS side, for the same reason, and it is the one the
      <a routerLink="/protocol">specification</a> writes in bold.
    </div>

    <h3>Tests</h3>

    <p>
      The Go suite runs under <code>-race</code> in CI, and the shared
      <a routerLink="/conformance">conformance scenarios</a> are driven against a compiled binary over a
      real socket — the same list the TypeScript servers answer, level 2 included.
    </p>

    <app-code lang="bash" [code]="tests" />
  `,
})
export class GoComponent {
  protected readonly cap = `livewire.Options{MaxSubscriptionsPerConnection: 20}`;

  protected readonly renewal = `server.Renew(ctx)             // every topic
server.Renew(ctx, "messages") // those alone`;

  protected readonly deferred = `func (s *MessagesSource) ReadRows(ctx context.Context, q any) (livewire.Window, error) { … } // Read, without counting
func (s *MessagesSource) CountKey(q any) string { return q.(query).search }                  // Key, without offset nor limit
func (s *MessagesSource) Count(ctx context.Context, q any) (int, error) { … }                // ctx ends when nobody waits any more

var _ livewire.Counter = (*MessagesSource)(nil) // one method missing and nothing is deferred: have the compiler say so`;

  protected readonly install = `go get github.com/softwarity/livewire/go`;

  protected readonly server = `registry := livewire.NewRegistry(0) // 0 = default coalescing window
registry.Register("messages", &MessagesSource{db: db})

mux.Handle("/my-service/ws", livewire.NewServer(registry, livewire.Options{
    Authorize: func(r *http.Request) bool { return rolesOf(r).Any(known) },
    Refusal:   func(r *http.Request) string { return "no role reached this service" },
    Origins:   []string{"app.example.com"}, // empty means same-origin only
}))`;

  protected readonly source = `type MessagesSource struct {
    db      *sql.DB
    changes chan struct{}
}

// The trust boundary: what arrives is JSON off a socket.
func (s *MessagesSource) ReadQuery(raw json.RawMessage) (any, error) {
    asked := map[string]any{}
    _ = json.Unmarshal(raw, &asked)
    return query{
        search: livewire.Text(asked, "search"),
        offset: livewire.Whole(asked, "offset", 0),
        limit:  livewire.LimitOf(asked, "limit", 50),
    }, nil
}

// What two identical questions share, so they share one read.
func (s *MessagesSource) Key(q any) string {
    asked := q.(query)
    return fmt.Sprintf("%s|%d|%d", asked.search, asked.offset, asked.limit)
}

// What makes it read again. Only the fact of a send is read, never its value.
func (s *MessagesSource) Wake() <-chan struct{} { return s.changes }

// The window as it stands. Whole, never a delta.
func (s *MessagesSource) Read(ctx context.Context, q any) (livewire.Window, error) {
    rows, total, err := s.page(ctx, q.(query))
    if err != nil {
        return livewire.Window{}, err
    }
    return livewire.Window{Rows: rows, Total: &total}, nil
}`;

  protected readonly contextual = `type tasks struct{}

// A SourceWithContext: ReadQuery also gets the request that opened the socket.
func (t tasks) ReadQuery(raw json.RawMessage, opening *http.Request) (any, error) {
	return taskQuery{owner: ownerOf(opening), search: searchOf(raw)}, nil // never from raw
}

func (t tasks) Key(query any) string {
	q := query.(taskQuery)
	return q.owner + "|" + q.search // two callers never share
}

// Wake and Read as for a Source.

registry.RegisterWithContext("tasks", tasks{})`;

  protected readonly row = `livewire.Row{
    ID:        "m-901",
    UpdatedAt: "v7", // the version - see the rule below
    Data:      map[string]any{"text": "…", "station": "LFPG"},
}`;

  protected readonly commands = `registry.Handle("flight.acknowledge", func(ctx context.Context, payload json.RawMessage) (any, error) {
    asked := struct{ ID string \`json:"id"\` }{}
    _ = json.Unmarshal(payload, &asked)
    return nil, flights.Acknowledge(ctx, asked.ID)
})

// Something that happened, told once, outside any window.
server.Notify(ctx, "import.finished", map[string]any{"count": 412})`;

  protected readonly tests = `cd go && go vet ./... && go test -race ./...`;
}
