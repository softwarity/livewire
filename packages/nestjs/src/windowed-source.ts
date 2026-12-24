import { Logger } from '@nestjs/common';
import { Observable, ReplaySubject, combineLatest, merge, of, share, timer } from 'rxjs';
import { auditTime, distinctUntilChanged, map, switchMap } from 'rxjs/operators';
import { signatureOf } from '@softwarity/livewire-protocol';
import type { JsonObject, JsonValue, LiveWindow } from '@softwarity/livewire-protocol';
import type { IncomingMessage } from 'http';
import type { LiveSource } from './live-source';
import { SharedTotal } from './shared-total';

/**
 * How long a burst of changes gathers before a window is read again.
 *
 * A feed that fires several times a second would otherwise spend itself
 * re-running the same query. Long enough to turn a salvo into one read, short
 * enough that nobody notices the wait.
 */
export const COALESCE_MS = 300;

/**
 * The widest window a client may ask for.
 *
 * Wider than a screen, narrower than a scan. The real ceiling is the wire, and
 * it is not this: some proxies silently drop frames over ~64 kB, so what fits
 * depends on the size of a row and is the source's business. This is the outer
 * bound past which no question is a window at all.
 */
export const MAX_LIMIT = 200;

/**
 * Every live list, minus what makes each one different.
 *
 * A source says what it reads and what wakes it; the sharing, the coalescing,
 * the silence on an unchanged read and the cleanup are here, once.
 *
 * Nothing in this class knows what a row means, and it must stay that way: the
 * point of the socket is that a screen and a source agree on the shape of a
 * window and on nothing else.
 */
export abstract class WindowedSource<Q> implements LiveSource<Q> {
  /** One read per distinct question, however many screens are watching it. */
  private readonly windows = new Map<string, Observable<LiveWindow>>();

  /** The same for the watchers that deferred the total: not the same windows. */
  private readonly rowWindows = new Map<string, Observable<LiveWindow>>();

  /** One count per list, whatever window of it is watched. */
  private readonly totals = new Map<string, SharedTotal>();

  /**
   * Whatever the client sent, turned into a question this source will act on;
   * with the request that opened the socket, for a source that answers by who
   * is asking - see `LiveSource.readQuery`.
   */
  abstract readQuery(raw: JsonValue | undefined, opening: IncomingMessage): Q;

  /**
   * What makes this source read again - see `onChanges`.
   *
   * Only the fact of an emission is read, never its value, so anything a source
   * already has can be handed over as it is.
   */
  protected abstract wake(): Observable<unknown>;

  /** Two questions with the same key share one read. */
  protected abstract keyOf(query: Q): string;

  /** The window as it stands. Always whole, never a delta. */
  protected abstract read(query: Q): Observable<LiveWindow>;

  /**
   * How long the whole list is, whatever window the query asks for.
   *
   * Write it, with `rowsOf` and `countKeyOf`, when counting costs more than
   * reading a page: a client that subscribes with `deferTotal` then gets the
   * rows without waiting for it - SPEC §5.6. All three or none: with one missing
   * a deferral is answered by `read`, as if it had not been asked. Unsubscribed
   * from when nobody waits for the answer any more.
   */
  protected countOf?(query: Q): Observable<number>;

  /** `read` without counting. A `total` in it is ignored. */
  protected rowsOf?(query: Q): Observable<LiveWindow>;

  /**
   * What two windows of one list share: `keyOf` without the offset and the
   * limit, nor whatever else leaves the total alone (a sort).
   */
  protected countKeyOf?(query: Q): string;

  /** Whether the total can come after the rows. */
  protected countsApart(): boolean {
    return !!this.countOf && !!this.rowsOf && !!this.countKeyOf;
  }

