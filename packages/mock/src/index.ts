import {
  ACK_EVENT,
  COMMAND_EVENT,
  NOTIFY_EVENT,
  NOT_AUTHORISED,
  SUBSCRIBE_EVENT,
  UNSUBSCRIBE_EVENT,
  UPDATE_EVENT,
  patchOf,
  signatureOf,
  snapshotOf,
} from '@softwarity/livewire-protocol';
import type {
  AckFrame,
  CommandFrame,
  Envelope,
  JsonValue,
  LiveRow,
  LiveWindow,
  NotifyFrame,
  SubscribeFrame,
  UnsubscribeFrame,
  UpdateFrame,
} from '@softwarity/livewire-protocol';

/**
 * Something the server can be asked to do - SPEC §6.1.
 *
 * Answer what the caller should get back, or nothing. Throw to refuse: the
 * message becomes the reason, and the client gets `ok: false` rather than
 * silence.
 *
 * What the command *changed* is not returned here. It reaches the screen
 * through whatever subscription was already watching it.
 */
export type MockCommand = (payload: JsonValue | undefined) => JsonValue | void;

/**
 * One live list, in memory.
 *
 * `readQuery` is the same trust boundary as on a real server, and `windowFor`
 * answers the window for a question. Call `touched()` when whatever the source
 * reads has changed - that is what a write announces on a real one.
 *
 * `opening` is what the connection was opened with (`connect(opening)`), the
 * in-memory stand-in for the upgrade request: a source answering by who is
 * asking reads it there, never in the query the client wrote - SPEC §5.5.
 */
export interface MockSource<Q = JsonValue> {
  readQuery?(raw: JsonValue | undefined, opening: JsonValue | undefined): Q;
  windowFor(query: Q): LiveWindow;
  /**
   * How long the whole list is, apart from reading a window of it - SPEC §5.6.
   *
   * With it, a client asking `deferTotal` gets the rows at once and this when it
   * resolves; `windowFor`'s own `total` is then ignored. Answer a promise that
   * takes its time to see a screen live through the wait. Without it a deferral
   * is answered as if it had not been asked.
   */
  countFor?(query: Q): number | Promise<number>;
  /**
   * What two windows of one list share, for the total: the query without its
   * `offset` and `limit`, which is what is used when this is absent.
   */
  countKey?(query: Q): string;
}

/** One total, shared by the windows of one list. */
interface MockTotal {
  topic: string;
  value?: number;
  /** Moves on when the count under way has stopped being the answer. */
  round: number;
}

/** What a client sees: the socket's own end of the wire. */
export interface MockSocket {
  send(frame: string): void;
  close(code?: number, reason?: string): void;
  /**
   * Called once the connection is usable.
   *
   * A real socket has this, and a client relies on it: it is where every open
   * subscription is (re)sent. A mock without it looks connected and answers
   * nothing, which is the least useful failure there is.
   */
  onopen?: () => void;
  onmessage?: (frame: string) => void;
  onclose?: (code: number, reason: string) => void;
}

export interface MockServerOptions {
  /** Whether a socket may be used at all, from what it was opened with. Absent accepts every connection. */
  authorize?: (opening: JsonValue | undefined) => boolean;
  refusal?: (opening: JsonValue | undefined) => string;
  /**
   * How many subscriptions one connection may hold open - SPEC §3.4. Absent or
   * 0 sets no limit. One too many is answered by an error under its id.
   */
  maxSubscriptionsPerConnection?: number;
  /**
   * Every frame, both ways, as it goes past.
   *
   * What makes a demo teach the protocol rather than only show a list moving.
   */
  onTraffic?: (direction: 'in' | 'out', frame: Envelope<unknown>) => void;
}

/**
 * A Livewire server with no socket under it.
 *
 * The same protocol, the same diff - it imports `patchOf` and `snapshotOf` from
 * the contract package rather than reimplementing them - and the same rules
 * about sequences, silence and resubscription. What it does not have is a
 * network, a database or a clock.
 *
 * Three uses, and the third is the one that pays:
 *
 * 1. A demo that works offline, instantly, and lets a page provoke the cases a
 *    real backend will not produce on demand: a row arriving, a socket
 *    dropping, a window sliding.
 * 2. Testing a screen with no server yet.
 * 3. **Checking the specification.** It runs the same conformance scenarios as
 *    the NestJS and Go servers, so a rule that only one of the three obeys
 *    shows up as a failing test rather than as a bug six months later.
 */
