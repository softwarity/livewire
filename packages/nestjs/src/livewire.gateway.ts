import { Inject, Logger } from '@nestjs/common';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { OnGatewayConnection, OnGatewayDisconnect, WsResponse } from '@nestjs/websockets';
import { EMPTY, Observable, ReplaySubject, Subscription, defer, from, isObservable, of } from 'rxjs';
import { catchError, map, switchAll } from 'rxjs/operators';
import type { IncomingMessage } from 'http';
import { ACK_EVENT, NOTIFY_EVENT, NOT_AUTHORISED, UPDATE_EVENT, patchOf, snapshotOf } from '@softwarity/livewire-protocol';
import type {
  AckFrame,
  CommandFrame,
  JsonValue,
  LiveRow,
  LiveWindow,
  SubscribeFrame,
  UnsubscribeFrame,
  UpdateFrame,
} from '@softwarity/livewire-protocol';
import { LIVEWIRE_OPTIONS } from './livewire.options';
import type { LivewireOptions } from './livewire.options';
import { LivewireNotifier } from './livewire.notifier';
import { LivewireRegistry } from './livewire.registry';

/** What a socket has to look like to be written to. Kept minimal on purpose. */
interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** One subscription: what was asked, and what is being sent for it. */
interface Open {
  /** As it was received, to be read again by a renewal - SPEC §3.5. */
  readonly asked: SubscribeFrame;
  /**
   * The frames to send, replaced as a whole by a renewal and by nothing at all
   * when it closes. Replayed, because Nest subscribes to what `subscribe`
   * returns a little later, and either may happen in between.
   */
  readonly frames: ReplaySubject<Observable<UpdateFrame>>;
}

/**
 * One socket per client, every live list on it.
 *
 * A screen sends `subscribe` with an id of its own, a topic and a query, and
 * gets a snapshot then patches back under that id. Several subscriptions share
 * the socket: one connection per browser tab, not one per list.
 *
 * Reading and pushing travel the same way on purpose. A page fetched over HTTP
 * and a change pushed over a socket are two views of one list that can
 * disagree, and this leaves no room for them to.
 */