  watch(query: Q, deferTotal = false): Observable<LiveWindow> {
    const key = this.keyOf(query);
    if (!deferTotal || !this.countsApart()) {
      return this.shareIn(this.windows, key, () => this.wake().pipe(switchMap(() => this.read(query))));
    }
    return this.shareIn(this.rowWindows, key, () =>
      // The total first: it answers at once, known or not, so the rows are what
      // the first window waits for and nothing else is.
      combineLatest([this.totalOf(query), this.wake().pipe(switchMap(() => this.rowsOf!(query)))]).pipe(
        map(([total, window]) => ({ ...window, total })),
      ),
    );
  }

  private totalOf(query: Q): Observable<number | undefined> {
    return new Observable<number | undefined>((subscriber) => {
      const key = this.countKeyOf!(query);
      let total = this.totals.get(key);
      if (!total) {
        total = new SharedTotal(
          () => this.wake(),
          () => this.countOf!(query),
          () => this.totals.delete(key),
          (error) => new Logger('livewire').warn(`a count failed: ${String(error)}`),
        );
        this.totals.set(key, total);
      }
      return total.follow((value) => subscriber.next(value));
    });
  }

  private shareIn(
    windows: Map<string, Observable<LiveWindow>>,
    key: string,
    read: () => Observable<LiveWindow>,
  ): Observable<LiveWindow> {
    const existing = windows.get(key);
    if (existing) {
      return existing;
    }

    const shared = read().pipe(
      // A tick on a quiet feed reads the same rows back, and so does a burst
      // that touched nothing this window holds. Comparing here rather than at
      // each client keeps a silent window silent all the way out.
      distinctUntilChanged((before, after) => signatureOf(before) === signatureOf(after)),
      // `resetOnComplete: false`, not `shareReplay({ refCount: true })`: that
      // one tears the sharing down when the source completes, and a source
      // whose `wake` is a plain `of(null)` - which is what a static list looks
      // like - completes at once. Every subscriber then read again, alone.
      share({
        connector: () => new ReplaySubject<LiveWindow>(1),
        resetOnComplete: false,
        resetOnRefCountZero: true,
      }),
    );

    // Counted by hand rather than left to `finalize`, which also fires when the
    // source completes: the key would be dropped while the window is still
    // perfectly good, and the next watcher would open a second one beside it.
    //
    // A window that has completed keeps its key for good. It has nothing left
    // to say and its last value is still true, so re-reading would cost a query
    // to learn the same thing - and only a source that never changes completes
    // at all, so there is no leak worth the name behind this.
    let watchers = 0;
    let done = false;
    const tracked = new Observable<LiveWindow>((subscriber) => {
      watchers += 1;
      const inner = shared.subscribe({
        next: (window) => subscriber.next(window),
        error: (error: unknown) => subscriber.error(error),
        complete: () => {
          done = true;
          subscriber.complete();
        },
      });
      return () => {
        inner.unsubscribe();
        watchers -= 1;
        if (watchers === 0 && !done) {
          windows.delete(key);
        }
      };
    });

    windows.set(key, tracked);
    return tracked;
  }
}

/**
 * A source with one window and no question to ask: a filter list, a setting.
 *
 * It still follows the writes - what changes it is a write, and a write is
 * announced. It simply has nothing to key on, so `readQuery` and `keyOf` are
 * answered here and an implementation writes `wake` and `read`, nothing else.
 */
export abstract class SingleWindowSource extends WindowedSource<null> {
  readQuery(): null {
    return null;
  }

  protected keyOf(): string {
    return '';
  }
}

/** A question, plus the slice of its answer a screen is showing. */
export type Paged<Filters> = Filters & { offset: number; limit: number };

