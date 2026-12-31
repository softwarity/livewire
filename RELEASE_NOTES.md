# Release Notes

## NEXT RELEASE

---

## 0.10.2

### Changes

- **`@softwarity/livewire` is built with Angular 22**, no longer with Angular 19. It still installs on Angular 19 and later, and nothing changes in how it is used. The other packages are unchanged.

---

## 0.10.1

### Security

- **Published without a stored token** - the npm packages now go through trusted publishing: npm accepts them only from this repository's release job, once approved, with their provenance. Nothing changes in how they are used.

---

## 0.10.0

### Features

- **A cap on the subscriptions of one connection** (SPEC §3.4), unlimited unless set. One more is answered by an error under its id and opens nothing; the connection and its other subscriptions go on. Moving an open one is not one more, an unsubscribe frees a place. Go `Options.MaxSubscriptionsPerConnection`, NestJS and in-memory `maxSubscriptionsPerConnection`, Quarkus `livewire.max-subscriptions-per-connection`, Rust `Options::max_subscriptions_per_connection`.
- **Renewing the open subscriptions** (SPEC §3.5), for when what a caller may see has changed. The source reads each query again, with the request that opened the socket, and the client gets a fresh snapshot, with nothing to change on its side. A query now refused closes that subscription alone, with an error. Go `Server.Renew(ctx, topics...)`, NestJS `LivewireNotifier.renew(topic?)`, Quarkus `Livewire.renew()` and `renew(topic)`, Rust `Server::renew` and `renew_topic`, in-memory `renew(topic?)`. The rights a source looks up belong in its query and its key; those a token carries still need a reconnection.
- **Conformance**: eight more server scenarios and one more client one. A server's fixture exposes a fifth source, `granted`, the commands `grant` and `renew`, and allows four subscriptions on a connection.

### Fixes

- **NestJS and in-memory: a query the source refuses is answered by an error under its id** (SPEC §3.1), and what was open under that id stays, as on the other servers. NestJS closed the previous subscription and told the client nothing; the in-memory server threw at whoever sent the frame.
- **NestJS: a list whose read fails is told so**, by an error under its id, and closed. It used to stop without a word.

---

## 0.9.1

### Fixes

- **Go: a subscription that ends mid-write no longer closes the socket.** A window that moved (the same id subscribed again) or an unsubscribe cancelled the context its frame was being written with, and the WebSocket closed on it, taking every other subscription of the connection along. Writes are now bound to the connection; a closed subscription only drops the frame it had not started.

---

## 0.9.0

### Features

- **A total that comes later** (SPEC §5.6). A client that subscribes with `deferTotal: true` gets the rows at once, and the total in a patch once counted. Nothing changes for a client that does not ask, or a source that cannot count apart.
- **Servers**: a source opts in by counting apart from reading. Go `Counter`, Quarkus `Counting<Q>`, Rust `CountingSource` with `register_counting`, NestJS `rowsOfPage` and `countOfFilters` on a `PagedSource`, in-memory `countFor`. One count per list, kept while a client scrolls, redone after a change, cancelled when nobody waits (Quarkus lets a blocking count finish).
- **Angular**: `new LiveWindowDataSource(onDrift, window, { deferTotal: true })`, and pass the third argument of `reset`'s callback on to `LiveTopic.window`. `totalPending()` is true while `length()` is only a floor.
- **Conformance**: eight more server scenarios and two more client ones. A server's fixture exposes a fourth source, `counted`.

### Fixes

- **Go: a slow watcher gets the newest window.** One published while the previous was still unread was dropped, and stayed unsaid until the next change.
- **Angular: a window opened on a live in-memory server keeps its snapshot.** The client asked before it listened, and that server answers at once. A real socket was not concerned.

---

## 0.8.0

### Features

