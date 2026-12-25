package io.softwarity.livewire.conformance;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.event.Observes;
import jakarta.inject.Inject;

import com.fasterxml.jackson.databind.JsonNode;

import io.smallrye.mutiny.Multi;
import io.smallrye.mutiny.operators.multi.processors.BroadcastProcessor;
import io.softwarity.livewire.Counting;
import io.softwarity.livewire.LiveCommand;
import io.softwarity.livewire.LiveCommands;
import io.softwarity.livewire.LiveTopic;
import io.softwarity.livewire.Livewire;
import io.softwarity.livewire.LivewireRefusal;
import io.softwarity.livewire.Queries;
import io.softwarity.livewire.Row;
import io.softwarity.livewire.Source;
import io.softwarity.livewire.SourceWithContext;
import io.softwarity.livewire.Window;
import io.vertx.ext.web.Router;
import io.vertx.ext.web.RoutingContext;

/**
 * What the shared scenarios expect, and nothing else — the twin of go/cmd/conformance.
 *
 * <ul>
 * <li>{@code rows}: a list whose newest row arrives at the top;</li>
 * <li>{@code still}: a window that never changes;</li>
 * <li>{@code mine}: one row, who opened the socket ({@code ?caller=} of its URL);</li>
 * <li>{@code counted}: a paged list, counted apart from reading it, and slower;</li>
 * <li>{@code granted}: one row, what the caller was last granted;</li>
 * <li>commands {@code touch} (an arrival) and {@code announce} (a notification);</li>
 * <li>commands {@code grant} (what {@code granted} answers) and {@code renew};</li>
 * <li>four subscriptions at most on one connection (application.properties);</li>
 * <li>{@code POST /touch}: an arrival, outside the socket.</li>
 * </ul>
 */
public class Fixture {

    /**
     * The data the two sources read, and what wakes them. Reached through methods only: the
     * sources hold a client proxy, and a field read through it is the proxy's own field.
     */
    @ApplicationScoped
    public static class Feed {

        private final AtomicInteger arrivals = new AtomicInteger();
        private final BroadcastProcessor<Integer> changes = BroadcastProcessor.create();

        void touch() {
            changes.onNext(arrivals.incrementAndGet());
        }

        int arrivals() {
            return arrivals.get();
        }

        Multi<Integer> changes() {
            return changes;
        }

        void routes(@Observes Router router) {
            router.post("/touch").handler(context -> {
                touch();
                context.response().setStatusCode(204).end();
            });
        }
    }

    @LiveTopic("rows")
    @ApplicationScoped
    public static class Rows implements Source<String> {

        @Inject
        Feed feed;

        @Override
        public String readQuery(JsonNode raw) {
            return "";
        }

        @Override
        public String key(String query) {
            return "";
        }

        @Override
        public Multi<?> wake() {
            return feed.changes();
        }

        /**
         * Newest first, so an arrival pushes the others down without changing them — which is
         * what checks that a row that only moved is not re-sent.
         */
        @Override
        public Window read(String query) {
            int arrivals = feed.arrivals();
            List<Row> rows = new ArrayList<>();
            for (int index = arrivals; index > 0; index--) {
                rows.add(Row.of("new-" + index, "v1"));
            }
            rows.add(Row.of("r1", "v1"));
            rows.add(Row.of("r2", "v1"));
            return Window.page(rows, arrivals + 2);
        }
    }

    @LiveTopic("still")
    @ApplicationScoped
    public static class Still implements Source<String> {

        @Inject
        Feed feed;

        @Override
        public String readQuery(JsonNode raw) {
            return "";
        }

        @Override
        public String key(String query) {
            return "";
        }

        @Override
        public Multi<?> wake() {
            return feed.changes();
        }

        @Override
        public Window read(String query) {
            return Window.page(List.of(Row.of("always", "v1")), 1);
        }
    }

    /** Who opened the socket, whatever the query claims — SPEC §5.5. */
    @LiveTopic("mine")
    @ApplicationScoped
    public static class Mine implements SourceWithContext<String> {

