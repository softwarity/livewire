package io.softwarity.livewire;

import java.time.Duration;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import org.jboss.logging.Logger;

import io.smallrye.mutiny.Multi;
import io.smallrye.mutiny.subscription.Cancellable;
import io.vertx.core.Vertx;

/**
 * The reads the sources share: whoever asks the same question watches one window.
 *
 * Two watchers of the same key share one read; a late one is handed what the window already
 * holds. A burst of wakes becomes one read, a read that changed nothing publishes nothing, and
 * when the last watcher leaves the read stops and the entry is dropped — otherwise the map is a
 * leak the size of every filter ever typed.
 *
 * Plain Java over Vert.x, so that it can be checked without an application around it.
 */
final class Registry {

    /**
     * How long a burst of changes gathers before a window is read again. Long enough to turn a
     * salvo into one read, short enough that nobody notices the wait.
     */
    static final Duration COALESCE_DEFAULT = Duration.ofMillis(300);

    /**
     * How long a total outlives its last watcher. A client that scrolls closes one window before
     * it opens the next, and must not have the list counted again for it.
     */
    static final Duration COUNT_LINGER = Duration.ofSeconds(30);

    private static final Logger LOG = Logger.getLogger(Registry.class);

    private final Vertx vertx;
    private final long coalesce;
    private final long linger;
    private final Map<String, Shared> windows = new HashMap<>();
    private final Map<String, Total> totals = new HashMap<>();

    Registry(Vertx vertx, Duration coalesce) {
        this(vertx, coalesce, COUNT_LINGER);
    }

    Registry(Vertx vertx, Duration coalesce, Duration linger) {
        this.vertx = vertx;
        this.coalesce = Math.max(1, coalesce.toMillis());
        this.linger = Math.max(1, linger.toMillis());
    }

    /**
     * Watches the window a question answers: {@code watcher} receives it now if it is already
     * known, then every time it moves. Answers how to stop watching.
     */
    @SuppressWarnings("rawtypes")
    Runnable watch(String topic, Source source, Object query, Consumer<Window> watcher) {
        return watch(topic, source, query, false, watcher);
    }

    /** The same, the total coming after the rows when that is asked for and the source can. */
    @SuppressWarnings({ "rawtypes", "unchecked" })
    Runnable watch(String topic, Source source, Object query, boolean deferTotal, Consumer<Window> watcher) {
        Counting counting = deferTotal && Contextual.unwrapped(source) instanceof Counting<?> able ? able : null;
        // Two reads of one question when some watchers defer and others do not: they are not
        // sent the same windows.
        String key = topic + (counting == null ? '\u0000' : '\u0001') + source.key(query);
        String countKey = counting == null ? null : topic + '\u0000' + counting.countKey(query);
        Shared shared;
        Total started = null;
        long id;
        boolean fresh = false;
        synchronized (this) {
            shared = windows.get(key);
            if (shared == null) {
                shared = new Shared(key, source, query);
                shared.counting = counting;
                windows.put(key, shared);
                if (counting != null) {
                    Total total = totals.get(countKey);
                    if (total == null) {
                        total = started = new Total(countKey, source, counting, query);
                        totals.put(countKey, total);
                    }
                    follow(total, shared);
                }
                fresh = true;
            }
            id = shared.next++;
            shared.watchers.put(id, watcher);
            // What the window already holds, so a late watcher is not left waiting for the next
            // change to see anything at all. Under the lock a publication takes: it cannot be
            // handed this window after a newer one.
            if (!fresh && shared.last != null) {
                watcher.accept(shared.last);
            }
        }
        Shared watched = shared;
        try {
            if (started != null) {
                start(started);
            }
            if (fresh) {
                start(shared);
            }
        } catch (RuntimeException failed) {
            // The source's wake threw: nothing would ever leave this read otherwise.
            leave(watched, id);
            throw failed;
        }
        return () -> leave(watched, id);
    }

    /** How many distinct questions are being watched: what the tests check the cleanup by. */
    synchronized int size() {
        return windows.size();
    }

    /** How many totals are held: what the tests check the cleanup by. */
    synchronized int counts() {
        return totals.size();
    }

