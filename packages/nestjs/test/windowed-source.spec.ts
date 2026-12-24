import { Observable, Subject, of } from 'rxjs';
import { toArray, take } from 'rxjs/operators';
import { PagedSource, SingleWindowSource, WindowedSource, limitOf, onChanges, text, whole } from '../src/windowed-source';
import type { JsonObject, JsonValue, LiveWindow } from '@softwarity/livewire-protocol';

interface Query {
  key: string;
}

/** A source whose reads are counted, so sharing and silence can be observed. */
class Counting extends WindowedSource<Query> {
  reads = 0;
  window: LiveWindow = { rows: [{ id: 'a', updatedAt: 'v1' }] };

  constructor(private readonly feed: Observable<unknown>) {
    super();
  }

  readQuery(raw: JsonValue | undefined): Query {
    const asked = (raw ?? {}) as JsonObject;
    return { key: text(asked['key']) ?? '' };
  }

  protected wake(): Observable<unknown> {
    return this.feed;
  }

  protected keyOf(query: Query): string {
    return query.key;
  }

  protected read(): Observable<LiveWindow> {
    this.reads += 1;
    return of(this.window);
  }
}

/** A list whose counts are answered by the test. Queries are `list:offset`. */
class CountingApart extends WindowedSource<string> {
  reads = 0;
  readonly counts: Subject<number>[] = [];

  constructor(private readonly feed: Observable<unknown>) {
    super();
  }

  readQuery(raw: JsonValue | undefined): string {
    return String(raw);
  }

  protected wake(): Observable<unknown> {
    return this.feed;
  }

  protected keyOf(query: string): string {
    return query;
  }

  protected read(query: string): Observable<LiveWindow> {
    this.reads += 1;
    return of({ rows: [{ id: query, updatedAt: 'v1' }], total: 99 });
  }

  protected override rowsOf(query: string): Observable<LiveWindow> {
    return of({ rows: [{ id: query, updatedAt: 'v1' }] });
  }

  protected override countKeyOf(query: string): string {
    return query.split(':')[0];
  }

  protected override countOf(): Observable<number> {
    const answer = new Subject<number>();
    this.counts.push(answer);
    return answer;
  }
}

describe('a deferred total', () => {
  jest.useFakeTimers();

  function sourceOf(): { source: CountingApart; feed: Subject<unknown> } {
    const feed = new Subject<unknown>();
    return { source: new CountingApart(onChanges(feed)), feed };
  }

  function totals(source: CountingApart, query: string, deferTotal = true) {
    const seen: (number | undefined)[] = [];
    const watching = source.watch(query, deferTotal).subscribe((window) => seen.push(window.total));
    return { seen, leave: () => watching.unsubscribe() };
  }

  it('sends the rows, then the total', () => {
    const { source } = sourceOf();
    const { seen } = totals(source, 'a:0');
    expect(seen).toEqual([undefined]);

    source.counts[0].next(40);
    expect(seen).toEqual([undefined, 40]);
    expect(source.reads).toBe(0);
  });

  it('is nothing to a watcher that did not ask, even beside one that did', () => {
    const { source } = sourceOf();
    totals(source, 'a:0');

    expect(totals(source, 'a:0', false).seen).toEqual([99]);
  });

  it('is nothing to a source that cannot count apart', () => {
    const source = new Counting(of(null));
    let seen = 0;
    source.watch({ key: 'a' }, true).subscribe(() => (seen += 1));

    expect([seen, source.reads]).toEqual([1, 1]);
  });

  it('is counted once per list: scrolling reuses it, another filter does not', () => {
    const { source } = sourceOf();
    const first = totals(source, 'a:0');
    source.counts[0].next(40);
    first.leave();

    expect(totals(source, 'a:50').seen).toEqual([40]);
    expect(source.counts).toHaveLength(1);
    expect(totals(source, 'b:0').seen).toEqual([undefined]);
    expect(source.counts).toHaveLength(2);
  });

  it('is counted again after a change, the old one standing meanwhile', () => {
    const { source, feed } = sourceOf();
    const { seen } = totals(source, 'a:0');
    source.counts[0].next(40);

    feed.next(null);
    jest.advanceTimersByTime(300);
    expect(source.counts).toHaveLength(2);
    expect(seen).toEqual([undefined, 40]);
    source.counts[1].next(41);
    expect(seen).toEqual([undefined, 40, 41]);
  });

  it('lets a slow count finish under a busy feed, then counts once more', () => {
    const { source, feed } = sourceOf();
    const { seen } = totals(source, 'a:0');
    for (let change = 0; change < 5; change += 1) {
      feed.next(null);
      jest.advanceTimersByTime(300);
    }
    expect(source.counts).toHaveLength(1);

    source.counts[0].next(40);
    expect(seen).toEqual([undefined, 40]);
    expect(source.counts).toHaveLength(2);
  });

  it('is cancelled when the last watcher leaves before it is known', () => {
    const { source } = sourceOf();
    const { seen, leave } = totals(source, 'a:0');
    expect(source.counts[0].observed).toBe(true);

    leave();
    expect(source.counts[0].observed).toBe(false);
    expect(seen).toEqual([undefined]);
  });

  it('is dropped by a change nobody watches, and by time', () => {
    const { source, feed } = sourceOf();
    const first = totals(source, 'a:0');
    source.counts[0].next(40);
    first.leave();
    feed.next(null);
    jest.advanceTimersByTime(300);
    expect(feed.observed).toBe(false);

    const second = totals(source, 'a:0');
    expect(second.seen).toEqual([undefined]);
    source.counts[1].next(41);
    second.leave();
    jest.advanceTimersByTime(30_000);
    expect(feed.observed).toBe(false);
    expect(totals(source, 'a:0').seen).toEqual([undefined]);
  });

  it('leaves the rows alone when the count fails', () => {
    const { source } = sourceOf();
    const { seen } = totals(source, 'a:0');
    source.counts[0].error(new Error('the database is gone'));

    expect(seen).toEqual([undefined]);
  });
});

