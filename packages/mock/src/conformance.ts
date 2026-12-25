import {
  ACK_EVENT,
  COMMAND_EVENT,
  NOTIFY_EVENT,
  SUBSCRIBE_EVENT,
  UNSUBSCRIBE_EVENT,
  UPDATE_EVENT,
} from '@softwarity/livewire-protocol';
import type { AckFrame, Envelope, NotifyFrame, UpdateFrame } from '@softwarity/livewire-protocol';

/**
 * What a server has to look like to be checked: a way to send a frame, a way to
 * receive one, and a way to make its data change.
 *
 * Deliberately not a WebSocket. The in-memory server has no socket, the NestJS
 * one is driven through `ws`, and a Go one through whatever Go uses - the
 * scenarios below know none of that.
 */
export interface Wire {
  /**
   * Resolves once the connection is usable.
   *
   * A real socket is not open the instant it is asked for, and a scenario that
   * sends before it is open sends into nothing. The in-memory server opens on
   * the next tick for exactly this reason - so that the same scenarios exercise
   * the same race.
   */
  ready?: Promise<void>;
  send(frame: string): void;
  /** Frames as they arrive. Called for each. */
  onFrame(listener: (frame: string) => void): void;
  /** Makes whatever the sources read change, then settles. */
  touch(): Promise<void>;
  /** How long to wait before deciding that no frame is coming. */
  quiet?: number;
  close?(): void;
  /**
   * Another connection to the same server, opened by that caller - SPEC §5.5.
   *
   * The first wire of a scenario is opened by `alice`. How a caller is named
   * on the upgrade request is the harness's business: over a real socket, the
   * `caller` parameter of its URL.
   */
  as?(caller: string): Wire;
}

export interface Scenario {
  name: string;
  /**
   * Which level of the specification this belongs to.
   *
   * Absent or 1: every server must pass it. 2: commands, notifications, the
   * deferral of a total, the cap on subscriptions and their renewal, which a
   * server may not implement at all - a harness skips them unless the server
   * says it has them.
   */
  level?: 1 | 2;
  /** The rule of SPEC.md this checks, for a failure that says what broke. */
  spec: string;
  run(wire: Conversation): Promise<void>;
}

/** A wire, plus what a scenario needs to say about it. */
/**
 * The scenarios a server claiming that level of the specification must pass.
 *
 * Level 2 - commands, notifications, a deferred total, a cap, a renewal - is
 * optional, so a server that does not have it is not failing anything. Saying
 * which level a fixture claims is how that stays honest: a suite that quietly skipped them would look the same as
 * one that passed.
 */
export function scenariosFor(level: 1 | 2): Scenario[] {
  return SCENARIOS.filter((scenario) => (scenario.level ?? 1) <= level);
}

/**
 * How long to wait for a frame that must come.
 *
 * Not `quiet`, which is paid in full by every scenario checking a silence and is
 * kept short: this one only costs a failing scenario, and a loaded machine is
 * slow without being wrong.
 */
const PATIENCE_MS = 3000;

export class Conversation {
  private readonly received: UpdateFrame[] = [];
  private waiting: ((frame: UpdateFrame) => void) | null = null;

  /** Acknowledgements and notifications, kept apart from the windows. */
  private readonly acks: AckFrame[] = [];
  private readonly notices: NotifyFrame[] = [];

  /** The connections opened by `as`, closed with this one. */
  private readonly others: Wire[] = [];

  constructor(private readonly wire: Wire) {
    wire.onFrame((raw) => {
      const envelope = JSON.parse(raw) as Envelope<UpdateFrame>;
      if (envelope.event === ACK_EVENT) {
        this.acks.push(envelope.data as unknown as AckFrame);
        return;
      }
      if (envelope.event === NOTIFY_EVENT) {
        this.notices.push(envelope.data as unknown as NotifyFrame);
        return;
      }
      if (envelope.event !== UPDATE_EVENT) {
        return;
      }
      if (this.waiting) {
        const resolve = this.waiting;
        this.waiting = null;
        resolve(envelope.data);
        return;
      }
      this.received.push(envelope.data);
    });
  }

  subscribe(id: string, topic: string, query?: unknown): void {
    this.wire.send(JSON.stringify({ event: SUBSCRIBE_EVENT, data: { id, topic, query } }));
  }