    private void leave(Shared shared, long id) {
        synchronized (this) {
            shared.watchers.remove(id);
            if (!shared.watchers.isEmpty()) {
                return;
            }
            windows.remove(shared.key, shared);
            if (shared.total != null) {
                unfollow(shared.total, shared);
            }
        }
        synchronized (shared) {
            shared.stopped = true;
            if (shared.timer >= 0) {
                vertx.cancelTimer(shared.timer);
                shared.timer = -1;
            }
        }
        if (shared.wake != null) {
            shared.wake.cancel();
        }
    }

    private void start(Shared shared) {
        read(shared);
        Multi<?> wake = shared.source.wake();
        shared.wake = wake.subscribe().with(
                woken -> gather(shared),
                failure -> LOG.warnf(failure, "livewire: the wake of %s failed, it reads no more", shared.key));
    }

    /** A wake: read once the burst it starts has gathered, however many follow it. */
    private void gather(Shared shared) {
        synchronized (shared) {
            if (shared.stopped || shared.timer >= 0) {
                return;
            }
            shared.timer = vertx.setTimer(coalesce, timer -> {
                synchronized (shared) {
                    shared.timer = -1;
                }
                read(shared);
            });
        }
    }

    /** Reads on a worker, one at a time per window; a wake during a read reads again after it. */
    @SuppressWarnings("unchecked")
    private void read(Shared shared) {
        synchronized (shared) {
            if (shared.stopped) {
                return;
            }
            if (shared.reading) {
                shared.again = true;
                return;
            }
            shared.reading = true;
        }
        vertx.<Window>executeBlocking(() -> shared.counting == null ? shared.source.read(shared.query)
                : shared.counting.readRows(shared.query), false).onComplete(done -> {
            if (done.succeeded() && done.result() != null) {
                if (shared.counting == null) {
                    publish(shared, done.result());
                } else {
                    publishRows(shared, done.result());
                }
            } else if (done.failed()) {
                // A read that failed is not a window that emptied: saying nothing leaves the
                // screen on what it had, the truthful answer until the next read succeeds.
                LOG.warnf(done.cause(), "livewire: a read of %s failed", shared.key);
            }
            boolean again;
            synchronized (shared) {
                shared.reading = false;
                again = shared.again;
                shared.again = false;
            }
            if (again) {
                gather(shared);
            }
        });
    }

    /** Publishes the rows just read, with the total as last known (SPEC §5.6). */
    private synchronized void publishRows(Shared shared, Window rows) {
        shared.rows = rows;
        publish(shared, new Window(rows.rows(), shared.total.value, rows.pivot()));
    }

    // ── The totals counted apart (SPEC §5.6). Their state is guarded by the registry itself.

    /** Called with the registry locked, and so is {@link #unfollow}. */
    private void follow(Total total, Shared shared) {
        if (total.lingering >= 0) {
            vertx.cancelTimer(total.lingering);
            total.lingering = -1;
        }
        total.followers.add(shared);
        shared.total = total;
    }

    private void unfollow(Total total, Shared shared) {
        total.followers.remove(shared);
        if (!total.followers.isEmpty() || total.stopped) {
            return;
        }
        boolean outdated = total.timer >= 0 || total.again;
        if (outdated || !total.fresh && !total.running) {
            forget(total);
            return;
        }
        // Known, or about to be: kept a while for the window a scroll opens next.
        total.lingering = vertx.setTimer(linger, timer -> {
            synchronized (this) {
                if (total.lingering == timer) {
                    forget(total);
                }
            }
        });
    }

    private void forget(Total total) {
        total.stopped = true;
        totals.remove(total.key, total);
        for (long timer : new long[] { total.timer, total.lingering }) {
            if (timer >= 0) {
                vertx.cancelTimer(timer);
            }
        }
        total.timer = total.lingering = -1;
        if (total.wake != null) {
            total.wake.cancel();
        }
    }