describe('WindowedSource', () => {
  jest.useFakeTimers();

  function sourceOf(): { source: Counting; feed: Subject<unknown> } {
    const feed = new Subject<unknown>();
    return { source: new Counting(onChanges(feed)), feed };
  }

  it('reads once for two subscriptions asking the same question', () => {
    const { source } = sourceOf();

    source.watch({ key: 'a' }).subscribe();
    source.watch({ key: 'a' }).subscribe();

    expect(source.reads).toBe(1);
  });

  it('reads twice for two different questions', () => {
    const { source } = sourceOf();

    source.watch({ key: 'a' }).subscribe();
    source.watch({ key: 'b' }).subscribe();

    expect(source.reads).toBe(2);
  });

  it('gives a late subscriber what the window already holds', () => {
    const { source } = sourceOf();
    source.watch({ key: 'a' }).subscribe();

    let seen: LiveWindow | null = null;
    source.watch({ key: 'a' }).subscribe((window) => (seen = window));

    expect(seen).toEqual(source.window);
    expect(source.reads).toBe(1);
  });

  /**
   * The leak this guards against: one entry per filter ever typed, held for the
   * life of the process.
   */
  it('forgets the question when the last subscriber leaves', () => {
    const { source } = sourceOf();
    const first = source.watch({ key: 'a' }).subscribe();
    const second = source.watch({ key: 'a' }).subscribe();

    first.unsubscribe();
    second.unsubscribe();
    source.watch({ key: 'a' }).subscribe();

    expect(source.reads).toBe(2);
  });

  it('publishes nothing when a read returns the same window', () => {
    const { source, feed } = sourceOf();
    const seen: LiveWindow[] = [];
    source.watch({ key: 'a' }).subscribe((window) => seen.push(window));

    feed.next(null);
    jest.advanceTimersByTime(400);
    feed.next(null);
    jest.advanceTimersByTime(400);

    expect(source.reads).toBe(3);
    expect(seen).toHaveLength(1);
  });

  it('publishes when the window actually moved', () => {
    const { source, feed } = sourceOf();
    const seen: LiveWindow[] = [];
    source.watch({ key: 'a' }).subscribe((window) => seen.push(window));

    source.window = { rows: [{ id: 'a', updatedAt: 'v2' }] };
    feed.next(null);
    jest.advanceTimersByTime(400);

    expect(seen).toHaveLength(2);
  });

  it('gathers a burst into one read', () => {
    const { source, feed } = sourceOf();
    source.watch({ key: 'a' }).subscribe();

    for (let i = 0; i < 50; i += 1) {
      feed.next(null);
    }
    jest.advanceTimersByTime(400);

    // One at subscription, one for the whole burst.
    expect(source.reads).toBe(2);
  });
});

