import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import { Observable, Subject, of, timer } from 'rxjs';
import { map } from 'rxjs/operators';
import { WebSocket } from 'ws';
import { Conversation, scenariosFor } from '@softwarity/livewire-mock';
import type { Wire } from '@softwarity/livewire-mock';
import type { INestApplication } from '@nestjs/common';
import type { LiveWindow } from '@softwarity/livewire-protocol';
import { LiveTopic } from '../src/live-source';
import { LivewireModule } from '../src/livewire.module';
import { LiveCommand } from '../src/live-command';
import { LivewireNotifier } from '../src/livewire.notifier';
import { PagedSource, SingleWindowSource, WindowedSource, onChanges } from '../src/windowed-source';
import type { IncomingMessage } from 'http';
import type { JsonObject, JsonValue } from '@softwarity/livewire-protocol';

/**
 * The NestJS server, put through the scenarios every implementation must pass -
 * the same list the in-memory server runs, and the one a Go server will.
 *
 * This is what makes "we also have another implementation" true rather than
 * hopeful: a rule only two of the three obey fails here, today, instead of
 * surfacing on somebody's screen in six months.
 */

/** The feed both sources follow, so a test can make the data change. */
@Injectable()
class Feed {
  readonly changes = new Subject<void>();
  arrivals = 0;

  touch(): void {
    this.arrivals += 1;
    this.changes.next();
  }
}

@Injectable()
@LiveTopic('rows')
class RowsSource extends SingleWindowSource {
  constructor(private readonly feed: Feed) {
    super();
  }

  protected wake(): Observable<unknown> {
    // No coalescing here: these scenarios are about the protocol, not about how
    // long a burst gathers.
    return onChanges(this.feed.changes, 0, 0);
  }

  protected read(): Observable<LiveWindow> {
    // Newest first, so an arrival pushes the others down without changing
    // them - which is what checks that a row that only moved is not re-sent.
    return of({
      rows: [
        ...Array.from({ length: this.feed.arrivals }, (_, index) => ({
          id: `new-${this.feed.arrivals - index}`,
          updatedAt: 'v1',
        })),
        { id: 'r1', updatedAt: 'v1' },
        { id: 'r2', updatedAt: 'v1' },
      ],
      total: 2 + this.feed.arrivals,
    });
  }
}

@Injectable()
@LiveTopic('still')
class StillSource extends SingleWindowSource {
  constructor(private readonly feed: Feed) {
    super();
  }

  protected wake(): Observable<unknown> {
    return onChanges(this.feed.changes, 0, 0);
  }

  protected read(): Observable<LiveWindow> {
    return of({ rows: [{ id: 'always', updatedAt: 'v1' }], total: 1 });
  }
}

/** A longer list, paged, counted apart from reading it, and slower - SPEC §5.6. */
@Injectable()
@LiveTopic('counted')
class CountedSource extends PagedSource<{ list: string }> {
  constructor(private readonly feed: Feed) {
    super();
  }

  protected readFilters(raw: JsonObject): { list: string } {
    return { list: String(raw['list'] ?? '') };
  }

  protected keyOfFilters(filters: { list: string }): string {
    return filters.list;
  }

  protected wake(): Observable<unknown> {
    return onChanges(this.feed.changes, 0, 0);
  }

  protected readPage(filters: { list: string }, offset: number, limit: number): Observable<LiveWindow> {
    return this.rowsOfPage(filters, offset, limit).pipe(map((window) => ({ ...window, total: 5 + this.feed.arrivals })));
  }

  protected override rowsOfPage(_filters: { list: string }, offset: number, limit: number): Observable<LiveWindow> {
    const ids = [
      ...Array.from({ length: this.feed.arrivals }, (_, index) => `new-${this.feed.arrivals - index}`),
      ...['r1', 'r2', 'r3', 'r4', 'r5'],
    ];
    return of({ rows: ids.slice(offset, offset + limit).map((id) => ({ id, updatedAt: 'v1' })) });
  }

  protected override countOfFilters(): Observable<number> {
    return timer(100).pipe(map(() => 5 + this.feed.arrivals));
  }
}

/** Who opened the socket (`?caller=` of its URL), whatever the query claims - SPEC §5.5. */
@Injectable()
@LiveTopic('mine')
class MineSource extends WindowedSource<string> {
  constructor(private readonly feed: Feed) {
    super();
  }