- **A Rust server**, the crate `softwarity-livewire` (`rust/`, library `livewire`): the fifth implementation of the contract, and it passes the same nineteen conformance scenarios as the in-memory, NestJS, Go and Quarkus servers, level 2 included, over a real socket (`packages/mock/test/rust-server.spec.ts` drives `rust/examples/conformance.rs`). Edition 2024, on Tokio, no `unsafe`. A source implements `Source` — `read_query(raw, opening)`, `key`, `wake` and an `async fn read` — and is registered by topic on a `Registry`; `Signal::notify()` wakes every shared read that follows it, every key and not one of them. The server owns no socket: `Server::open(opening)` answers a `Connection` fed with the text frames read and an `Outbox` of what to write back (a text frame, or a close with its code), and `serve` drives the two over any `Stream` of text and any `TextSink` — a server with a WebSocket stack of its own carries Livewire without a second one. The `axum` feature adds a ready-made route. The upgrade request is the socket's `Opening` (`header`, `cookie`, `query_param`, `extensions`), read by every subscription of the socket and by its commands; `Options::authorize` refuses with a reason, sent as the `error` frame before the 1008 close. Commands are closures registered by name and answered exactly once, a handler that panics included; `Server::notify` tells every open socket. The crate carries the version of the release and is fetched from git under its tag (`softwarity-livewire = { git = "https://github.com/softwarity/livewire", tag = "vX.Y.Z" }`); the release publishes it to crates.io as soon as the organisation has a `CARGO_REGISTRY_TOKEN`, and CI runs `cargo fmt`, `clippy -D warnings`, its tests and a packaging dry run.

### Documentation

- **A Rust page on the site**, and Rust beside NestJS, Go and Quarkus in the README, the getting-started tabs and the conformance page.

---

## 0.7.0

### Fixes

- **Go: one change wakes every read of a source**, not one of them. The registry runs one read per distinct key, each waiting on the channel `Wake` returns, and a send on a Go channel is received once: a source handing every read the same channel woke one of them per change, and the other filters, or the other callers of a `SourceWithContext`, stayed on what they had. A source may now implement `WakerWithContext` beside `Wake`: the registry calls `WakeContext(ctx)` once per read, with a context that ends when that read stops, so the source hands each read its own channel, sends on all of them, and forgets one when its context ends (`context.AfterFunc`). A source without it is woken through `Wake`, as before. The NestJS and Quarkus servers are not concerned: an Observable and a Multi deliver to every subscriber.
- **Go: a read registers its wake before its first read**, so a change landing between the two is no longer lost.
- **Go: a watcher leaving while its window is published** no longer races the send (a send on the channel `leave` had just closed could panic), and a late watcher can no longer be handed the window it joined on after a newer one.

---

## 0.6.0

### Features

- **A source may answer by who is asking** (SPEC §5.5): a tenant's own rows, a user's own tasks. The source is given the request that opened the socket, the same for every subscription of that socket, beside the query the client wrote; who is asking is read there, never in the query, which the client writes and could fill with someone else, and it is part of the source's key, so two callers asking the same query never share a window. On Quarkus a `SourceWithContext<Q>` (`readQuery(JsonNode raw, RoutingContext opening)`, the rest as `Source`); on Go a `SourceWithContext` registered with `registry.RegisterWithContext` (`ReadQuery(raw, opening *http.Request)`); on NestJS a second parameter of `readQuery` (`opening: IncomingMessage`); on the in-memory server `connect(opening)`, read by `readQuery(raw, opening)` and `authorize(opening)`. A `Source` is untouched everywhere. Two conformance scenarios, passed by the four servers: a source answers who opened the socket whatever the query claims, and two callers asking the same query do not share a window (a harness's `Wire.as(caller)` opens a second connection; over a real socket the fixtures read the caller from `?caller=`).

---

## 0.5.0

### Features

- **A Quarkus server**, `io.softwarity:quarkus-livewire` (`quarkus/`): the fourth implementation of the contract, and it passes the same seventeen conformance scenarios as the in-memory, NestJS and Go servers, level 2 included, over a real socket (`packages/mock/test/quarkus-server.spec.ts` drives the `quarkus/conformance` fixture). A source is a CDI bean annotated `@LiveTopic` implementing `Source<Q>` — `readQuery`, `key`, `wake` (a Mutiny `Multi`) and `read`, which runs on a worker so a Panache or JDBC read may block. Commands are `@LiveCommand` methods of a bean implementing `LiveCommands`; `Livewire.notify(topic, payload)` tells every client; a `LivewireAuthorizer` bean, if there is one, decides who opens the socket. The socket is a route at `livewire.path` on the application's router, so under `quarkus.http.root-path` like any other. Built against Quarkus 3.40 and Java 21; the version follows the npm packages (`scripts/version-all.mjs` writes the poms too), and CI runs its tests and the conformance suite against it.