/**
 * A source whose window is a page: the long lists.
 *
 * The window is part of the question - that is what makes a paged list pushable
 * at all - and reading `offset`/`limit`, folding them into the key and passing
 * them to the read is the same code in every such source. It is written here so
 * an implementation is left with what is actually its own: which filters it
 * takes, what makes two of them the same, and how to read a page.
 *
 * ```ts
 * @LiveTopic('messages')
 * export class MessagesSource extends PagedSource<MessageFilters> {
 *   protected readFilters(raw: JsonObject): MessageFilters {
 *     return { search: text(raw['search']) };
 *   }
 *   protected keyOfFilters(f: MessageFilters): string {
 *     return f.search ?? '';
 *   }
 *   protected readPage(f: MessageFilters, offset: number, limit: number) {
 *     return this.messages.window(f, offset, limit);
 *   }
 *   protected wake() {
 *     return onChanges(this.events.changes);
 *   }
 * }
 * ```
 *
 * When counting costs more than reading a page, write `rowsOfPage` and
 * `countOfFilters` as well, and a client may ask for the rows first - SPEC §5.6.
 */
export abstract class PagedSource<Filters> extends WindowedSource<Paged<Filters>> {
  /** The filters this source takes, read from what the client sent. */
  protected abstract readFilters(raw: JsonObject): Filters;

  /** What makes two sets of filters the same question. */
  protected abstract keyOfFilters(filters: Filters): string;

  /** One page of the answer. `total` says what it is a page of. */
  protected abstract readPage(filters: Filters, offset: number, limit: number): Observable<LiveWindow>;

  /**
   * `readPage` without counting, for a client that deferred the total. Written
   * with `countOfFilters`, or not at all.
   */
  protected rowsOfPage?(filters: Filters, offset: number, limit: number): Observable<LiveWindow>;

  /** How long the list these filters select is. */
  protected countOfFilters?(filters: Filters): Observable<number>;

  protected override countsApart(): boolean {
    return !!this.rowsOfPage && !!this.countOfFilters;
  }

  protected override rowsOf(query: Paged<Filters>): Observable<LiveWindow> {
    return this.rowsOfPage!(query, query.offset, query.limit);
  }

  protected override countOf(query: Paged<Filters>): Observable<number> {
    return this.countOfFilters!(query);
  }

  protected override countKeyOf(query: Paged<Filters>): string {
    return this.keyOfFilters(query);
  }

  /** How many rows a page holds when the client does not say. */
  protected readonly pageSize: number = 50;

  readQuery(raw: JsonValue | undefined): Paged<Filters> {
    const asked: JsonObject = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
    return {
      ...this.readFilters(asked),
      offset: whole(asked['offset'], 0),
      limit: limitOf(asked['limit'], this.pageSize),
    };
  }

  protected keyOf(query: Paged<Filters>): string {
    return `${this.keyOfFilters(query)}|${query.offset}|${query.limit}`;
  }

  protected read(query: Paged<Filters>): Observable<LiveWindow> {
    return this.readPage(query, query.offset, query.limit);
  }
}

/**
 * Wakes on the feed: once at subscription, then on each gathered burst.
 *
 * `tickMs` adds a clock beside it, and only a window that moves without
 * anything arriving needs one - one bounded by hours either side of now, or by
 * a calendar day. Everything else is driven by the writes alone: polling a
 * table to learn what the service that writes it already knows is a query per
 * tick spent on nothing, times every open screen.
 *
 * `coalesceMs` is how long a burst gathers. Longer for a list that changes once
 * a day than for a window a reader is watching, since the only cost of waiting
 * is when the change shows.
 */
export function onChanges(changes: Observable<unknown>, tickMs = 0, coalesceMs = COALESCE_MS): Observable<unknown> {
  return merge(tickMs > 0 ? timer(0, tickMs) : of(null), changes.pipe(auditTime(coalesceMs)));
}

/** A non-empty string, trimmed, or nothing at all. */
export function text(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** A whole number, at least zero, or the fallback. */
export function whole(value: JsonValue | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** Whatever was asked for, kept to a window this service will actually send. */
export function limitOf(value: JsonValue | undefined, fallback = 50): number {
  return Math.min(MAX_LIMIT, Math.max(1, whole(value, fallback)));
}