export class MockServer {
  private readonly sources = new Map<string, MockSource<never>>();
  private readonly commands = new Map<string, MockCommand>();
  private readonly clients = new Set<Client>();
  private readonly totals = new Map<string, MockTotal>();

  constructor(private readonly options: MockServerOptions = {}) {}

  /** Adds a source under a topic. Registering twice replaces. */
  register<Q>(topic: string, source: MockSource<Q>): this {
    this.sources.set(topic, source as MockSource<never>);
    return this;
  }

  /**
   * Opens a connection, and answers the client's end of it.
   *
   * The returned object is what a screen talks to: `send` a frame in, receive
   * frames through `onmessage`. It is deliberately the shape of a `WebSocket`
   * so a client library can take either without knowing which.
   *
   * `opening` stands for the upgrade request: who opens the connection, as a
   * real server reads it from its headers or its URL.
   */
  connect(opening?: JsonValue): MockSocket {
    const client = new Client(this, this.options, opening);
    this.clients.add(client);
    client.onGone = () => this.clients.delete(client);
    // Opened on the next tick, as a real socket is: the caller has to be able
    // to attach its handlers before anything arrives, and a refusal frame sent
    // synchronously here would be sent to nobody.
    queueMicrotask(() => client.start());
    return client.socket;
  }

  /**
   * Says that something a source reads has changed.
   *
   * The whole feed by default, or one topic. Every open subscription on it
   * re-reads and publishes what moved - and publishes nothing at all if the
   * window came back the same, exactly as a real server does.
   */
  touched(topic?: string): void {
    this.outdate(topic);
    for (const client of this.clients) {
      client.refresh(topic);
    }
  }

  /**
   * Reads every open subscription again as if it had just been opened, or those
   * of one topic - SPEC §3.5.
   *
   * For when what a caller may see has changed, rather than the rows: the source
   * is asked `readQuery` again, and the client gets a fresh snapshot. A query it
   * now refuses closes that subscription, with an error.
   */
  renew(topic?: string): void {
    for (const client of [...this.clients]) {
      client.renew(topic);
    }
  }

  /**
   * The total of the list a deferred window belongs to: the last one known, or
   * undefined while it is first being counted - SPEC §5.6.
   */
  totalOf(topic: string, source: MockSource<never>, query: unknown): number | undefined {
    const key = countKeyOf(topic, source, query);
    const held = this.totals.get(key);
    if (held) {
      return held.value;
    }
    const total: MockTotal = { topic, round: 0 };
    this.totals.set(key, total);
    this.count(key, total, source, query);
    return total.value;
  }

  /** A change: the totals somebody watches are counted again, the others dropped. */
  private outdate(topic?: string): void {
    const watching = this.watchedTotals();
    for (const [key, total] of [...this.totals]) {
      if (topic && total.topic !== topic) {
        continue;
      }
      const source = this.sources.get(total.topic);
      const watched = watching.get(key);
      if (source && watched) {
        this.count(key, total, source, watched.query);
      } else {
        this.totals.delete(key);
      }
    }
  }

  /** A closed window may leave a count nobody waits for: its answer is dropped. */
  released(): void {
    const watched = this.watchedTotals();
    for (const [key, total] of this.totals) {
      if (total.value === undefined && !watched.has(key)) {
        this.totals.delete(key);
      }
    }
  }

  private count(key: string, total: MockTotal, source: MockSource<never>, query: unknown): void {
    const round = (total.round += 1);
    const landed = (value: number): void => {
      if (this.totals.get(key) !== total || total.round !== round) {
        return;
      }
      total.value = value;
    };
    const counted = source.countFor!(query as never);
    if (typeof counted === 'number') {
      landed(counted);
      return;
    }
    counted.then(
      (value) => {
        landed(value);
        for (const client of this.clients) {
          client.counted(key);
        }
      },
      // A count that failed says nothing: the windows keep the total they had.
      (error: unknown) => console.error(`[livewire] counting '${total.topic}' failed`, error),
    );
  }

  /** The lists whose total an open window waits for or shows. */
  private watchedTotals(): Map<string, { query: unknown }> {
    const watched = new Map<string, { query: unknown }>();
    for (const client of this.clients) {
      client.deferring(watched);
    }
    return watched;
  }

  find(topic: string): MockSource<never> | undefined {
    return this.sources.get(topic);
  }

  /** Adds something the server can be asked to do. Registering twice replaces. */
  handle(name: string, command: MockCommand): this {
    this.commands.set(name, command);
    return this;
  }

  handler(name: string): MockCommand | undefined {
    return this.commands.get(name);
  }

