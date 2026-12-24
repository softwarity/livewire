import { signal } from '@angular/core';
import type { Signal } from '@angular/core';
import type { LiveRow, PatchFrame, UpdateFrame } from '@softwarity/livewire-protocol';

/** How a list reads frames whose total comes later - SPEC §5.6. */
export interface DeferredTotal {
  /**
   * The subscription asked `deferTotal`: a frame without `total` means it is
   * not counted yet, not that the list stops at the rows held.
   */
  deferTotal: boolean;
  /** Where in the whole list the rows start: they prove it is at least that long. */
  offset?: number;
  /** The length known before this subscription, kept until a total arrives. */
  length?: number;
}

/**
 * A list kept in step with what the server pushes.
 *
 * Snapshot then patches, applied and nothing more: what belongs in the list and
 * in what order is decided by the source's query, and a client that recomputed
 * either from its own idea of the filters would be a second implementation free
 * to disagree.
 */
export class LiveList<Row extends LiveRow> {
  private readonly held = signal<Row[]>([]);
  private readonly length = signal(0);
  private readonly marked = signal<number | null>(null);
  private readonly awaited = signal(false);

  /** The list as it stands. Ordered by the server, never re-sorted here. */
  readonly rows: Signal<Row[]> = this.held.asReadonly();

  /** What the list is a page of, for a paged topic. Its own length otherwise. */
  readonly total: Signal<number> = this.length.asReadonly();

  /**
   * An index in the whole list the server pointed at, if it pointed at one.
   *
   * Meaningless here on purpose: the library carries the number and the screen
   * decides what it means - a boundary, a cursor, the first unread row.
   */
  readonly pivot: Signal<number | null> = this.marked.asReadonly();

  /**
   * Whether `total` is only a floor, the real one being counted.
   *
   * Always false unless the total was deferred. What a screen checks before it
   * writes "1 200 messages".
   */
  readonly totalPending: Signal<boolean> = this.awaited.asReadonly();

  private sequence = 0;

  /** The last length worth keeping while a total is awaited. */
  private known: number;

  constructor(private readonly deferred: DeferredTotal | null = null) {
    this.known = deferred?.length ?? 0;
    // Before any frame too: a window that moves again meanwhile hands it on.
    this.length.set(this.known);
  }

  /**
   * Applies one frame. Answers false when the two sides have drifted, which is
   * the caller's cue to ask for the window again.
   */
  apply(update: UpdateFrame<Row>): boolean {
    if (update.type === 'error') {
      console.error(`Livewire subscription '${update.id}' refused: ${update.reason}`);
      return true;
    }
    if (update.type === 'snapshot') {
      this.sequence = update.sequence;
      this.held.set(update.rows);
      this.measure(update.total, update.rows.length);
      this.marked.set(update.pivot ?? null);
      return true;
    }
    // On one socket nothing is lost and nothing overtakes, so a gap means the
    // two sides disagree about what was sent. Asking again is cheap; carrying
    // on would show a list nobody can reproduce.
    if (update.sequence !== this.sequence + 1) {
      return false;
    }
    const rebuilt = this.rebuild(update);
    if (!rebuilt) {
      return false;
    }
    this.sequence = update.sequence;
    this.held.set(rebuilt);
    this.measure(update.total, rebuilt.length);
    this.marked.set(update.pivot ?? null);
    return true;
  }

  /** Forgets what it holds - a fresh subscription answers with a snapshot. */
  reset(): void {
    this.sequence = 0;
    this.held.set([]);
    this.length.set(0);
    this.marked.set(null);
    this.awaited.set(false);
    this.known = 0;
  }

  /** How long the list is, from what a frame says and how many rows are held. */
  private measure(total: number | undefined, rows: number): void {
    if (!this.deferred?.deferTotal) {
      this.length.set(total ?? rows);
      return;
    }
    this.known = total ?? this.known;
    this.awaited.set(total === undefined);
    // The rows in hand prove a length, and a total counted before they arrived
    // may be short of it. An empty window proves nothing, wherever it starts.
    const proven = rows > 0 ? (this.deferred.offset ?? 0) + rows : 0;
    this.length.set(Math.max(this.known, proven));
  }

  /** Null when the patch names a row neither side holds - the caller resyncs. */
  private rebuild(update: PatchFrame<Row>): Row[] | null {
    const byId = new Map(this.held().map((row) => [row.id, row]));
    for (const id of update.removed) {
      byId.delete(id);
    }
    for (const row of update.upserted) {
      byId.set(row.id, row);
    }
    const next: Row[] = [];
    for (const id of update.order) {
      const row = byId.get(id);
      if (!row) {
        return null;
      }
      next.push(row);
    }
    return next;
  }
}
