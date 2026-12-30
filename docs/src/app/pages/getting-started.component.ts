import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { MatTabsModule } from '@angular/material/tabs';
import { BrandComponent } from '../brand/brand.component';
import { CodeComponent } from '../code/code.component';

@Component({
  selector: 'app-getting-started',
  imports: [CodeComponent, RouterLink, MatIconModule, MatTabsModule, BrandComponent],
  styles: [
    `
      .tab-label {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .features {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
        gap: 12px;
        margin: 0 0 28px 0;
      }
      .feature-card {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 14px 16px;
        background-color: var(--bg-secondary);
        border: 1px solid var(--border-color);
        border-radius: 8px;
        text-decoration: none;
        transition: all 0.15s;
      }
      .feature-card:hover {
        border-color: var(--accent-purple);
        background-color: rgba(163, 113, 247, 0.1);
        text-decoration: none;
        transform: translateY(-1px);
      }
      /* A brand mark and a Material icon are both sized from here. */
      .feature-icon {
        font-size: 1.4rem;
        width: 1.4rem;
        height: 1.4rem;
        line-height: 1;
        color: var(--accent-purple);
      }
      .feature-title {
        font-weight: 600;
        color: var(--text-primary);
        font-size: 0.95rem;
      }
      .feature-desc {
        color: var(--text-secondary);
        font-size: 0.85rem;
        line-height: 1.45;
      }
      .feature-desc code {
        font-size: 0.85em;
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <h2>Getting started</h2>

    <p>
      <strong>Livewire</strong> keeps a screen in step with what a database holds. A client subscribes
      to a <em>query</em> over one WebSocket; it receives the answer, then every answer after it. No
      polling, no refresh button, and no list maintained twice.
    </p>

    <div class="callout">
      <strong>The idea in one line:</strong> the window — filters, sort, <code>offset</code>,
      <code>limit</code> — is part of the subscription. Scrolling and receiving are the same operation,
      which is what makes a <em>paged</em> list pushable at all.
    </div>

    <h3>What is in the box</h3>

    <div class="features">
      <a routerLink="/protocol" class="feature-card">
        <mat-icon class="feature-icon">swap_horiz</mat-icon>
        <span class="feature-title">One protocol</span>
        <span class="feature-desc">Two client frames, three server frames, and a normative spec.</span>
      </a>
      <a routerLink="/nestjs" class="feature-card">
        <app-brand class="feature-icon" brand="nestjs" />
        <span class="feature-title">NestJS server</span>
        <span class="feature-desc">A base class, a decorator, and your query. The rest is done.</span>
      </a>
      <a routerLink="/go" class="feature-card">
        <app-brand class="feature-icon" brand="go" />
        <span class="feature-title">Go server</span>
        <span class="feature-desc">The same protocol, one <code>http.Handler</code>, no reflection.</span>
      </a>
      <a routerLink="/quarkus" class="feature-card">
        <app-brand class="feature-icon" brand="quarkus" />
        <span class="feature-title">Quarkus server</span>
        <span class="feature-desc">An annotated CDI bean per topic, read on a worker.</span>
      </a>
      <a routerLink="/rust" class="feature-card">
        <app-brand class="feature-icon" brand="rust" />
        <span class="feature-title">Rust server</span>
        <span class="feature-desc">A trait per topic, on Tokio, over any socket that carries text.</span>
      </a>
      <a routerLink="/angular" class="feature-card">
        <app-brand class="feature-icon" brand="angular" />
        <span class="feature-title">Angular client</span>
        <span class="feature-desc">Signals, one socket per tab, a virtual-scroll data source.</span>
      </a>
      <a routerLink="/conformance" class="feature-card">
        <mat-icon class="feature-icon">fact_check</mat-icon>
        <span class="feature-title">Conformance suite</span>
        <span class="feature-desc">The scenarios all five servers pass, run in CI.</span>
      </a>
      <a routerLink="/demo" class="feature-card">
        <mat-icon class="feature-icon">bolt</mat-icon>
        <span class="feature-title">Live demo</span>
        <span class="feature-desc">The real client against a server running in this page.</span>
      </a>
    </div>

    <h3>Install</h3>

    <app-code lang="bash" [code]="install" />

    <p>Or, for a Go server:</p>

    <app-code lang="bash" [code]="installGo" />

    <p>Or, for a Quarkus server:</p>

    <app-code lang="xml" [code]="installQuarkus" />

    <p>Or, for a Rust server:</p>

    <app-code lang="toml" [code]="installRust" />

    <h3>The server: what this list is</h3>

    <p>
      A source answers one question: <em>what does this window hold, right now</em>. It never computes
      a delta — that is the server's business, and it is done per subscriber. The same four answers,
      whichever server you run: what a question is, what two identical questions share, what makes the
      list read again, and the window as it stands.
    </p>

    <mat-tab-group animationDuration="0ms" mat-stretch-tabs="false">
      <mat-tab>
        <ng-template mat-tab-label>
          <span class="tab-label"><app-brand brand="nestjs" /> NestJS</span>
        </ng-template>
        <app-code lang="ts" [code]="source" />
        <p>
          Register it as a provider in its own module. There is nothing central to edit — the registry
          finds it by its decorator. <a routerLink="/nestjs">The NestJS server</a>.
        </p>
      </mat-tab>
      <mat-tab>
        <ng-template mat-tab-label>
          <span class="tab-label"><app-brand brand="go" /> Go</span>
        </ng-template>
        <app-code lang="go" [code]="sourceGo" />
        <p>
          Registration is explicit, and the server is one <code>http.Handler</code> mounted wherever the
          application wants it. <a routerLink="/go">The Go server</a>.
        </p>
      </mat-tab>
      <mat-tab>
        <ng-template mat-tab-label>
          <span class="tab-label"><app-brand brand="quarkus" /> Quarkus</span>
        </ng-template>
        <app-code lang="java" [code]="sourceQuarkus" />
        <p>
          A CDI bean, found by its annotation; <code>read</code> runs on a worker, so Panache or JDBC is
          fine there. The socket opens at <code>livewire.path</code>.
          <a routerLink="/quarkus">The Quarkus server</a>.
        </p>
      </mat-tab>
      <mat-tab>
        <ng-template mat-tab-label>
          <span class="tab-label"><app-brand brand="rust" /> Rust</span>
        </ng-template>
        <app-code lang="rust" [code]="sourceRust" />
        <p>
          Registration is explicit, and the server owns no socket: <code>serve</code> runs it over any
          stream of text frames, and the <code>axum</code> feature adds a ready-made route.
          <a routerLink="/rust">The Rust server</a>.
        </p>
      </mat-tab>
    </mat-tab-group>

    <h3>The client: what this screen shows</h3>

    <app-code lang="ts" [code]="provide" />

    <app-code lang="ts" [code]="screen" />

    <app-code lang="html" [code]="markup" />

    <p>
      That is the whole integration. The viewport's rendered range moves the window, the window is
      re-subscribed, and the server answers with a snapshot — then patches until the screen asks
      something else.
    </p>

    <h3>The one rule to remember</h3>

    <div class="callout warn">
      <strong>Everything a row shows has to be in its version</strong> — not only what a write touched.
      <code>updatedAt</code> is what the diff compares. A value derived from the clock (is it late? which
      side of "now" is it on?) changes with no write behind it: a version that ignores it makes the
      server believe the row unchanged, nothing is published, and the client keeps a value that stopped
      being true.
    </div>

    <h3>What it is not</h3>

    <ul>
      <li>
        <strong>Not Firebase.</strong> No database of its own, no local cache, no optimistic writes, no
        conflict resolution. It runs on your Postgres, with your SQL.
      </li>
      <li>
        <strong>Not Laravel Livewire or Phoenix LiveView.</strong> Those push HTML, because the server
        owns the rendering. This pushes data and the client renders.
      </li>
      <li>
        <strong>Not a generic pub/sub.</strong> One client frame opens a subscription, one closes it.
        That is the whole vocabulary.
      </li>
    </ul>

    <h3>Status</h3>

    <p>
      Extracted from a service in production. The protocol is specified and frozen enough to implement
      against; five server implementations pass the same
      <a routerLink="/conformance">conformance suite</a>. See
      <a href="https://github.com/softwarity/livewire/blob/main/TODO.md" target="_blank" rel="noopener">TODO.md</a>
      for what is done, what is next, and why in that order.
    </p>
  `,
})
export class GettingStartedComponent {
  protected readonly install = `npm install @softwarity/nestjs-livewire   # the server
npm install @softwarity/livewire           # the Angular client`;

  protected readonly installGo = `go get github.com/softwarity/livewire/go`;

  protected readonly installQuarkus = `<dependency>
    <groupId>io.softwarity</groupId>
    <artifactId>quarkus-livewire</artifactId>
    <version>0.4.0</version>
</dependency>`;

  protected readonly installRust = `[dependencies]
softwarity-livewire = { git = "https://github.com/softwarity/livewire", tag = "v0.8.0" }`;

  protected readonly source = `@Injectable()
@LiveTopic('messages')
export class MessagesSource extends PagedSource<MessageFilters> {
  constructor(private readonly messages: MessageService, private readonly events: EventsService) {
    super();
  }

  // The trust boundary: what arrives is JSON off a socket.
  protected readFilters(raw: JsonObject): MessageFilters {
    return { search: text(raw['search']) };
  }

  // What two identical questions share, so they share one read.
  protected keyOfFilters(filters: MessageFilters): string {
    return filters.search ?? '';
  }

  // The window as it stands. Whole, never a delta.
  protected readPage(filters: MessageFilters, offset: number, limit: number) {
    return this.messages.window(filters, offset, limit);
  }

  // What makes it read again.
  protected wake() {
    return onChanges(this.events.changes);
  }
}`;

  protected readonly sourceGo = `type MessagesSource struct {
    db      *sql.DB
    changes chan struct{}
}

// The trust boundary: what arrives is JSON off a socket.
func (s *MessagesSource) ReadQuery(raw json.RawMessage) (any, error) {
    asked := map[string]any{}
    _ = json.Unmarshal(raw, &asked)
    return query{search: livewire.Text(asked, "search"),
        offset: livewire.Whole(asked, "offset", 0), limit: livewire.LimitOf(asked, "limit", 50)}, nil
}

// What two identical questions share, so they share one read.
func (s *MessagesSource) Key(q any) string { return fmt.Sprint(q) }

// What makes it read again.
func (s *MessagesSource) Wake() <-chan struct{} { return s.changes }

// The window as it stands. Whole, never a delta.
func (s *MessagesSource) Read(ctx context.Context, q any) (livewire.Window, error) {
    rows, total, err := s.page(ctx, q.(query))
    return livewire.Window{Rows: rows, Total: &total}, err
}

registry := livewire.NewRegistry(0)
registry.Register("messages", &MessagesSource{db: db, changes: changes})
mux.Handle("/ws", livewire.NewServer(registry, livewire.Options{}))`;

  protected readonly sourceQuarkus = `@LiveTopic("messages")
@ApplicationScoped
public class MessagesSource implements Source<MessageQuery> {

    // The trust boundary: what arrives is JSON off a socket.
    public MessageQuery readQuery(JsonNode raw) {
        return new MessageQuery(Queries.text(raw, "search"), Queries.whole(raw, "offset", 0),
                Queries.limitOf(raw, "limit", 50));
    }

    // What two identical questions share, so they share one read.
    public String key(MessageQuery q) {
        return q.search() + "|" + q.offset() + "|" + q.limit();
    }

    // What makes it read again.
    public Multi<?> wake() {
        return events.changes();
    }

    // The window as it stands. Whole, never a delta - on a worker, it may block.
    public Window read(MessageQuery q) {
        return Window.page(messages.window(q), messages.count(q));
    }
}`;

  protected readonly sourceRust = `struct Messages { db: Db, changes: Signal }

impl Source for Messages {
    type Query = MessageQuery;

    // The trust boundary: what arrives is JSON off a socket.
    fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<MessageQuery, String> {
        Ok(MessageQuery {
            search: query::text(raw, "search"),
            offset: query::whole(raw, "offset", 0),
            limit: query::limit(raw, "limit", 50),
        })
    }

    // What two identical questions share, so they share one read.
    fn key(&self, q: &MessageQuery) -> String {
        format!("{:?}|{}|{}", q.search, q.offset, q.limit)
    }

    // What makes it read again.
    fn wake(&self, _q: &MessageQuery) -> Wake {
        self.changes.wake()
    }

    // The window as it stands. Whole, never a delta.
    async fn read(&self, q: &MessageQuery) -> Result<Window, livewire::Error> {
        let (rows, total) = self.db.page(q).await?;
        Ok(Window::new(rows).total(total))
    }
}

let registry = Registry::new();
registry.register("messages", Messages { db, changes });
let app = Router::new().route("/ws", livewire::axum::route(Server::new(registry, Options::default())));`;

  protected readonly provide = `// app.config.ts
providers: [provideLivewire({ path: '/my-service/ws' })]`;

  protected readonly screen = `export class MessagesComponent {
  private readonly topic = new LiveTopic<MessageRow>(inject(LivewireClient), 'messages');

  readonly source = new LiveWindowDataSource<MessageRow>(() => this.topic.resync());

  // What the server says the whole list is, as a signal.
  readonly total = this.source.length;

  search(filters: MessageFilters): void {
    this.source.reset((offset, limit) => this.topic.window(filters, offset, limit));
  }
}`;

  protected readonly markup = `<cdk-virtual-scroll-viewport itemSize="48">
  <div *cdkVirtualFor="let row of source" [class.fresh]="source.fresh(row?.id)">
    ...
  </div>
</cdk-virtual-scroll-viewport>`;
}
