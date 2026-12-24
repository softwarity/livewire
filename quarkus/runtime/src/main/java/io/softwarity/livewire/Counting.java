package io.softwarity.livewire;

/**
 * What a {@link Source} (or a {@link SourceWithContext}) implements as well when its total can be
 * counted apart from reading its rows — SPEC §5.6: a {@code count(*)} over a big table, slower
 * than the page it is the length of.
 *
 * <p>A client that subscribes with {@code deferTotal} is then sent the rows as soon as
 * {@link #readRows} answers, and the total when {@link #count} does; {@code read} is not called
 * for it. A client that did not ask is answered by {@code read}, as before.
 *
 * <pre>{@code
 * public class MessagesSource implements Source<MessageQuery>, Counting<MessageQuery> {
 *     …
 *     public Window readRows(MessageQuery q) { return Window.of(rows(q)); }
 *     public String countKey(MessageQuery q) { return q.search(); }   // no offset, no limit
 *     public int count(MessageQuery q) { return count(q.search()); }
 * }
 * }</pre>
 *
 * @param <Q> the question the source answers
 */
public interface Counting<Q> {

    /**
     * {@code read} without counting: the rows, and the pivot if there is one. A total in it is
     * ignored. On a worker thread, so it may block.
     */
    Window readRows(Q query);

    /**
     * What two windows of one list share: {@code key} without the offset and the limit, nor
     * whatever else leaves the total alone (a sort). Everything that filters is in it, and so is
     * who is asking when {@code readQuery} took that from the opening request.
     */
    String countKey(Q query);

    /**
     * How long the whole list is, whatever window the query asks for. On a worker thread, so it
     * may block. A blocking call cannot be cancelled: one under way when its last watcher leaves
     * runs to its end, and its answer is kept for a window opened on the same list right after.
     * An exception publishes nothing, and the next change counts again.
     */
    int count(Q query);
}