@WebSocketGateway()
export class LivewireGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger('livewire');

  /**
   * Per socket, its live subscriptions by id, and the proof the socket is
   * authorised at all.
   *
   * Closing one ends that subscription and nothing else - which is what a screen
   * changing its filters does, and what leaving a screen does, without
   * disturbing the lists still open beside it.
   */
  private readonly sockets = new Map<Socket, Map<string, Open>>();

  /** What each socket is listening to notifications and renewals with - SPEC §6.2, §3.5. */
  private readonly listening = new Map<Socket, Subscription>();

  /** The request that opened each socket: who is asking - SPEC §5.5. */
  private readonly openings = new Map<Socket, IncomingMessage>();

  constructor(
    private readonly registry: LivewireRegistry,
    @Inject(LIVEWIRE_OPTIONS) private readonly options: LivewireOptions,
    private readonly notifier: LivewireNotifier,
  ) {}

  handleConnection(client: Socket, request: IncomingMessage): void {
    if (this.options.authorize && !this.options.authorize(request)) {
      const reason = this.options.refusal?.(request) ?? 'Not authorised';
      this.logger.warn(`socket refused: ${reason}`);
      // The frame first, then the close - see SPEC §1.
      client.send(JSON.stringify({ event: UPDATE_EVENT, data: { id: 'connection', type: 'error', reason } }));
      client.close(NOT_AUTHORISED, 'Not authorised');
      return;
    }
    this.sockets.set(client, new Map());
    this.openings.set(client, request);
    // Notifications are not a subscription: every authorised socket gets them,
    // and a client that does not know the topic ignores it.
    const listening = this.notifier.notifications.subscribe((notice) => {
      client.send(JSON.stringify({ event: NOTIFY_EVENT, data: notice }));
    });
    listening.add(this.notifier.renewals.subscribe((topic) => this.renew(client, topic)));
    this.listening.set(client, listening);
  }

  handleDisconnect(client: Socket): void {
    const open = this.sockets.get(client);
    for (const id of [...(open?.keys() ?? [])]) {
      this.close(open!, id);
    }
    this.sockets.delete(client);
    this.openings.delete(client);
    this.listening.get(client)?.unsubscribe();
    this.listening.delete(client);
  }

  @SubscribeMessage('subscribe')
  subscribe(@ConnectedSocket() client: Socket, @MessageBody() body: SubscribeFrame): Observable<WsResponse<UpdateFrame>> {
    const open = this.sockets.get(client);
    // No id, nothing to answer under: ignored in silence, as the spec says.
    if (!open || typeof body?.id !== 'string' || body.id === '') {
      return EMPTY;
    }
    // One more, not one that moves: an open id keeps its place - SPEC §3.4.
    const cap = this.options.maxSubscriptionsPerConnection ?? 0;
    if (cap > 0 && open.size >= cap && !open.has(body.id)) {
      return of(update(refusal(body.id, `Too many subscriptions on this connection: ${cap} at most`)));
    }

    let opened: Observable<UpdateFrame>;
    try {
      opened = this.read(client, body);
    } catch (error) {
      return of(update(this.refused(body, error)));
    }

    // Ends whatever was open under this id before building the new one: the
    // same id twice is a window that moved, and two live windows feeding one
    // list would interleave their frames into it.
    this.close(open, body.id);
    const frames = new ReplaySubject<Observable<UpdateFrame>>(1);
    open.set(body.id, { asked: body, frames });
    frames.next(opened);
    return frames.pipe(switchAll(), map(update));
  }

  /**
   * Every open subscription of a socket, or those of a topic, as if it had just
   * been opened - SPEC §3.5.
   */
  private renew(client: Socket, topic?: string): void {
    const open = this.sockets.get(client);
    for (const [id, { asked, frames }] of [...(open ?? [])]) {
      if (topic && asked.topic !== topic) {
        continue;
      }
      try {
        frames.next(this.read(client, asked));
      } catch (error) {
        // Refused now: that one is closed, and told why. The others go on.
        open!.delete(id);
        frames.next(of(this.refused(asked, error)));
        frames.complete();
      }
    }
  }

  /** What a subscribe asks for, not opened yet. Throws when it is refused. */
  private read(client: Socket, body: SubscribeFrame): Observable<UpdateFrame> {
    const source = this.registry.find(body.topic);
    if (!source) {
      throw new Error(`No topic '${body.topic}'`);
    }
    // A copy: what the source does to it must not be what a renewal reads again.
    const query = source.readQuery(structuredClone(body.query), this.openings.get(client) as IncomingMessage);
    return this.updates(body.id, () => source.watch(query, body.deferTotal === true)).pipe(
      catchError((error: unknown) => {
        // The source's stream is over, so this subscription is: told, and its
        // place given back, rather than a list that silently stopped.
        this.logger.error(`reading '${body.topic}' failed: ${reasonOf(error)}`);
        const open = this.sockets.get(client);
        if (open?.get(body.id)?.asked === body) {
          open.delete(body.id);
        }
        return of(refusal(body.id, 'The list could not be read'));
      }),
    );
  }

  private refused(asked: SubscribeFrame, error: unknown): UpdateFrame {
    const reason = reasonOf(error);
    this.logger.warn(`subscription to '${asked.topic}' refused: ${reason}`);
    return refusal(asked.id, reason);
  }

  /**
   * Something to do, answered by exactly one ack - SPEC §6.1.
   *
   * Whatever happens: done, refused, or a name nothing handles. A client that
   * hears nothing back cannot tell a slow write from a lost frame.
   *
   * What the command changed is not in the answer. It reaches the screens
   * through whatever subscriptions were watching it, on their own schedule -
   * which is why nothing here orders the two.
   */
  @SubscribeMessage('command')
  command(@ConnectedSocket() client: Socket, @MessageBody() body: CommandFrame): Observable<WsResponse<AckFrame>> {
    // No id, nothing to answer under: ignored in silence, as for a subscribe.
    if (!this.sockets.has(client) || typeof body?.id !== 'string' || body.id === '') {
      return EMPTY;
    }
    const id = body.id;
    const handler = this.registry.command(body.name);
    if (!handler) {
      return of(ack({ id, ok: false, reason: `No command '${body.name}'` }));
    }
    return defer(() => {
      const answered = handler(body.payload);
      return isObservable(answered) ? answered : from(Promise.resolve(answered));
    }).pipe(
      map((result) => ack(result === undefined ? { id, ok: true } : { id, ok: true, result: result as JsonValue })),
      catchError((error: unknown) => {
        const reason = reasonOf(error);
        this.logger.warn(`command '${body.name}' refused: ${reason}`);
        return of(ack({ id, ok: false, reason }));
      }),
    );
  }

  @SubscribeMessage('unsubscribe')
  unsubscribe(@ConnectedSocket() client: Socket, @MessageBody() body: UnsubscribeFrame): void {
    const open = this.sockets.get(client);
    if (open && typeof body?.id === 'string') {
      this.close(open, body.id);
    }
  }

  private close(open: Map<string, Open>, id: string): void {
    const closing = open.get(id);
    if (closing) {
      open.delete(id);
      closing.frames.next(EMPTY);
      closing.frames.complete();
    }
  }

  /**
   * The source's window, turned into what this one subscription has not seen.
   *
   * Per subscription rather than per window because only here is it known what
   * actually went down the socket: a screen that joins mid-stream gets a
   * snapshot, and its patches are computed against the rows it holds rather
   * than against a state the server assumed it had.
   */
  private updates(id: string, open: () => Observable<LiveWindow>): Observable<UpdateFrame> {
    return defer(() => {
      let sent: LiveRow[] | null = null;
      let sequence = 0;
      return open().pipe(
        map((window) => {
          sequence += 1;
          const update = sent === null ? snapshotOf(id, window, sequence) : patchOf(id, sent, window, sequence);
          sent = window.rows;
          return update;
        }),
      );
    });
  }
}

function update(data: UpdateFrame): WsResponse<UpdateFrame> {
  return { event: UPDATE_EVENT, data };
}

function refusal(id: string, reason: string): UpdateFrame {
  return { id, type: 'error', reason };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One acknowledgement, in the envelope Nest sends it in. */
function ack(frame: AckFrame): WsResponse<AckFrame> {
  return { event: ACK_EVENT, data: frame };
}