describe('SingleWindowSource', () => {
  class Filters extends SingleWindowSource {
    protected wake(): Observable<unknown> {
      return of(null);
    }

    protected read(): Observable<LiveWindow> {
      return of({ rows: [{ id: 'FPL', updatedAt: 'FPL' }] });
    }
  }

  it('takes no query and shares one window', () => {
    const source = new Filters();

    expect(source.readQuery()).toBeNull();
    expect(source.watch(null)).toBe(source.watch(null));
  });

  /**
   * A static list is written `wake() { return of(null) }`, which completes at
   * once. `shareReplay({ refCount: true })` tears the sharing down on complete,
   * so every subscriber read again, alone - the one thing the sharing exists to
   * prevent, in the simplest source anyone would write.
   */
  it('still shares one read when its wake completes', () => {
    let reads = 0;
    class Static extends SingleWindowSource {
      protected wake(): Observable<unknown> {
        return of(null);
      }

      protected read(): Observable<LiveWindow> {
        reads += 1;
        return of({ rows: [] });
      }
    }
    const source = new Static();

    source.watch(null).subscribe();
    source.watch(null).subscribe();
    source.watch(null).subscribe();

    expect(reads).toBe(1);
  });
});

describe('onChanges', () => {
  jest.useFakeTimers();

  it('reads once immediately, without waiting for a change', async () => {
    const seen = await new Promise<unknown[]>((resolve) => {
      onChanges(new Subject<unknown>())
        .pipe(take(1), toArray())
        .subscribe(resolve);
    });

    expect(seen).toHaveLength(1);
  });

  it('adds a clock only when asked', () => {
    const ticks: unknown[] = [];
    onChanges(new Subject<unknown>(), 1000).subscribe((tick) => ticks.push(tick));

    jest.advanceTimersByTime(2500);

    // One at zero, then two ticks.
    expect(ticks).toHaveLength(3);
  });
});

describe('query helpers', () => {
  it('reads a non-empty trimmed string, or nothing', () => {
    expect(text('  HVN ')).toBe('HVN');
    expect(text('   ')).toBeUndefined();
    expect(text(42)).toBeUndefined();
    expect(text(undefined)).toBeUndefined();
  });

  it('reads a whole number at least zero, or the fallback', () => {
    expect(whole(3.7, 0)).toBe(3);
    expect(whole(-1, 5)).toBe(5);
    expect(whole('12', 5)).toBe(5);
    expect(whole(Number.NaN, 5)).toBe(5);
  });

  it('keeps a limit inside what the server will actually send', () => {
    expect(limitOf(50)).toBe(50);
    expect(limitOf(0)).toBe(1);
    expect(limitOf(9999)).toBe(200);
    expect(limitOf(undefined, 25)).toBe(25);
  });
});

describe('PagedSource', () => {
  interface Filters {
    search?: string;
  }

  class Paged extends PagedSource<Filters> {
    readonly pages: { filters: Filters; offset: number; limit: number }[] = [];

    protected readFilters(raw: JsonObject): Filters {
      return { search: text(raw['search']) };
    }

    protected keyOfFilters(filters: Filters): string {
      return filters.search ?? '';
    }

    protected readPage(filters: Filters, offset: number, limit: number): Observable<LiveWindow> {
      this.pages.push({ filters, offset, limit });
      return of({ rows: [], total: 0 });
    }

    protected wake(): Observable<unknown> {
      return onChanges(new Subject<unknown>());
    }
  }

  it('reads the window out of the query, so a source does not have to', () => {
    const source = new Paged();

    expect(source.readQuery({ search: ' HVN ', offset: 100, limit: 25 })).toEqual({
      search: 'HVN',
      offset: 100,
      limit: 25,
    });
  });

  it('defaults and clamps what the client sent', () => {
    const source = new Paged();

    expect(source.readQuery({})).toMatchObject({ offset: 0, limit: 50 });
    expect(source.readQuery({ offset: -5, limit: 9999 })).toMatchObject({ offset: 0, limit: 200 });
  });

  it('survives a query that is not an object at all', () => {
    const source = new Paged();

    expect(source.readQuery(undefined)).toMatchObject({ offset: 0, limit: 50 });
    expect(source.readQuery('nonsense')).toMatchObject({ offset: 0, limit: 50 });
    expect(source.readQuery([1, 2])).toMatchObject({ offset: 0, limit: 50 });
  });

  /**
   * The window is part of the question: two offsets are two questions, and
   * sharing a read between them would show one screen the other's page.
   */
  it('makes two slices of one filter two different questions', () => {
    const source = new Paged();

    source.watch(source.readQuery({ search: 'a', offset: 0 })).subscribe();
    source.watch(source.readQuery({ search: 'a', offset: 50 })).subscribe();
    source.watch(source.readQuery({ search: 'a', offset: 0 })).subscribe();

    expect(source.pages.map((one) => one.offset)).toEqual([0, 50]);
  });

  it('hands the page its filters and its bounds', () => {
    const source = new Paged();

    source.watch(source.readQuery({ search: 'HVN', offset: 20, limit: 10 })).subscribe();

    expect(source.pages[0]).toEqual({ filters: { search: 'HVN', offset: 20, limit: 10 }, offset: 20, limit: 10 });
  });
});
