# @softwarity/nestjs-livewire

Live query synchronisation for NestJS. A screen subscribes to a query over one
WebSocket; it gets the answer, then every answer after it.

```ts
// app.module.ts
LivewireModule.forRoot({
  path: '/my-service/ws',
  authorize: (request) => rolesOf(request).some((role) => KNOWN.includes(role)),
});
```

```ts
@Injectable()
@LiveTopic('messages')
export class MessagesSource extends PagedSource<MessageFilters> {
  constructor(private readonly messages: MessageService, private readonly events: EventsService) {
    super();
  }

  protected readFilters(raw: JsonObject): MessageFilters {
    return { search: text(raw['search']) };
  }

  protected keyOfFilters(filters: MessageFilters): string {
    return filters.search ?? '';
  }

  protected readPage(filters: MessageFilters, offset: number, limit: number) {
    return this.messages.window(filters, offset, limit);
  }

  protected wake() {
    return onChanges(this.events.changes);
  }
}
```

Register it as a provider in its own module. There is nothing central to edit -
the registry finds it by its decorator.

## What the base class does for you

- **One read per question.** Ten screens asking the same thing share one query.
- **Silence on an unchanged read.** A busy feed does not repaint a screen it did
  not move.
- **Bursts gathered.** A salvo of writes becomes one read.
- **The diff, per client.** A screen that joins mid-stream gets a snapshot, and
  its patches are computed against the rows it actually holds.
- **Cleanup.** The last watcher leaves, the read stops.

## Which base to extend

| | |
|---|---|
| `PagedSource<Filters>` | a long list: `offset`/`limit` are read, keyed and passed for you |
| `SingleWindowSource` | one window, no query: a filter list, a setting |
| `WindowedSource<Q>` | anything else - you write `readQuery` and `keyOf` too |

## A source that depends on who is asking

A tenant's own rows, a user's own tasks: `readQuery` is also given the request
that opened the socket, the same for every subscription of that socket (SPEC
§5.5). A source that is the same for everybody leaves it out of its signature.

```ts
readQuery(raw: JsonValue | undefined, opening: IncomingMessage): TaskQuery {
  const owner = ownerOf(opening);          // who opened the socket, never from raw
  return { owner, search: searchOf(raw) };
}

// Who is asking is part of the key: two callers never share a window.
protected keyOf(query: TaskQuery): string {
  return `${query.owner}|${query.search}`;
}
```

Who is asking comes from the opening request, never from the query: the client
writes the query, and could put someone else there.

## A total that comes later

When `count(*)` takes longer than reading a page, count apart:

```ts
// In a PagedSource. In a WindowedSource: rowsOf, countOf and countKeyOf.
protected rowsOfPage(filters: MessageFilters, offset: number, limit: number) {
  return this.messages.page(filters, offset, limit);   // readPage, without counting
}

protected countOfFilters(filters: MessageFilters): Observable<number> {
  return this.messages.count(filters);                 // unsubscribed when nobody waits any more
}
```

A client that asks `deferTotal` then gets the rows at once and the total when it is
counted (SPEC §5.6). One that does not ask is answered by `readPage`, as before.

- One count per list: every window of it shares the total, whatever its offset.
- Scrolling does not count again. The total is kept 30 seconds after its last
  watcher left, and dropped if anything changes meanwhile.
- A change sends the rows with the total as it was, then the new total.
- The last watcher leaves: a pending count is unsubscribed from.

## Too many subscriptions on one connection

```ts
LivewireModule.forRoot({ path: '/my-service/ws', maxSubscriptionsPerConnection: 20 })
```

One more is answered by an error under its id and opens nothing; the connection
and its other subscriptions go on (SPEC §3.4). Moving an open one is not one
more, and an unsubscribe frees a place. No limit unless you set one. It is per
connection, and a user has one per tab: count what one tab opens.

## When what a caller may see has changed

```ts
constructor(private readonly livewire: LivewireNotifier) {}

this.livewire.renew();           // every topic
this.livewire.renew('messages'); // that one alone
```

Every open subscription, on every connection, is read again as if it had just
been opened: `readQuery` is called again with the query the client sent
and the request that opened the socket, and the client gets a fresh snapshot
(SPEC §3.5). Call it once the new rights can be read.

- **Look the rights up where the query is read, and put them in the query and its
  key.** A source that only looks them up while reading rows may be answered by a
  read already shared.
- A query refused at a renewal closes that subscription, with an error. To empty a
  list rather than close it, answer an empty window.
- Rights carried by the token are as old as the connection: only a reconnection
  brings new ones.

## Commands and notifications

Level 2, and optional: a screen that only reads lists needs neither.

```ts
@Injectable()
export class FlightCommands {
  constructor(private readonly flights: FlightService, private readonly livewire: LivewireNotifier) {}

  // Something to do, answered by exactly one ack - whatever happens.
  @LiveCommand('flight.acknowledge')
  acknowledge(payload: JsonObject): Observable<void> {
    return this.flights.acknowledge(text(payload['id']));
  }

  // Something that happened, told once, outside any window.
  finished(count: number): void {
    this.livewire.notify('import.finished', { count });
  }
}
```

Commands are marked on **methods**, unlike `@LiveTopic`: a topic is a list and
there is one per class, while commands come in families sharing dependencies.
Throwing - or an observable that errors - refuses the command, and the message
becomes the reason the client is given.

**What a command changed does not go in its answer.** A list it touched is
republished by its own subscription, on that source's schedule. Putting the new
rows in `result` would be a second version of them, free to disagree with the
one on screen - the mistake this whole library exists to avoid.

`LivewireNotifier` is injectable anywhere: `LivewireModule` is global, because
`forRoot` is called once and a feature module has no second chance to import it.

## The one rule to remember

`updatedAt` is the version of a row, and **everything the row shows has to be in
it** - not only what a write touched. A value read from the clock changes with no
write behind it, and a version that ignores it makes the server believe the row
unchanged: nothing is published and the client keeps a value that stopped being
true.

See [SPEC.md](../protocol/SPEC.md) for the contract in full.