  readQuery(_raw: JsonValue | undefined, opening: IncomingMessage): string {
    return new URL(opening.url ?? '/', 'http://localhost').searchParams.get('caller') || 'anonymous';
  }

  protected keyOf(caller: string): string {
    return caller;
  }

  protected wake(): Observable<unknown> {
    return onChanges(this.feed.changes, 0, 0);
  }

  protected read(caller: string): Observable<LiveWindow> {
    return of({ rows: [{ id: caller, updatedAt: 'v1' }], total: 1 });
  }
}

/** What each caller was granted: what `granted` answers by. */
@Injectable()
class Rights extends Map<string, string> {}

/** What the caller may see, looked up when the query is read - SPEC §3.5. */
@Injectable()
@LiveTopic('granted')
class GrantedSource extends WindowedSource<string> {
  constructor(
    private readonly feed: Feed,
    private readonly rights: Rights,
  ) {
    super();
  }

  readQuery(_raw: JsonValue | undefined, opening: IncomingMessage): string {
    const caller = new URL(opening.url ?? '/', 'http://localhost').searchParams.get('caller') || 'anonymous';
    const right = this.rights.get(caller) ?? 'nothing';
    if (right === '') {
      throw new Error('nothing is granted to you any more');
    }
    return right;
  }

  protected keyOf(right: string): string {
    return right;
  }

  protected wake(): Observable<unknown> {
    return onChanges(this.feed.changes, 0, 0);
  }

  protected read(right: string): Observable<LiveWindow> {
    return of({ rows: [{ id: right, updatedAt: 'v1' }], total: 1 });
  }
}

/**
 * What a level 2 server must expose for the suite - SPEC §6.
 *
 * Commands sit on methods, in a family, the way an application writes them:
 * several verbs about the same thing, sharing the same dependencies.
 */
@Injectable()
class FixtureCommands {
  constructor(
    private readonly feed: Feed,
    private readonly notifier: LivewireNotifier,
    private readonly rights: Rights,
  ) {}

  @LiveCommand('touch')
  touch(): void {
    this.feed.touch();
  }

  @LiveCommand('announce')
  announce(): void {
    this.notifier.notify('announcements', { said: 'something happened' });
  }

  @LiveCommand('grant')
  grant(payload?: JsonValue): void {
    const { caller, right } = payload as { caller: string; right: string };
    this.rights.set(caller, right);
  }

  @LiveCommand('renew')
  renew(payload?: JsonValue): void {
    this.notifier.renew((payload as { topic?: string } | undefined)?.topic);
  }
}

@Module({
  providers: [Feed, Rights, RowsSource, StillSource, MineSource, CountedSource, GrantedSource, FixtureCommands],
  exports: [Feed],
})
class FixtureModule {}

describe('conformance: the NestJS server', () => {
  let app: INestApplication;
  let feed: Feed;
  let address: string;

  beforeAll(async () => {
    app = (
      await Test.createTestingModule({
        imports: [LivewireModule.forRoot({ path: '/ws', maxSubscriptionsPerConnection: 4 }), FixtureModule],
      }).compile()
    ).createNestApplication();
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.listen(0);
    feed = app.get(Feed);
    const port = (app.getHttpServer().address() as { port: number }).port;
    address = `ws://127.0.0.1:${port}/ws`;
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A connection opened by that caller (SPEC §5.5: `?caller=` of the upgrade request). */
  function wireOf(caller = 'alice'): Wire {
    const socket = new WebSocket(`${address}?caller=${encodeURIComponent(caller)}`);
    return {
      ready: new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', reject);
      }),
      send: (frame) => socket.send(frame),
      onFrame: (listener) => socket.on('message', (data: Buffer) => listener(data.toString())),
      touch: async () => {
        // In this process, where the other servers are touched over HTTP: a
        // frame just sent is still on its way, and this would overtake it.
        await new Promise((resolve) => setTimeout(resolve, 20));
        feed.touch();
        // Long enough for a frame to make it back over a loopback socket.
        await new Promise((resolve) => setTimeout(resolve, 60));
      },
      quiet: 250,
      close: () => socket.close(),
      as: (other) => wireOf(other),
    };
  }

  for (const scenario of scenariosFor(2)) {
    it(`${scenario.spec} ${scenario.name}`, async () => {
      const wire = wireOf();
      const conversation = new Conversation(wire);
      await wire.ready;
      try {
        await scenario.run(conversation);
      } finally {
        wire.close?.();
      }
    });
  }
});