  /**
   * Tells every open connection that something happened - SPEC §6.2.
   *
   * An event, not a window: nothing here is applied to a list, and a client
   * that does not know the topic ignores it. Who receives one is the server's
   * business, which here means everybody.
   */
  notify(topic: string, payload?: JsonValue): void {
    for (const client of this.clients) {
      client.notify(topic, payload);
    }
  }
}

/** One connection, and the subscriptions open on it. */
class Client {
  readonly socket: MockSocket;
  onGone?: () => void;

  private readonly open = new Map<
    string,
    {
      /** As it was received, to be read again by a renewal - SPEC §3.5. */
      asked: SubscribeFrame;
      topic: string;
      query: unknown;
      /** The list whose total this window waits for, when it asked to - SPEC §5.6. */
      counting: string | null;
      sent: LiveRow[] | null;
      signature: string;
      sequence: number;
    }
  >();
  private authorised = false;

  constructor(
    private readonly server: MockServer,
    private readonly options: MockServerOptions,
    private readonly opening: JsonValue | undefined,
  ) {
    this.socket = {
      send: (frame: string) => this.onFrame(frame),
      close: () => this.close(),
    };
  }

  start(): void {
    if (this.options.authorize && !this.options.authorize(this.opening)) {
      const reason = this.options.refusal?.(this.opening) ?? 'Not authorised';
      // The frame first, then the close - SPEC §1.
      this.push({ id: 'connection', type: 'error', reason });
      this.socket.onclose?.(NOT_AUTHORISED, 'Not authorised');
      this.onGone?.();
      return;
    }
    this.authorised = true;
    this.socket.onopen?.();
  }

  private onFrame(raw: string): void {
    let envelope: Envelope<unknown>;
    try {
      envelope = JSON.parse(raw) as Envelope<unknown>;
    } catch {
      // Unreadable: ignored, and the connection stays up - SPEC §2.
      return;
    }
    if (typeof envelope !== 'object' || envelope === null || typeof envelope.data !== 'object' || envelope.data === null) {
      return;
    }
    this.options.onTraffic?.('in', envelope);

    if (!this.authorised) {
      return;
    }
    if (envelope.event === SUBSCRIBE_EVENT) {
      this.subscribe(envelope.data as SubscribeFrame);
    } else if (envelope.event === UNSUBSCRIBE_EVENT) {
      this.open.delete((envelope.data as UnsubscribeFrame).id);
      this.server.released();
    } else if (envelope.event === COMMAND_EVENT) {
      this.command(envelope.data as CommandFrame);
    }
  }

  private subscribe(frame: SubscribeFrame): void {
    if (typeof frame.id !== 'string' || frame.id === '') {
      // No id, nothing to answer under.
      return;
    }
    // One more, not one that moves: an open id keeps its place - SPEC §3.4.
    const cap = this.options.maxSubscriptionsPerConnection ?? 0;
    if (cap > 0 && this.open.size >= cap && !this.open.has(frame.id)) {
      const reason = `Too many subscriptions on this connection: ${cap} at most`;
      this.push({ id: frame.id, type: 'error', reason });
      return;
    }
    const refused = this.openFor(frame);
    if (refused !== null) {
      this.push({ id: frame.id, type: 'error', reason: refused });
    }
  }

