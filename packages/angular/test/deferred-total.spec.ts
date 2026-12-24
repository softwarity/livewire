import { ChangeDetectorRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MockServer } from '@softwarity/livewire-mock';
import { Subject } from 'rxjs';
import { LiveList } from '../src/lib/live-list';
import { LiveTopic } from '../src/lib/live-topic';
import { LiveWindowDataSource } from '../src/lib/live-window.datasource';
import { LivewireClient } from '../src/lib/livewire.client';
import { provideLivewire } from '../src/lib/provide-livewire';
import type { WatchOptions } from '../src/lib/livewire.client';
import type { LiveRow, UpdateFrame } from '@softwarity/livewire-protocol';

function rows(from: number, count: number): LiveRow[] {
  return Array.from({ length: count }, (_, index) => ({ id: `r${from + index}`, updatedAt: 'v1' }));
}

function snapshot(from: number, count: number, total?: number): UpdateFrame<LiveRow> {
  return { id: 'w', type: 'snapshot', rows: rows(from, count), total, sequence: 1 };
}

/** What follows a snapshot of those rows when only the total is new. */
function counted(from: number, count: number, total: number, sequence = 2): UpdateFrame<LiveRow> {
  return { id: 'w', type: 'patch', upserted: [], removed: [], order: rows(from, count).map((row) => row.id), total, sequence };
}

describe('LiveList, its total deferred', () => {
  it('is as long as its rows prove until the total comes', () => {
    const list = new LiveList<LiveRow>({ deferTotal: true, offset: 50 });
    list.apply(snapshot(50, 100));
    expect([list.total(), list.totalPending()]).toEqual([150, true]);

    list.apply(counted(50, 100, 13_000));
    expect([list.total(), list.totalPending()]).toEqual([13_000, false]);
  });

  it('keeps the length it was handed, before a frame and after one without a total', () => {
    const list = new LiveList<LiveRow>({ deferTotal: true, offset: 50, length: 13_000 });
    expect(list.total()).toBe(13_000);
    list.apply(snapshot(50, 100));
    expect(list.total()).toBe(13_000);
  });

  it('takes no length from an empty window past the end', () => {
    const list = new LiveList<LiveRow>({ deferTotal: true, offset: 500 });
    list.apply(snapshot(500, 0));
    expect(list.total()).toBe(0);
  });

  it('is never shorter than its rows under a total counted before them', () => {
    const list = new LiveList<LiveRow>({ deferTotal: true });
    list.apply(snapshot(0, 6, 5));
    expect(list.total()).toBe(6);
  });

  it('changes nothing for a list that did not ask', () => {
    const list = new LiveList<LiveRow>();
    list.apply(snapshot(0, 100, 13_000));
    list.apply(snapshot(0, 3));
    expect([list.total(), list.totalPending()]).toEqual([3, false]);
  });
});

describe('LiveWindowDataSource, its total deferred', () => {
  let opened: { offset: number; limit: number; options: WatchOptions }[];
  let feed: Subject<UpdateFrame<LiveRow>>;
  let source: LiveWindowDataSource<LiveRow>;
  let ranges: Subject<{ start: number; end: number }>;

  function sourceOf(options?: WatchOptions): void {
    TestBed.configureTestingModule({
      providers: [{ provide: ChangeDetectorRef, useValue: { markForCheck: () => undefined } }],
    });
    opened = [];
    feed = new Subject();
    ranges = new Subject();
    source = TestBed.runInInjectionContext(() => new LiveWindowDataSource<LiveRow>(() => undefined, 100, options));
    source.track(ranges);
    ask();
  }

  function ask(): void {
    source.reset((offset, limit, asked) => {
      opened.push({ offset, limit, options: asked });
      return feed;
    });
  }

  it('hands what to ask to the callback that opens the window', () => {
    sourceOf({ deferTotal: true });
    expect(opened).toEqual([{ offset: 0, limit: 100, options: { deferTotal: true } }]);
  });

  it('shows the rows, then the length', () => {
    sourceOf({ deferTotal: true });
    feed.next(snapshot(0, 100));
    expect([source.length(), source.totalPending(), source.at(99)?.id]).toEqual([100, true, 'r99']);

    feed.next(counted(0, 100, 13_000));
    expect([source.length(), source.totalPending()]).toEqual([13_000, false]);
  });

  it('keeps the length while the window moves, however often before an answer', () => {
    sourceOf({ deferTotal: true });
    feed.next(snapshot(0, 100, 13_000));
    ranges.next({ start: 400, end: 440 });
    ranges.next({ start: 800, end: 840 });
    expect(opened).toHaveLength(3);

    feed.next(snapshot(opened[2].offset, 100));
    expect(source.length()).toBe(13_000);
    expect(source.at(opened[2].offset)?.id).toBe(`r${opened[2].offset}`);
  });

  it('starts a new question from no length', () => {
    sourceOf({ deferTotal: true });
    feed.next(snapshot(0, 100, 13_000));
    ask();
    feed.next(snapshot(0, 100));
    expect([source.length(), source.totalPending()]).toEqual([100, true]);
  });

  it('is what it always was without the option', () => {
    sourceOf();
    expect(opened[0].options).toEqual({});
    feed.next(snapshot(0, 100, 13_000));
    feed.next(snapshot(0, 100));
    expect([source.length(), source.totalPending()]).toEqual([100, false]);
  });
});

describe('a deferred total, end to end against the in-memory server', () => {
  const settled = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('shows the rows first, and keeps the length through a scroll without a second count', async () => {
    let counts = 0;
    const server = new MockServer().register<{ offset: number; limit: number }>('rows', {
      windowFor: ({ offset, limit }) => ({ rows: rows(offset, limit), total: 1000 }),
      countFor: async () => {
        counts += 1;
        await settled(20);
        return 1000;
      },
    });
    TestBed.configureTestingModule({
      providers: [
        provideLivewire({ path: '', connect: () => server.connect() }),
        { provide: ChangeDetectorRef, useValue: { markForCheck: () => undefined } },
      ],
    });
    const topic = new LiveTopic<LiveRow>(TestBed.inject(LivewireClient), 'rows');
    const ranges = new Subject<{ start: number; end: number }>();
    const source = TestBed.runInInjectionContext(
      () => new LiveWindowDataSource<LiveRow>(() => topic.resync(), 100, { deferTotal: true }),
    );
    source.track(ranges);
    source.reset((offset, limit, options) => topic.window({}, offset, limit, options));

    await settled();
    expect([source.at(0)?.id, source.totalPending()]).toEqual(['r0', true]);
    await settled(40);
    expect([source.length(), source.totalPending()]).toEqual([1000, false]);

    ranges.next({ start: 400, end: 440 });
    await settled();
    expect([source.at(420)?.id, source.length(), source.totalPending()]).toEqual(['r420', 1000, false]);
    expect(counts).toBe(1);
    source.disconnect();
  });
});
