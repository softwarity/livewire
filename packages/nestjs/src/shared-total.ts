import { Subscription } from 'rxjs';
import { take } from 'rxjs/operators';
import type { Observable } from 'rxjs';

/**
 * How long a total outlives its last follower.
 *
 * A client that scrolls closes one window before it opens the next, and must
 * not have the list counted again for it.
 */
export const COUNT_LINGER_MS = 30_000;

/**
 * The length of one list, for every window of it that had its total deferred -
 * SPEC §5.6.
 *
 * Counts when it is first followed, then after each wake. One count at a time: a
 * wake during a count counts again after it rather than starting it over, or a
 * busy feed would never let a slow count finish.
 */
export class SharedTotal {
  private readonly followers = new Set<(total: number | undefined) => void>();
  private value: number | undefined;

  /** Whether nothing changed since the total was counted. */
  private fresh = false;
  private again = false;
  private stopped = false;

  private waking: Subscription | null = null;
  private counting: Subscription | null = null;
  private lingering: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly wake: () => Observable<unknown>,
    private readonly count: () => Observable<number>,
    private readonly forgotten: () => void,
    private readonly failed: (error: unknown) => void,
  ) {}

  /** Told the total as it stands, then each time it moves. Answers how to stop. */
  follow(follower: (total: number | undefined) => void): () => void {
    if (this.lingering !== null) {
      clearTimeout(this.lingering);
      this.lingering = null;
    }
    follower(this.value);
    this.followers.add(follower);
    if (!this.waking) {
      this.start();
    }
    return () => this.leave(follower);
  }

  private start(): void {
    // A `wake` emits when it is subscribed to, and that is the first count, as
    // it is a window's first read.
    this.waking = new Subscription();
    this.waking.add(
      this.wake().subscribe({
        next: () => this.woken(),
        error: (error: unknown) => this.failed(error),
      }),
    );
  }

  private woken(): void {
    if (this.followers.size === 0) {
      // Lingering is only right while nothing changed.
      this.forget();
      return;
    }
    this.fresh = false;
    if (this.counting) {
      this.again = true;
      return;
    }
    this.read();
  }

  private read(): void {
    const counting = new Subscription();
    this.counting = counting;
    let next: number | undefined;
    counting.add(
      this.count().pipe(take(1)).subscribe({
        next: (value) => (next = value),
        error: (error: unknown) => {
          // A count that failed says nothing: the screens keep the total they had.
          this.failed(error);
          this.landed(undefined);
        },
        complete: () => this.landed(next),
      }),
    );
  }

  private landed(value: number | undefined): void {
    this.counting = null;
    if (this.stopped) {
      return;
    }
    const again = this.again;
    this.again = false;
    if (value !== undefined) {
      this.fresh = !again;
      if (value !== this.value) {
        this.value = value;
        for (const follower of [...this.followers]) {
          follower(value);
        }
      }
    }
    if (again) {
      this.read();
    }
  }

  private leave(follower: (total: number | undefined) => void): void {
    this.followers.delete(follower);
    if (this.followers.size > 0 || this.stopped) {
      return;
    }
    if (!this.fresh) {
      // Not counted yet, or out of date: nobody waits for the answer.
      this.forget();
      return;
    }
    this.lingering = setTimeout(() => this.forget(), COUNT_LINGER_MS);
    // Never what keeps a process alive.
    this.lingering.unref?.();
  }

  private forget(): void {
    this.stopped = true;
    if (this.lingering !== null) {
      clearTimeout(this.lingering);
      this.lingering = null;
    }
    this.waking?.unsubscribe();
    this.counting?.unsubscribe();
    this.forgotten();
  }
}