- **On Maven Central.** `io.softwarity:quarkus-livewire` is published with the npm packages, under the same version, signed and with its sources and javadoc. A release now publishes everything before it pushes anything: if a registry refuses, no tag, no GitHub Release and no commit are left behind.

### Documentation

- **One source, three servers.** The README and the getting-started page show the same source in NestJS, Go and Quarkus side by side, and the site has a Quarkus page.

---

## 0.4.0

### Features

- **Level 2: commands and notifications** — implemented in all three servers and in the Angular client, and specified in `SPEC.md` §6 before any of them was written.

  `command(name, payload)` asks for something to be done and gets **exactly one** acknowledgement, whatever happens: done, refused, or a name the server does not handle. A client that hears nothing back cannot tell a slow write from a lost frame. On NestJS a command is a method carrying `@LiveCommand('name')`; on Go it is `registry.Handle(name, …)`; from a screen it is `client.command(name, payload)`.

  `notify(topic, payload)` tells the screens that something happened, outside any window: no id, no sequence, nothing to apply. `LivewireNotifier.notify(…)` on NestJS, `server.Notify(ctx, …)` on Go, `client.notifications(topic)` on a screen.

  **The acknowledgement is not the new state.** A list a command changed is republished by its own subscription, on that source's schedule — so do not read rows out of `result`. Two answers to one question is the mistake this protocol exists to avoid, and the one rule the spec writes in bold here.

  Both are optional: a server may implement neither, and a client must tolerate one that does. `scenariosFor(level)` and `clientScenariosFor(level)` say which a fixture claims, so a skipped scenario cannot pass for a green one.

- **`LivewireModule` is global.** `forRoot` is called once at the root, so a feature module that wants to announce something had no second chance to import it. Nothing in that module holds application state.

---

## 0.3.0

### Features

- **`@softwarity/livewire-protocol` and `-mock` ship for `import` as well as `require`.** They were CommonJS only, which every bundler consuming them reports as an optimization bailout — it cannot see through `require` to know what is unused, so the whole package lands in the bundle. Nest stays on the `require` branch, browsers and bundlers take the `import` one, and the warning is gone from the doc site's build.

- **A conformance suite for clients**, `CLIENT_SCENARIOS`, beside the one for servers. Eleven scenarios that feed frames in and read what the screen would show and what the client sent back — the transport and the list, both halves. The asymmetry was expensive: two defects shipped in 0.2.x because thirty-two tests all pointed at servers. Driving it needs a `Consumer` — open, close, deliver, drop, settle, and what the list holds — which is what turns "we also have a React client" into a test run.

### Breaking

- **`length` and `pivot` are signals, and `onTotal` is gone.** They were getters, which a `computed` cannot follow: it reads the value once and never re-runs, because nothing tells it the value moved. A screen deriving from them — a counter, a divider drawn at `pivot` — had to watch `changes` and read the getter inside, which is exactly this signal written by hand and easy to forget. With `length()` a signal, the `onTotal` callback the constructor took is redundant, so it is removed.

  Migrating: `source.length` becomes `source.length()`, `source.pivot` becomes `source.pivot()`, and the constructor loses its first argument — `new LiveWindowDataSource(onDrift, window)`. Whatever `onTotal` was writing into, read `source.length` instead.

- **Angular 19 is the floor**, up from 18. The data source now writes signals when a frame lands, and a frame can land inside the `effect` that called `reset` — a synchronous server does exactly that — which Angular 18 refuses. 19 allows it.

---

## 0.2.4

### Fixes

- **A subscription opened before the socket finished connecting died there.** A `WebSocket` still in `CONNECTING` *throws* on `send` rather than ignoring it, and that exception came straight back out of `watch`'s subscribe function — tearing down the very subscription being opened. On a page refresh that is every list a screen asks for before the handshake completes, and none of them came back: the client's `onopen` re-sent them, but nobody was listening any more. Frames now wait for the handshake, which was always the intent. The in-memory server could not show this on its own — its socket accepts frames at any time — so the test drives one that refuses like a real one.
- The indicator says **"Live data"** rather than "Live": the dot is small, and the tooltip is where a reader finds out what it stands for.