        @Inject
        Feed feed;

        @Override
        public String readQuery(JsonNode raw, RoutingContext opening) {
            String caller = opening.request().getParam("caller");
            return caller == null || caller.isBlank() ? "anonymous" : caller;
        }

        @Override
        public String key(String caller) {
            return caller;
        }

        @Override
        public Multi<?> wake() {
            return feed.changes();
        }

        @Override
        public Window read(String caller) {
            return Window.page(List.of(Row.of(caller, "v1")), 1);
        }
    }

    /** What each caller was granted. Through methods only, as {@link Feed}. */
    @ApplicationScoped
    public static class Rights {

        private final Map<String, String> granted = new ConcurrentHashMap<>();

        void grant(String caller, String right) {
            granted.put(caller, right);
        }

        String of(String caller) {
            return caller == null ? "nothing" : granted.getOrDefault(caller, "nothing");
        }
    }

    /** What the caller may see, looked up when the query is read — SPEC §3.5. */
    @LiveTopic("granted")
    @ApplicationScoped
    public static class Granted implements SourceWithContext<String> {

        @Inject
        Feed feed;

        @Inject
        Rights rights;

        @Override
        public String readQuery(JsonNode raw, RoutingContext opening) {
            String right = rights.of(opening.request().getParam("caller"));
            if (right.isEmpty()) {
                throw new LivewireRefusal("nothing is granted to you any more");
            }
            return right;
        }

        @Override
        public String key(String right) {
            return right;
        }

        @Override
        public Multi<?> wake() {
            return feed.changes();
        }

        @Override
        public Window read(String right) {
            return Window.page(List.of(Row.of(right, "v1")), 1);
        }
    }

    public record Page(String list, int offset, int limit) {
    }

    /** {@code rows} over a longer list, paged, whose total takes its time — SPEC §5.6. */
    @LiveTopic("counted")
    @ApplicationScoped
    public static class Counted implements Source<Page>, Counting<Page> {

        @Inject
        Feed feed;

        @Override
        public Page readQuery(JsonNode raw) {
            return new Page(Queries.text(raw, "list"), Queries.whole(raw, "offset", 0),
                    Queries.limitOf(raw, "limit", 50));
        }

        @Override
        public String key(Page page) {
            return page.toString();
        }

        @Override
        public String countKey(Page page) {
            return String.valueOf(page.list());
        }

        @Override
        public Multi<?> wake() {
            return feed.changes();
        }

        @Override
        public Window read(Page page) {
            return Window.page(readRows(page).rows(), feed.arrivals() + 5);
        }

        @Override
        public Window readRows(Page page) {
            List<Row> rows = new ArrayList<>();
            for (int index = feed.arrivals(); index > 0; index--) {
                rows.add(Row.of("new-" + index, "v1"));
            }
            for (int index = 1; index <= 5; index++) {
                rows.add(Row.of("r" + index, "v1"));
            }
            return Window.of(rows.stream().skip(page.offset()).limit(page.limit()).toList());
        }

        @Override
        public int count(Page page) {
            try {
                Thread.sleep(100);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            return feed.arrivals() + 5;
        }
    }

    /** What a level 2 server must expose for the suite — SPEC §6. */
    @ApplicationScoped
    public static class Commands implements LiveCommands {

        @Inject
        Feed feed;

        @Inject
        Rights rights;

        @Inject
        Livewire livewire;

        @LiveCommand("touch")
        public void touch() {
            feed.touch();
        }

        @LiveCommand("announce")
        public void announce() {
            livewire.notify("announcements", Map.of("said", "something happened"));
        }

        @LiveCommand("grant")
        public void grant(JsonNode payload) {
            rights.grant(payload.path("caller").asText(), payload.path("right").asText());
        }

        @LiveCommand("renew")
        public void renew(JsonNode payload) {
            livewire.renew(payload == null ? null : payload.path("topic").asText(null));
        }
    }
}