    private void start(Total total) {
        // The wake first, then the count: a change landing between the two counts again.
        Multi<?> wake = total.source.wake();
        Cancellable following = wake.subscribe().with(
                woken -> outdate(total),
                failure -> LOG.warnf(failure, "livewire: the wake of the total of %s failed, it counts no more", total.key));
        synchronized (this) {
            total.wake = following;
            if (total.stopped) {
                following.cancel();
                return;
            }
        }
        count(total);
    }

    /**
     * A change. Somebody follows the total: it is counted again once the burst has gathered.
     * Nobody does: it is dropped, since what it lingered for is being right without a count.
     */
    private synchronized void outdate(Total total) {
        if (total.stopped) {
            return;
        }
        if (total.followers.isEmpty()) {
            forget(total);
            return;
        }
        total.fresh = false;
        gather(total);
    }

    private void gather(Total total) {
        if (total.timer < 0) {
            total.timer = vertx.setTimer(coalesce, timer -> {
                synchronized (this) {
                    total.timer = -1;
                }
                count(total);
            });
        }
    }

    /** Counts on a worker, one at a time per list; a change during a count counts again after it. */
    @SuppressWarnings("unchecked")
    private void count(Total total) {
        synchronized (this) {
            if (total.stopped) {
                return;
            }
            if (total.running) {
                total.again = true;
                return;
            }
            total.running = true;
        }
        vertx.<Integer>executeBlocking(() -> total.counting.count(total.query), false).onComplete(done -> {
            synchronized (this) {
                total.running = false;
                if (total.stopped) {
                    return;
                }
                if (done.succeeded()) {
                    total.value = done.result();
                    total.fresh = total.timer < 0 && !total.again;
                    for (Shared shared : List.copyOf(total.followers)) {
                        if (shared.rows != null) {
                            publishRows(shared, shared.rows);
                        }
                    }
                } else {
                    // A count that failed says nothing: the screens keep the total they had.
                    LOG.warnf(done.cause(), "livewire: counting %s failed", total.key);
                }
                if (total.again) {
                    total.again = false;
                    gather(total);
                }
            }
        });
    }

    /** Publishes the window, unless it did not move (SPEC §5.3). */
    private void publish(Shared shared, Window next) {
        String signature = Frames.signatureOf(next);
        synchronized (this) {
            if (shared.last != null && signature.equals(shared.signature)) {
                return;
            }
            shared.last = next;
            shared.signature = signature;
            // A watcher only hands the window to its connection's thread: cheap enough to do here,
            // and in order with what a late watcher is handed in watch().
            for (Consumer<Window> watcher : List.copyOf(shared.watchers.values())) {
                watcher.accept(next);
            }
        }
    }

    /** One shared read, and everyone watching it. */
    private static final class Shared {

        final String key;
        @SuppressWarnings("rawtypes")
        final Source source;
        final Object query;
        final Map<Long, Consumer<Window>> watchers = new LinkedHashMap<>();
        long next;
        Window last;
        String signature;
        Cancellable wake;
        long timer = -1;
        boolean reading;
        boolean again;
        boolean stopped;
        /** Set when the total comes after the rows: how to read them alone, and what it shares. */
        @SuppressWarnings("rawtypes")
        Counting counting;
        Total total;
        /** The rows as last read, for when only the total moves. */
        Window rows;

        @SuppressWarnings("rawtypes")
        Shared(String key, Source source, Object query) {
            this.key = key;
            this.source = source;
            this.query = query;
        }
    }

    /** The length of one list, shared by every window of it that had its total deferred. */
    private static final class Total {

        final String key;
        @SuppressWarnings("rawtypes")
        final Source source;
        @SuppressWarnings("rawtypes")
        final Counting counting;
        final Object query;
        final Set<Shared> followers = new LinkedHashSet<>();
        Integer value;
        /** Whether nothing changed since it was counted. */
        boolean fresh;
        boolean running;
        boolean again;
        boolean stopped;
        long timer = -1;
        long lingering = -1;
        Cancellable wake;

        @SuppressWarnings("rawtypes")
        Total(String key, Source source, Counting counting, Object query) {
            this.key = key;
            this.source = source;
            this.counting = counting;
            this.query = query;
        }
    }
}