---

## 0.2.3

### Fixes

- **`<lw-live-indicator>` is a lit dot now, and it sits where it belongs.** A disc with a soft halo of its own colour, and a flare that leaves it and fades — the state stays steady and what says "live" happens around it, instead of the dot jumping every second. The host also centres itself, so a row aligning its children to the top no longer strands it above the text beside it.
- **The component's styles were half-dropped by the browser.** They carried `//` comments, which are SCSS: in the plain CSS of an inline `styles` block that is an invalid selector, and it swallowed the rule after it — the dot had no size and no colour at all. Only visible on a real page, which is where it was found.

---

## 0.2.2

### Fixes

- The indicator's animation was softened. Superseded by the next release, which rebuilt it.

---

## 0.2.1

### Fixes

- **`@softwarity/livewire` shipped its sources instead of its build.** The Angular package was published from the workspace root, where there is no `main`, no typings and no bundle — ng-packagr writes all of that into `dist`, and that directory *is* the package. Installing 0.1.0, 0.1.1 or 0.2.0 gave you a folder of TypeScript that resolves to nothing. Now published from `packages/angular/dist`. The other three packages carry `main`/`types` of their own and were always fine.

---

## 0.2.0

### Breaking

- **`LiveWindowDataSource` injects the view it repaints, and `revision()` is gone.** Build it in a component field — where you were building it anyway — and it takes that view's `ChangeDetectorRef` and calls `markForCheck()` on every publication: the view is marked dirty *and* the zoneless scheduler is notified, which is the whole of what a screen used to have to arrange for itself. Built outside an injection context it now throws, which is the intended answer: a data source with no view to repaint has nobody to answer.

  Migrating: drop `source.revision()` from your templates — `[class.fresh]="source.fresh(row?.id)"` is the whole binding now — and make sure the source is built in the component that shows the list.

  Two ways of saying "something arrived" was one too many. The screens that picked the wrong one looked right in development and held stale rows in production.

---

## 0.1.1

### Features

- The data source asks for a pass only when there is something to show: not on a frame it had to reject, not when the window moves, once when its answer lands, and once more when the fresh marks come off. The tests count those calls.
- The documented screen follows its viewport through an **`effect`** rather than `ngAfterViewInit`. The query is a signal, so a viewport that appears later — a tab, a panel, anything behind an `@if` — is picked up when it appears rather than never.
- **An agent brief at the root**, [`llm-instructions.md`](./llm-instructions.md): the model, a recipe per backend and per screen, the rules that must not be broken with the failure each one prevents, a checklist, and a symptom → cause → fix table.
- The documentation carries the frameworks' own marks rather than emoji.

---

## 0.1.0

### Features

- **The wire contract, specified.** `@softwarity/livewire-protocol` carries the frame types and `SPEC.md`, which is the normative part — what TypeScript cannot say: that an unchanged window publishes nothing, that everything a row shows must be in its version, that resubscribing under an open id replaces it and restarts the sequence.
- **A NestJS server.** `@softwarity/nestjs-livewire`: `LivewireModule.forRoot({ path, authorize })`, sources found by their `@LiveTopic` decorator, and three bases to extend — `PagedSource`, `SingleWindowSource`, `WindowedSource`. One read per question, bursts coalesced, the diff computed per subscriber.
- **An Angular client.** `@softwarity/livewire`: one socket per tab, zoneless signals, `LiveWindowDataSource` for a virtually-scrolled list whose window *is* the subscription, and `<lw-live-indicator>` — which replaces the refresh button rather than joining it.
- **A Go server.** `github.com/softwarity/livewire/go`: one `http.Handler`, explicit registration, goroutines and channels where the TypeScript side has an operator chain. Tagged `go/vX.Y.Z` in the same release as the npm packages.
- **An in-memory server, and the conformance suite.** `@softwarity/livewire-mock` speaks the protocol with no socket under it — for a demo, for a screen with no backend yet, and above all as the third implementation the twelve scenarios run against. Writing them found three real defects the same evening.
- **Documentation on GitHub Pages**, with a live demo: the real client against a Livewire server running in the page, every frame shown both ways. The site compiles the library from source, so a divergence breaks its build instead of leaving a page that documents last month's behaviour.

---