  /** Opens what a frame asks for, or answers why not and opens nothing. */
  private openFor(frame: SubscribeFrame): string | null {
    const source = this.server.find(frame.topic);
    if (!source) {
      return `No topic '${frame.topic}'`;
    }

    // Subscribing under an open id replaces it, and the sequence restarts.
    // Nothing is shared between subscriptions here, so what the source takes
    // from the opening cannot reach another caller's window - SPEC §5.5.
    let query: unknown;
    try {
      query = source.readQuery ? source.readQuery(copyOf(frame.query), this.opening) : frame.query;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const counting = frame.deferTotal === true && source.countFor ? countKeyOf(frame.topic, source, query) : null;
    const { id, topic } = frame;
    this.open.set(id, { asked: frame, topic, query, counting, sent: null, signature: '', sequence: 0 });
    this.server.released();
    this.publish(id);
    return null;
  }

  /** Every open subscription, or those of a topic, as if just opened - SPEC §3.5. */
  renew(topic?: string): void {
    for (const [id, subscription] of [...this.open]) {
      // Still the one that was open: a frame just sent may have had the client
      // close or move another.
      if ((topic && subscription.topic !== topic) || this.open.get(id) !== subscription) {
        continue;
      }
      const refused = this.openFor(subscription.asked);
      if (refused !== null) {
        this.open.delete(id);
        this.server.released();
        this.push({ id, type: 'error', reason: refused });
      }
    }
  }

  /** The lists whose total this connection's windows want, by key. */
  deferring(into: Map<string, { query: unknown }>): void {
    for (const { counting, query } of this.open.values()) {
      if (counting !== null) {
        into.set(counting, { query });
      }
    }
  }

  /** A total was counted: the windows of that list have it to send. */
  counted(key: string): void {
    for (const [id, subscription] of this.open) {
      if (subscription.counting === key) {
        this.publish(id);
      }
    }
  }

  /** Re-reads every subscription on a topic, and publishes what moved. */
  refresh(topic?: string): void {
    for (const [id, subscription] of this.open) {
      if (!topic || subscription.topic === topic) {
        this.publish(id);
      }
    }
  }

  private publish(id: string): void {
    const subscription = this.open.get(id);
    const source = subscription && this.server.find(subscription.topic);
    if (!subscription || !source) {
      return;
    }
    const read = source.windowFor(subscription.query as never);
    const window =
      subscription.counting === null
        ? read
        : { ...read, total: this.server.totalOf(subscription.topic, source, subscription.query) };

    // An unchanged window publishes nothing - SPEC §5.3. Compared with the
    // contract's own signature rather than by hand: `total` and `pivot` are
    // part of "unchanged", and a value read from the clock moves the pivot
    // without a single row being written.
    const signature = signatureOf(window);
    if (subscription.sent !== null && signature === subscription.signature) {
      return;
    }
    subscription.signature = signature;

    subscription.sequence += 1;
    const frame =
      subscription.sent === null
        ? snapshotOf(id, window, subscription.sequence)
        : patchOf(id, subscription.sent, window, subscription.sequence);
    subscription.sent = window.rows;
    this.push(frame);
  }

  /**
   * Does what a command asks, and answers exactly one ack - SPEC §6.1.
   *
   * Whatever happens: done, refused, or a name nobody handles. A client that
   * hears nothing back cannot tell a slow write from a lost frame.
   */
  private command(frame: CommandFrame): void {
    if (typeof frame.id !== 'string' || frame.id === '') {
      // No id, nothing to answer under.
      return;
    }
    const handler = this.server.handler(frame.name);
    if (!handler) {
      this.answer({ id: frame.id, ok: false, reason: `No command '${frame.name}'` });
      return;
    }
    try {
      const result = handler(frame.payload);
      this.answer(result === undefined ? { id: frame.id, ok: true } : { id: frame.id, ok: true, result });
    } catch (error) {
      this.answer({ id: frame.id, ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  notify(topic: string, payload?: JsonValue): void {
    if (!this.authorised) {
      return;
    }
    this.send<NotifyFrame>(NOTIFY_EVENT, payload === undefined ? { topic } : { topic, payload });
  }

  private answer(frame: AckFrame): void {
    this.send<AckFrame>(ACK_EVENT, frame);
  }

  private send<Frame>(event: string, frame: Frame): void {
    const envelope: Envelope<Frame> = { event, data: frame };
    this.options.onTraffic?.('out', envelope as Envelope<unknown>);
    this.socket.onmessage?.(JSON.stringify(envelope));
  }

  private push(frame: UpdateFrame): void {
    this.send<UpdateFrame>(UPDATE_EVENT, frame);
  }

  private close(): void {
    this.open.clear();
    this.onGone?.();
    this.server.released();
    this.socket.onclose?.(1000, '');
  }
}

/**
 * What a source is given of a query, so that what it does to it is not what a
 * renewal reads again. Not `structuredClone`, which a jsdom test may lack.
 */
function copyOf(query: JsonValue | undefined): JsonValue | undefined {
  return query === undefined ? undefined : (JSON.parse(JSON.stringify(query)) as JsonValue);
}

/** Under which total a window's list is counted - see `MockSource.countKey`. */
function countKeyOf(topic: string, source: MockSource<never>, query: unknown): string {
  if (source.countKey) {
    return `${topic}\0${source.countKey(query as never)}`;
  }
  const { offset: _offset, limit: _limit, ...list } = Object(query) as Record<string, unknown>;
  return `${topic}\0${typeof query === 'object' ? JSON.stringify(list) : String(query)}`;
}

export { Conversation, SCENARIOS, scenariosFor } from './conformance.js';
export type { Scenario, Wire } from './conformance.js';

// The other direction: what a *client* must do with what it is sent.
export { CLIENT_SCENARIOS, clientScenariosFor } from './client-conformance.js';
export type { ClientScenario, Consumer } from './client-conformance.js';