  /** The same, asking for the rows without waiting for the total - SPEC §5.6. */
  subscribeDeferring(id: string, topic: string, query?: unknown): void {
    this.wire.send(JSON.stringify({ event: SUBSCRIBE_EVENT, data: { id, topic, query, deferTotal: true } }));
  }

  unsubscribe(id: string): void {
    this.wire.send(JSON.stringify({ event: UNSUBSCRIBE_EVENT, data: { id } }));
  }

  /** Asks for something to be done - SPEC §6.1. Answered by exactly one ack. */
  command(id: string, name: string, payload?: unknown): void {
    this.wire.send(JSON.stringify({ event: COMMAND_EVENT, data: { id, name, payload } }));
  }

  /** The acknowledgement carrying that id, or a failure saying none came. */
  async ack(id: string): Promise<AckFrame> {
    const deadline = Date.now() + PATIENCE_MS;
    for (;;) {
      const found = this.acks.find((frame) => frame.id === id);
      if (found) {
        return found;
      }
      if (Date.now() >= deadline) {
        throw new Error(`expected an ack for '${id}', nothing arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** How many acknowledgements have arrived under that id. */
  acksFor(id: string): number {
    return this.acks.filter((frame) => frame.id === id).length;
  }

  /** The notifications seen so far, oldest first - SPEC §6.2. */
  notified(): NotifyFrame[] {
    return [...this.notices];
  }

  /** A frame exactly as written - for the cases a helper would smooth over. */
  send(raw: string): void {
    this.wire.send(raw);
  }

  touch(): Promise<void> {
    return this.wire.touch();
  }

  /** A conversation on another connection to the same server, opened by that caller. */
  async as(caller: string): Promise<Conversation> {
    if (!this.wire.as) {
      throw new Error('this wire cannot open a connection as another caller (Wire.as), which SPEC §5.5 needs');
    }
    const other = this.wire.as(caller);
    const conversation = new Conversation(other);
    await other.ready;
    this.others.push(other);
    return conversation;
  }

  /** Closes the connections opened by `as`. */
  closeOthers(): void {
    for (const other of this.others.splice(0)) {
      other.close?.();
    }
  }

  /** The next frame, or a failure saying what was expected. */
  next(what: string): Promise<UpdateFrame> {
    const held = this.received.shift();
    if (held) {
      return Promise.resolve(held);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error(`expected ${what}, nothing arrived`));
      }, PATIENCE_MS);
      this.waiting = (frame) => {
        clearTimeout(timer);
        resolve(frame);
      };
    });
  }

  /** Asserts that nothing more arrives. */
  async silence(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.wire.quiet ?? 500));
    if (this.received.length > 0) {
      throw new Error(`expected silence, got ${JSON.stringify(this.received[0])}`);
    }
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

/** Two rows of `counted`, from that offset, in a list no other scenario names. */
function page(list: string, offset: number): { list: string; offset: number; limit: number } {
  return { list, offset, limit: 2 };
}

/** How many subscriptions a conforming fixture allows on one connection. */
const CAP = 4;

/** Opens as many subscriptions as the connection may hold: `s-1` to `s-4`. */
async function fill(wire: Conversation): Promise<void> {
  for (let index = 1; index <= CAP; index++) {
    wire.subscribe(`s-${index}`, 'rows');
    const frame = await wire.next(`the snapshot of s-${index}`);
    expect(frame.type === 'snapshot', `subscription ${index} of ${CAP} was answered ${JSON.stringify(frame)}`);
  }
}

/** Has the fixture do something, and fails if it would not. */
async function done(wire: Conversation, id: string, name: string, payload?: unknown): Promise<void> {
  wire.command(id, name, payload);
  const ack = await wire.ack(id);
  expect(ack.ok, `the fixture refused '${name}': ${JSON.stringify(ack)}`);
}

function idsOf(frame: UpdateFrame): string {
  return frame.type === 'snapshot' ? frame.rows.map((row) => row.id).join() : `a frame ${frame.type}`;
}

/** That this is the first frame of a subscription, for that id. */
function expectSnapshot(frame: UpdateFrame, id: string): void {
  expect(frame.type === 'snapshot' && frame.id === id, `expected a snapshot for '${id}', got ${JSON.stringify(frame)}`);
  expect('sequence' in frame && frame.sequence === 1, `the sequence did not restart at 1: ${JSON.stringify(frame)}`);
}

function totalOf(frame: UpdateFrame): number | undefined {
  return frame.type === 'error' ? undefined : frame.total;
}

/**
 * The scenarios every server implementation must pass.
 *
 * Two implementations of one protocol diverge within months - not through
 * carelessness, but through the cases nobody wrote down. This is that list,
 * driven over whatever wire the implementation offers.
 *
 * The sources a conforming server must expose to run them:
 *
 * - `rows` — a paged list. `touch()` adds one row at the top.
 * - `still` — a window that never changes, whatever happens.
 * - `mine` — one row whose id is who opened the socket: the `caller` the
 *   upgrade request names, `anonymous` when it names none. Whatever the
 *   subscription's query says.
 * - `counted` — `r1` to `r5` under the rows `touch()` adds at the top, paged by
 *   the query's `offset` and `limit`. The query's `list` is part of what makes
 *   two questions the same, for the rows and for the total, and filters nothing:
 *   a scenario names one of its own, so no total is left from another.
 *
 * And, for the level 2 scenarios only:
 *
 * - `counted` counts apart from reading its rows, and takes longer to than
 *   reading them, though less than the wire's `quiet`: 100 ms over a socket.
 * - a command `touch`, which does what `touch()` does and succeeds.
 * - a command `announce`, which succeeds and sends one notification on the
 *   topic `announcements`.
 * - at most four subscriptions on one connection.
 * - `granted` — one row whose id is what the caller who opened the socket was
 *   last granted, `nothing` until then. It is looked up when the query is read,
 *   and is part of the key; `''` makes the source refuse the query.
 * - a command `grant`, `{ caller, right }`, which changes that and nothing else:
 *   no source is woken, nothing is renewed.
 * - a command `renew`, `{ topic? }`, which renews every open subscription of
 *   every connection, or those of that topic.
 */
export const SCENARIOS: Scenario[] = [
  {
    name: 'answers a snapshot first, numbered one',
    spec: '§3.1',
    async run(wire) {
      wire.subscribe('a', 'rows');
      const frame = await wire.next('a snapshot');
      expect(frame.type === 'snapshot', `first frame was ${frame.type}`);
      expect('sequence' in frame && frame.sequence === 1, 'first sequence was not 1');
    },
  },
  {
    name: 'answers patches after it, numbering up',
    spec: '§4',
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot');
      await wire.touch();
      const frame = await wire.next('a patch');
      expect(frame.type === 'patch', `second frame was ${frame.type}`);
      expect('sequence' in frame && frame.sequence === 2, 'second sequence was not 2');
    },
  },
  {
    name: 'a row that only moved is not upserted',
    spec: '§5.2',
    async run(wire) {
      wire.subscribe('a', 'rows');
      const snapshot = await wire.next('a snapshot');
      expect(snapshot.type === 'snapshot', 'no snapshot');
      const before = snapshot.type === 'snapshot' ? snapshot.rows.map((row) => row.id) : [];

      await wire.touch();
      const patch = await wire.next('a patch');
      expect(patch.type === 'patch', 'no patch');
      if (patch.type !== 'patch') {
        return;
      }
      const stillThere = patch.order.filter((id) => before.includes(id));
      const upserted = patch.upserted.map((row) => row.id);
      for (const id of stillThere) {
        expect(!upserted.includes(id), `row '${id}' was re-sent though only its position changed`);
      }
    },
  },
  {
    name: 'a window that did not change publishes nothing',
    spec: '§5.3',
    async run(wire) {
      wire.subscribe('a', 'still');
      await wire.next('a snapshot');
      await wire.touch();
      await wire.silence();
    },
  },
  {
    name: 'an unknown topic answers an error and opens nothing',
    spec: '§3.1',
    async run(wire) {
      wire.subscribe('a', 'nothing-answers-this');
      const frame = await wire.next('an error');
      expect(frame.type === 'error', `frame was ${frame.type}`);
      await wire.touch();
      await wire.silence();
    },
  },
  {
    name: 'a subscribe with no id is ignored',
    spec: '§2.1',
    async run(wire) {
      wire.send(JSON.stringify({ event: SUBSCRIBE_EVENT, data: { topic: 'rows' } }));
      wire.send(JSON.stringify({ event: SUBSCRIBE_EVENT, data: { id: '', topic: 'rows' } }));
      await wire.silence();
    },
  },
  {
    name: 'an unreadable frame is ignored, and the connection stays up',
    spec: '§2',
    async run(wire) {
      wire.send('{not json at all');
      wire.send('"a string, not an envelope"');
      wire.subscribe('a', 'rows');
      const frame = await wire.next('a snapshot');
      expect(frame.type === 'snapshot', 'the connection did not survive');
    },
  },
  {
    name: 'resubscribing under an open id replaces it and restarts the sequence',
    spec: '§3.2',
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot');
      await wire.touch();
      await wire.next('a patch');

      wire.subscribe('a', 'rows', { moved: true });
      const frame = await wire.next('a second snapshot');
      expect(frame.type === 'snapshot', `frame was ${frame.type}`);
      expect('sequence' in frame && frame.sequence === 1, 'the sequence did not restart at 1');
    },
  },
  {
    name: 'a subscription replaced or closed while its frames go out leaves the connection up',
    spec: '§3.2, §3.3',
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot');

      // The window moves while it is replaced and closed, over and over: a frame
      // of the subscription being ended is on its way when it ends. Ending it
      // must end that subscription alone, never the connection.
      const touches: Promise<void>[] = [];
      for (let i = 0; i < 60; i++) {
        touches.push(wire.touch());
        wire.subscribe('a', 'rows', { round: i });
        if (i % 3 === 0) {
          wire.unsubscribe('a');
        }
      }
      await Promise.all(touches);

      wire.subscribe('z', 'rows');
      for (;;) {
        const frame = await wire.next("a snapshot for 'z', the connection still up");
        if (frame.id === 'z') {
          expect(frame.type === 'snapshot', `frame was ${frame.type}`);
          return;
        }
      }
    },
  },
  {
    name: 'unsubscribing stops the frames',
    spec: '§3.3',
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot');
      wire.unsubscribe('a');
      await wire.touch();
      await wire.silence();
    },
  },
  {
    name: 'unsubscribing an unknown id is ignored',
    spec: '§3.3',
    async run(wire) {
      wire.unsubscribe('never-opened');
      wire.subscribe('a', 'rows');
      const frame = await wire.next('a snapshot');
      expect(frame.type === 'snapshot', 'the connection did not survive');
    },
  },
  {
    name: 'unsubscribing one subscription leaves the others alone',
    spec: '§3.3',
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot for a');
      wire.subscribe('b', 'rows');
      await wire.next('a snapshot for b');

      wire.unsubscribe('a');
      await wire.touch();
      const frame = await wire.next('a patch for b');
      expect(frame.id === 'b', `frame was for '${frame.id}'`);
    },
  },
  {
    name: 'a late subscription gets a snapshot of where things are',
    spec: '§5',
    async run(wire) {
      wire.subscribe('early', 'rows');
      await wire.next('a snapshot for early');
      await wire.touch();
      await wire.next('a patch for early');

      wire.subscribe('late', 'rows');
      const frame = await wire.next('a snapshot for late');
      expect(frame.type === 'snapshot', `frame was ${frame.type}`);
      expect(frame.id === 'late', `frame was for '${frame.id}'`);
    },
  },

  {
    name: 'a source answers by who opened the socket, not by what the query claims',
    spec: '§5.5',
    async run(wire) {
      wire.subscribe('m', 'mine', { caller: 'mallory' });
      const frame = await wire.next('a snapshot');
      expect(frame.type === 'snapshot', `first frame was ${frame.type}`);
      const ids = frame.type === 'snapshot' ? frame.rows.map((row) => row.id) : [];
      expect(ids.length === 1 && ids[0] === 'alice', `expected the row 'alice', got ${JSON.stringify(ids)}`);
    },
  },
  {
    name: 'two callers asking the same query do not share a window',
    spec: '§5.5',
    async run(wire) {
      try {
        const bob = await wire.as('bob');
        wire.subscribe('m', 'mine');
        const mine = await wire.next("alice's snapshot");
        bob.subscribe('m', 'mine');
        const his = await bob.next("bob's snapshot");
        const ids = (frame: typeof mine) => (frame.type === 'snapshot' ? frame.rows.map((row) => row.id) : []);
        expect(ids(mine)[0] === 'alice', `alice was answered ${JSON.stringify(ids(mine))}`);
        expect(ids(his)[0] === 'bob', `bob was answered ${JSON.stringify(ids(his))}`);
      } finally {
        wire.closeOthers();
      }
    },
  },
  {
    name: 'a total nobody asked to defer is in the snapshot',
    spec: '§5.6',
    async run(wire) {
      wire.subscribe('t', 'counted', page('plain', 0));
      expect(totalOf(await wire.next('a snapshot')) !== undefined, 'the snapshot carried no total');
      await wire.silence();
    },
  },
  {
    name: 'a source that cannot count apart answers a deferral as if nothing was asked',
    spec: '§5.6',
    async run(wire) {
      wire.subscribeDeferring('t', 'rows');
      const frame = await wire.next('a snapshot');
      expect(frame.type === 'snapshot', `first frame was ${frame.type}`);
      expect(totalOf(frame) !== undefined, 'the snapshot carried no total');
      await wire.silence();
    },
  },

  // ── Level 2: the deferral of a total (SPEC §5.6), the cap on subscriptions
  // (SPEC §3.4), their renewal (SPEC §3.5), commands and notifications (SPEC
  // §6). A server may implement none of them.
  {
    name: 'a deferred total follows the rows, in a patch that changes nothing else',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t', 'counted', page('follows', 0));
      const snapshot = await wire.next('a snapshot');
      expect(snapshot.type === 'snapshot', `first frame was ${snapshot.type}`);
      expect(totalOf(snapshot) === undefined, 'the snapshot waited for the total');

      const patch = await wire.next('a patch carrying the total');
      expect(patch.type === 'patch', `second frame was ${patch.type}`);
      if (snapshot.type !== 'snapshot' || patch.type !== 'patch') {
        return;
      }
      expect(patch.sequence === 2, `the sequence was ${patch.sequence}`);
      expect(patch.total !== undefined && patch.total >= 5, `the total was ${patch.total}`);
      expect(patch.upserted.length === 0 && patch.removed.length === 0, 'the patch touched rows');
      const held = snapshot.rows.map((row) => row.id).join();
      expect(patch.order.join() === held, `the order went from ${held} to ${patch.order.join()}`);
      await wire.silence();
    },
  },
  {
    /** What scrolling does: one window closes, another opens on the same list. */
    name: 'a window moving within a counted list is answered with the total at once',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t-1', 'counted', page('scrolls', 0));
      await wire.next('a snapshot');
      const total = totalOf(await wire.next('the total'));

      wire.unsubscribe('t-1');
      wire.subscribeDeferring('t-2', 'counted', page('scrolls', 2));
      const moved = await wire.next('a second snapshot');
      expect(moved.type === 'snapshot' && moved.id === 't-2', `frame was ${moved.type} for '${moved.id}'`);
      expect(totalOf(moved) === total, `expected the total ${total} again, got ${totalOf(moved)}`);
      await wire.silence();
    },
  },
  {
    name: 'another list is counted for itself',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t-1', 'counted', page('one', 0));
      await wire.next('a snapshot');
      await wire.next('the total');

      wire.subscribeDeferring('t-2', 'counted', page('another', 0));
      const other = await wire.next('a second snapshot');
      expect(totalOf(other) === undefined, `a total from another list was sent: ${totalOf(other)}`);
      expect(totalOf(await wire.next('its total')) !== undefined, 'the other list was never counted');
    },
  },
  {
    name: 'a change is followed by the new total',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t', 'counted', page('changes', 0));
      await wire.next('a snapshot');
      const before = totalOf(await wire.next('the total')) ?? 0;

      await wire.touch();
      // The row first, under the total as it was, then the new total - or both
      // at once, for a server that had it in time.
      let frame = await wire.next('a patch for the change');
      expect(totalOf(frame) !== undefined, 'a total that was known went missing');
      if (totalOf(frame) === before) {
        frame = await wire.next('the new total');
      }
      expect(totalOf(frame) === before + 1, `expected the total ${before + 1}, got ${totalOf(frame)}`);
      await wire.silence();
    },
  },
  {
    name: 'closing before the total is counted leaves nothing to send',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t', 'counted', page('closes', 0));
      await wire.next('a snapshot');
      wire.unsubscribe('t');
      await wire.silence();
    },
  },
  {
    name: 'replacing before the total is counted sends only the new one',
    spec: '§5.6',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t', 'counted', page('replaced', 0));
      await wire.next('a snapshot');
      wire.subscribeDeferring('t', 'counted', page('replacing', 2));

      const snapshot = await wire.next('a second snapshot');
      expect(snapshot.type === 'snapshot', `frame was ${snapshot.type}`);
      expect('sequence' in snapshot && snapshot.sequence === 1, 'the sequence did not restart at 1');
      const patch = await wire.next('its total');
      expect(patch.type === 'patch' && patch.sequence === 2, 'the total was not the second frame');
      expect(totalOf(patch) !== undefined, 'the second frame carried no total');
      await wire.silence();
    },
  },
  {
    name: 'a subscribe beyond the cap answers an error, and leaves the others alone',
    spec: '§3.4',
    level: 2,
    async run(wire) {
      await fill(wire);
      wire.subscribe('one-more', 'rows');
      const refused = await wire.next('an error');
      expect(refused.type === 'error' && refused.id === 'one-more', `frame was ${JSON.stringify(refused)}`);
      expect(refused.type === 'error' && !!refused.reason, 'the error gave no reason');

      await wire.touch();
      const patched: string[] = [];
      for (let index = 1; index <= CAP; index++) {
        const frame = await wire.next('a patch for each open subscription');
        expect(frame.type === 'patch', `frame was ${frame.type} for '${frame.id}'`);
        patched.push(frame.id);
      }
      expect(patched.sort().join() === 's-1,s-2,s-3,s-4', `the patches were for ${patched.join()}`);
      await wire.silence();
    },
  },
  {
    name: 'an unsubscribe frees a place under the cap',
    spec: '§3.4',
    level: 2,
    async run(wire) {
      await fill(wire);
      wire.subscribe('one-more', 'rows');
      const refused = await wire.next('an error');
      expect(refused.type === 'error', `frame was ${refused.type}`);

      wire.unsubscribe('s-2');
      wire.subscribe('one-more', 'rows');
      expectSnapshot(await wire.next('a snapshot'), 'one-more');
    },
  },
  {
    name: 'resubscribing an open id at the cap replaces it',
    spec: '§3.4',
    level: 2,
    async run(wire) {
      await fill(wire);
      wire.subscribe('s-3', 'rows', { moved: true });
      expectSnapshot(await wire.next('a second snapshot'), 's-3');

      // And it is still one of four, not one less.
      wire.subscribe('one-more', 'rows');
      const refused = await wire.next('an error');
      expect(refused.type === 'error', `frame was ${refused.type}`);
    },
  },
  {
    name: 'a renewal sends a snapshot numbered one, and the patches go on from it',
    spec: '§3.5',
    level: 2,
    async run(wire) {
      wire.subscribe('a', 'rows');
      await wire.next('a snapshot');
      await wire.touch();
      await wire.next('a patch');

      await done(wire, 'n-1', 'renew');
      expectSnapshot(await wire.next('a second snapshot'), 'a');

      await wire.touch();
      const patch = await wire.next('a patch');
      expect(patch.type === 'patch' && patch.sequence === 2, `frame was ${JSON.stringify(patch)}`);
      // One patch: the subscription that was replaced says nothing more.
      await wire.silence();
    },
  },
  {
    name: 'a renewal asks the same question again, as it was subscribed',
    spec: '§3.5',
    level: 2,
    async run(wire) {
      wire.subscribeDeferring('t', 'counted', page('renewed', 2));
      const before = await wire.next('a snapshot');
      const total = totalOf(await wire.next('the total'));

      await done(wire, 'n-2', 'renew');
      const after = await wire.next('a second snapshot');
      expectSnapshot(after, 't');
      expect(idsOf(after) === idsOf(before), `the rows went from ${idsOf(before)} to ${idsOf(after)}`);
      expect(totalOf(after) === total, `expected the total ${total} again, got ${totalOf(after)}`);
      await wire.silence();
    },
  },
  {
    name: 'a renewal has the source ask again what the caller may see, on every connection',
    spec: '§3.5',
    level: 2,
    async run(wire) {
      try {
        await done(wire, 'g-1', 'grant', { caller: 'carol', right: 'north' });
        const carol = await wire.as('carol');
        carol.subscribe('g', 'granted');
        const before = await carol.next("carol's snapshot");
        expect(idsOf(before) === 'north', `carol was answered ${idsOf(before)}`);

        await done(wire, 'g-2', 'grant', { caller: 'carol', right: 'south' });
        await done(wire, 'n-3', 'renew');
        const after = await carol.next("carol's second snapshot");
        expectSnapshot(after, 'g');
        expect(idsOf(after) === 'south', `carol was answered ${idsOf(after)}`);
      } finally {
        wire.closeOthers();
      }
    },
  },
  {
    name: 'a query refused at a renewal closes that subscription alone',
    spec: '§3.5',
    level: 2,
    async run(wire) {
      try {
        await done(wire, 'g-3', 'grant', { caller: 'dave', right: 'north' });
        const dave = await wire.as('dave');
        dave.subscribe('g', 'granted');
        await dave.next('a snapshot of granted');
        dave.subscribe('r', 'rows');
        await dave.next('a snapshot of rows');

        await done(wire, 'g-4', 'grant', { caller: 'dave', right: '' });
        await done(wire, 'n-4', 'renew');
        const answers = [await dave.next('an answer for each'), await dave.next('an answer for each')];
        const refused = answers.find((frame) => frame.id === 'g');
        const kept = answers.find((frame) => frame.id === 'r');
        expect(refused?.type === 'error' && !!refused.reason, `'g' was answered ${JSON.stringify(refused)}`);
        expect(kept !== undefined, "'r' was not renewed");
        expectSnapshot(kept as UpdateFrame, 'r');

        await wire.touch();
        const patch = await dave.next('a patch of rows');
        expect(patch.type === 'patch' && patch.id === 'r', `frame was ${JSON.stringify(patch)}`);

        // Closed, not waiting: the right coming back does not bring it back.
        await done(wire, 'g-5', 'grant', { caller: 'dave', right: 'north' });
        await done(wire, 'n-5', 'renew', { topic: 'granted' });
        await dave.silence();
      } finally {
        wire.closeOthers();
      }
    },
  },
  {
    name: 'renewing one topic leaves the others alone',
    spec: '§3.5',
    level: 2,
    async run(wire) {
      wire.subscribe('r', 'rows');
      await wire.next('a snapshot of rows');
      wire.subscribe('s', 'still');
      await wire.next('a snapshot of still');

      await done(wire, 'n-6', 'renew', { topic: 'still' });
      expectSnapshot(await wire.next('a second snapshot of still'), 's');
      await wire.silence();
    },
  },
  {
    name: 'answers a command with exactly one ack, carrying its id',
    spec: '§6.1',
    level: 2,
    async run(talk) {
      talk.command('c-1', 'touch');
      const ack = await talk.ack('c-1');

      expect(ack.ok === true, `expected the command to succeed, got ${JSON.stringify(ack)}`);
      await talk.silence();
      expect(talk.acksFor('c-1') === 1, `expected one ack, got ${talk.acksFor('c-1')}`);
    },
  },
  {
    name: 'answers a command it does not know with ok:false and a reason',
    spec: '§6.1',
    level: 2,
    async run(talk) {
      talk.command('c-2', 'no-such-command');
      const ack = await talk.ack('c-2');

      expect(ack.ok === false, 'expected an unknown command to be refused');
      expect(typeof ack.reason === 'string' && ack.reason !== '', 'expected a reason to show a reader');
    },
  },
  {
    name: 'a command that changes the data reaches an open window the ordinary way',
    spec: '§6.1',
    level: 2,
    async run(talk) {
      talk.subscribe('w', 'rows');
      await talk.next('the first snapshot');

      talk.command('c-3', 'touch');
      await talk.ack('c-3');
      const frame = await talk.next('the patch the command caused');

      expect(frame.type === 'patch', `expected a patch, got ${frame.type}`);
      expect(frame.id === 'w', 'the change must arrive on the subscription, not on the ack');
    },
  },
  {
    name: 'a command with no id is ignored silently',
    spec: '§2.1',
    level: 2,
    async run(talk) {
      talk.send(JSON.stringify({ event: 'command', data: { name: 'touch' } }));
      await talk.silence();
    },
  },
  {
    name: 'a notification arrives with its topic and nothing to apply',
    spec: '§6.2',
    level: 2,
    async run(talk) {
      talk.command('c-4', 'announce');
      await talk.ack('c-4');
      // Nothing orders an ack against what it caused, so give the notice a
      // moment of its own.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const notices = talk.notified();
      expect(notices.length > 0, 'expected a notification');
      expect(notices[0].topic === 'announcements', `expected the topic 'announcements', got '${notices[0].topic}'`);
    },
  },
];
