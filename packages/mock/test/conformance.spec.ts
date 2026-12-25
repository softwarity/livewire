import { Conversation, MockServer, scenariosFor } from '../src/index';
import type { LiveWindow } from '@softwarity/livewire-protocol';
import type { Wire } from '../src/conformance';

/**
 * The in-memory server, put through the scenarios every implementation must
 * pass.
 *
 * The same list runs against the NestJS server and the Go one. A rule that only
 * two of the three obey shows up here as a failing test rather than as a bug in
 * six months - which is the whole reason the mock exists beside the demo it was
 * written for.
 */
describe('conformance: the in-memory server', () => {
  /** The two sources SCENARIOS expects, and nothing else. */
  function serverOf(): { server: MockServer; add: () => void } {
    let arrivals = 0;
    const rights = new Map<string, string>();

    const server = new MockServer({ maxSubscriptionsPerConnection: 4 })
      .register('rows', {
        windowFor: (): LiveWindow => ({
          // Newest first, so an arrival pushes the others down without
          // changing them - which is what checks that a row that only moved is
          // not re-sent.
          rows: [
            ...Array.from({ length: arrivals }, (_, index) => ({
              id: `new-${arrivals - index}`,
              updatedAt: 'v1',
            })),
            { id: 'r1', updatedAt: 'v1' },
            { id: 'r2', updatedAt: 'v1' },
          ],
          total: 2 + arrivals,
        }),
      })
      .register('still', {
        windowFor: (): LiveWindow => ({ rows: [{ id: 'always', updatedAt: 'v1' }], total: 1 }),
      })
      // Counted apart from reading its rows, and slower - SPEC §5.6.
      .register<{ list: string; offset: number; limit: number }>('counted', {
        windowFor: ({ offset, limit }): LiveWindow => ({
          rows: [
            ...Array.from({ length: arrivals }, (_, index) => `new-${arrivals - index}`),
            ...['r1', 'r2', 'r3', 'r4', 'r5'],
          ]
            .slice(offset, offset + limit)
            .map((id) => ({ id, updatedAt: 'v1' })),
          total: 5 + arrivals,
        }),
        countFor: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return 5 + arrivals;
        },
      })
      // Who opened the connection, whatever the query claims - SPEC §5.5.
      .register('mine', {
        readQuery: (_raw, opening) => (opening as { caller?: string } | undefined)?.caller ?? 'anonymous',
        windowFor: (caller: string): LiveWindow => ({ rows: [{ id: caller, updatedAt: 'v1' }], total: 1 }),
      })
      // What the caller may see, looked up when the query is read - SPEC §3.5.
      .register('granted', {
        readQuery: (_raw, opening) => {
          const right = rights.get((opening as { caller?: string } | undefined)?.caller ?? 'anonymous') ?? 'nothing';
          if (right === '') {
            throw new Error('nothing is granted to you any more');
          }
          return right;
        },
        windowFor: (right: string): LiveWindow => ({ rows: [{ id: right, updatedAt: 'v1' }], total: 1 }),
      });

    // What a level 2 server must expose for the suite: something to do, and
    // something that announces.
    server.handle('touch', () => {
      arrivals += 1;
      server.touched();
    });
    server.handle('announce', () => {
      server.notify('announcements', { said: 'something happened' });
    });
    server.handle('grant', (payload) => {
      const { caller, right } = payload as { caller: string; right: string };
      rights.set(caller, right);
    });
    server.handle('renew', (payload) => server.renew((payload as { topic?: string } | undefined)?.topic));

    return {
      server,
      add: () => {
        arrivals += 1;
        server.touched();
      },
    };
  }

  function wireOf(): Wire {
    const { server, add } = serverOf();
    return wireTo(server, add, 'alice');
  }

  /** A connection to that server, opened by that caller. */
  function wireTo(server: MockServer, add: () => void, caller: string): Wire {
    const socket = server.connect({ caller });
    return {
      // The mock opens on the next tick, as a socket does.
      ready: Promise.resolve(),
      send: (frame) => socket.send(frame),
      onFrame: (listener) => {
        socket.onmessage = listener;
      },
      touch: async () => {
        add();
        // The mock is synchronous; a tick lets the frames settle the way a
        // socket would deliver them.
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      // Nothing here waits on a network.
      quiet: 30,
      close: () => socket.close(),
      as: (other) => wireTo(server, add, other),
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

describe('the in-memory server, deferring a total', () => {
  /** A list whose counts are held until the test answers them. */
  function countedServer(): {
    ask: (id: string, query: object, deferTotal?: unknown) => void;
    leave: (id: string) => void;
    frames: { id: string; type: string; total?: number }[];
    counts: ((total: number) => void)[];
    server: MockServer;
  } {
    const frames: { id: string; type: string; total?: number }[] = [];
    const counts: ((total: number) => void)[] = [];
    const server = new MockServer().register('rows', {
      windowFor: () => ({ rows: [{ id: 'a', updatedAt: 'v1' }], total: 99 }),
      countFor: () => new Promise<number>((resolve) => counts.push(resolve)),
    });
    const socket = server.connect();
    socket.onmessage = (frame) => frames.push(JSON.parse(frame).data);
    const send = (event: string, data: object): void => socket.send(JSON.stringify({ event, data }));
    return {
      ask: (id, query, deferTotal = true) => send('subscribe', { id, topic: 'rows', query, deferTotal }),
      leave: (id) => send('unsubscribe', { id }),
      frames,
      counts,
      server,
    };
  }

  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('counts nothing for a client that did not ask, whatever else it wrote', async () => {
    const { ask, frames, counts } = countedServer();
    await settled();
    ask('a', {}, false);
    ask('b', {}, 'yes');

    expect(frames.map((frame) => frame.total)).toEqual([99, 99]);
    expect(counts).toHaveLength(0);
  });

  it('counts once for two windows of one list, and again for another list', async () => {
    const { ask, counts } = countedServer();
    await settled();
    ask('a', { search: 'x', offset: 0, limit: 10 });
    ask('b', { search: 'x', offset: 10, limit: 10 });
    expect(counts).toHaveLength(1);

    ask('c', { search: 'y', offset: 0, limit: 10 });
    expect(counts).toHaveLength(2);
  });

  it('drops the answer of a count nobody waits for any more', async () => {
    const { ask, leave, frames, counts } = countedServer();
    await settled();
    ask('a', {});
    leave('a');
    ask('b', {});
    expect(counts).toHaveLength(2);

    counts[0](1);
    await settled();
    expect(frames.map((frame) => frame.total)).toEqual([undefined, undefined]);

    counts[1](7);
    await settled();
    expect(frames.at(-1)).toMatchObject({ id: 'b', type: 'patch', total: 7 });
  });

  it('forgets a total nobody watches when the data changes', async () => {
    const { ask, leave, counts, server } = countedServer();
    await settled();
    ask('a', {});
    counts[0](7);
    await settled();
    leave('a');

    server.touched('rows');
    ask('b', {});
    expect(counts).toHaveLength(2);
  });
});

describe('the in-memory server, capped and renewed', () => {
  type Frame = { id: string; type: string; sequence?: number; reason?: string };

  function clientOf(server: MockServer, opening?: string): { frames: Frame[]; send: (event: string, data: object) => void } {
    const frames: Frame[] = [];
    const socket = server.connect(opening);
    socket.onmessage = (frame) => frames.push(JSON.parse(frame).data);
    return { frames, send: (event, data) => socket.send(JSON.stringify({ event, data })) };
  }

  const rows = { windowFor: (): LiveWindow => ({ rows: [{ id: 'a', updatedAt: 'v1' }] }) };

  it('sets no limit unless told to', async () => {
    for (const options of [{}, { maxSubscriptionsPerConnection: 0 }]) {
      const { frames, send } = clientOf(new MockServer(options).register('rows', rows));
      await Promise.resolve();
      for (let index = 0; index < 50; index++) {
        send('subscribe', { id: `s-${index}`, topic: 'rows' });
      }
      expect(frames.filter((frame) => frame.type === 'snapshot')).toHaveLength(50);
    }
  });

  it('counts a connection for itself', async () => {
    const server = new MockServer({ maxSubscriptionsPerConnection: 1 }).register('rows', rows);
    const one = clientOf(server);
    const other = clientOf(server);
    await Promise.resolve();
    one.send('subscribe', { id: 'a', topic: 'rows' });
    other.send('subscribe', { id: 'a', topic: 'rows' });
    one.send('subscribe', { id: 'b', topic: 'rows' });

    expect(other.frames.map((frame) => frame.type)).toEqual(['snapshot']);
    expect(one.frames[1]).toEqual({
      id: 'b',
      type: 'error',
      reason: 'Too many subscriptions on this connection: 1 at most',
    });
  });

  it('answers an error for a query the source refuses, and leaves what was open', async () => {
    const server = new MockServer().register('rows', {
      ...rows,
      readQuery: (raw) => {
        if (raw === 'bad') {
          throw new Error('not that');
        }
        return raw;
      },
    });
    const { frames, send } = clientOf(server);
    await Promise.resolve();
    send('subscribe', { id: 'a', topic: 'rows' });
    send('subscribe', { id: 'a', topic: 'rows', query: 'bad' });
    server.renew();

    expect(frames.map((frame) => frame.reason ?? frame.type)).toEqual(['snapshot', 'not that', 'snapshot']);
  });

  it('gives back the place of a subscription refused at a renewal', async () => {
    let allowed = true;
    const server = new MockServer({ maxSubscriptionsPerConnection: 1 }).register('rows', rows).register('mine', {
      ...rows,
      readQuery: () => {
        if (!allowed) {
          throw new Error('not any more');
        }
        return null;
      },
    });
    const { frames, send } = clientOf(server);
    await Promise.resolve();
    send('subscribe', { id: 'm', topic: 'mine' });
    allowed = false;
    server.renew();
    send('subscribe', { id: 'r', topic: 'rows' });

    expect(frames.map((frame) => `${frame.id} ${frame.type}`)).toEqual(['m snapshot', 'm error', 'r snapshot']);
  });
});

describe('the in-memory server, beyond the contract', () => {
  /**
   * SPEC §1: the frame first, then the close. A refusal arriving as a bare
   * disconnection cannot be told from a network fault.
   */
  it('refuses a connection with a frame before the close', async () => {
    const order: string[] = [];
    const server = new MockServer({ authorize: () => false, refusal: () => 'no role for you' });

    const socket = server.connect();
    socket.onmessage = (frame) => order.push(String(JSON.parse(frame).data.reason));
    socket.onclose = (code) => order.push(`closed ${code}`);
    await Promise.resolve();

    expect(order).toEqual(['no role for you', 'closed 1008']);
  });

  it('answers nothing at all on a refused connection', async () => {
    const seen: string[] = [];
    const server = new MockServer({ authorize: () => false });
    server.register('rows', { windowFor: () => ({ rows: [] }) });

    const socket = server.connect();
    socket.onmessage = (frame) => seen.push(frame);
    await Promise.resolve();
    socket.send(JSON.stringify({ event: 'subscribe', data: { id: 'a', topic: 'rows' } }));

    // Only the refusal, never a snapshot.
    expect(seen).toHaveLength(1);
  });

  it('reports every frame both ways, for a demo to show', async () => {
    const traffic: string[] = [];
    const server = new MockServer({ onTraffic: (direction, frame) => traffic.push(`${direction} ${frame.event}`) });
    server.register('rows', { windowFor: () => ({ rows: [] }) });

    const socket = server.connect();
    socket.onmessage = () => undefined;
    await Promise.resolve();
    socket.send(JSON.stringify({ event: 'subscribe', data: { id: 'a', topic: 'rows' } }));

    expect(traffic).toEqual(['in subscribe', 'out update']);
  });

  it('reads the query through the source, as a real server does', async () => {
    const asked: unknown[] = [];
    const server = new MockServer();
    server.register<string>('rows', {
      readQuery: (raw) => String((raw as { q?: string })?.q ?? ''),
      windowFor: (query) => {
        asked.push(query);
        return { rows: [] };
      },
    });

    const socket = server.connect();
    socket.onmessage = () => undefined;
    await Promise.resolve();
    socket.send(JSON.stringify({ event: 'subscribe', data: { id: 'a', topic: 'rows', query: { q: 'hello' } } }));

    expect(asked).toEqual(['hello']);
  });
});
