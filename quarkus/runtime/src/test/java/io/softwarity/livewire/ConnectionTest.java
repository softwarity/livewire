package io.softwarity.livewire;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import io.smallrye.mutiny.Multi;
import io.vertx.core.Future;
import io.vertx.core.Vertx;
import io.vertx.core.http.HttpServer;
import io.vertx.core.http.WebSocket;
import io.vertx.ext.web.Router;
import io.vertx.ext.web.RoutingContext;

/** The cap on a connection's subscriptions (SPEC §3.4) and their renewal (§3.5), over a socket. */
class ConnectionTest {

    private final Vertx vertx = Vertx.vertx();
    private final ObjectMapper json = new ObjectMapper();
    private final Gated gated = new Gated();
    private final List<Connection> connections = new CopyOnWriteArrayList<>();
    private final BlockingQueue<JsonNode> received = new LinkedBlockingQueue<>();
    private int cap;
    private Registry registry;
    private WebSocket client;

    /** Answers by what was granted, looked up when the query is read. */
    static final class Gated implements SourceWithContext<String> {

        volatile String right = "north";
        final List<String> asked = new CopyOnWriteArrayList<>();

        @Override
        public String readQuery(JsonNode raw, RoutingContext opening) {
            asked.add(opening.request().getParam("caller") + " " + raw);
            ((ObjectNode) raw).put("q", "changed by the source");
            if (right.isEmpty()) {
                throw new LivewireRefusal("not any more");
            }
            return right;
        }

        @Override
        public String key(String query) {
            if (query.equals("no key")) {
                throw new IllegalStateException("no key for that");
            }
            return query;
        }

        @Override
        public Multi<?> wake() {
            if (right.equals("no wake")) {
                throw new IllegalStateException("nothing to follow");
            }
            return Multi.createFrom().nothing();
        }

        @Override
        public Window read(String query) {
            return Window.of(List.of(Row.of(query, "v1")));
        }
    }

    /** What a connection asks of the server, without a container to find the sources. */
    private final class Server extends Livewire {

        @SuppressWarnings("rawtypes")
        private final Map<String, Source> sources = new HashMap<>(
                Map.of("gated", new Contextual<>(gated), "rows", new RegistryTest.Counted()));
        private final Frames frames = new Frames(ConnectionTest.this.json);

        @Override
        @SuppressWarnings("rawtypes")
        Source source(String topic) {
            return sources.get(topic);
        }

        @Override
        Registry registry() {
            return ConnectionTest.this.registry;
        }

        @Override
        Frames frames() {
            return frames;
        }

        @Override
        ObjectMapper json() {
            return ConnectionTest.this.json;
        }

        @Override
        int maxSubscriptions() {
            return cap;
        }
    }

    @BeforeEach
    void open() throws Exception {
        registry = new Registry(vertx, Duration.ofMillis(1));
        Server server = new Server();
        Router router = Router.router(vertx);
        router.route("/ws").handler(context -> context.request().toWebSocket().onSuccess(socket -> connections
                .add(new Connection(server, socket, vertx.getOrCreateContext(), context))));
        HttpServer listening = done(vertx.createHttpServer().requestHandler(router).listen(0, "127.0.0.1"));
        client = done(vertx.createWebSocketClient().connect(listening.actualPort(), "127.0.0.1", "/ws?caller=alice"));
        client.textMessageHandler(text -> {
            try {
                received.add(json.readTree(text).get("data"));
            } catch (Exception unreadable) {
                throw new IllegalStateException(unreadable);
            }
        });
    }

    @AfterEach
    void close() throws Exception {
        done(vertx.close());
    }

    private static <T> T done(Future<T> future) throws Exception {
        return future.toCompletionStage().toCompletableFuture().get(5, TimeUnit.SECONDS);
    }

    private void subscribe(String id, String topic) {
        client.writeTextMessage("{\"event\":\"subscribe\",\"data\":{\"id\":\"" + id + "\",\"topic\":\"" + topic
                + "\",\"query\":{\"q\":\"x\"}}}");
    }

    private void unsubscribe(String id) {
        client.writeTextMessage("{\"event\":\"unsubscribe\",\"data\":{\"id\":\"" + id + "\"}}");
    }

    /** The next frame, whole. */
    private JsonNode next() throws Exception {
        JsonNode frame = received.poll(5, TimeUnit.SECONDS);
        assertNotNull(frame, "a frame was expected");
        return frame;
    }

    /** The next frame, as "id type". */
    private String said() throws Exception {
        JsonNode frame = next();
        return frame.get("id").asText() + " " + frame.get("type").asText();
    }

    private void nothing() throws Exception {
        assertNull(received.poll(100, TimeUnit.MILLISECONDS));
    }

    private void renew(String topic) {
        connections.forEach(connection -> connection.renew(topic));
    }

    @Test
    void thereIsNoCapUnlessToldTo() throws Exception {
        for (int index = 0; index < 50; index++) {
            subscribe("s-" + index, "rows");
            assertEquals("s-" + index + " snapshot", said());
        }
    }

    @Test
    void oneSubscriptionTooManyIsRefusedAlone() throws Exception {
        cap = 1;
        subscribe("a", "rows");
        assertEquals("a snapshot", said());
        subscribe("b", "gated");
        JsonNode refused = next();
        assertEquals("b", refused.get("id").asText());
        assertEquals("Too many subscriptions on this connection: 1 at most", refused.get("reason").asText());
        assertEquals(1, registry.size());

        // Moving is not one more, and a closed one leaves its place.
        subscribe("a", "rows");
        assertEquals("a snapshot", said());
        unsubscribe("a");
        subscribe("b", "gated");
        assertEquals("b snapshot", said());
    }

    @Test
    void aRenewalAsksTheSourceAgainAndStartsTheSequenceOver() throws Exception {
        subscribe("g", "gated");
        assertEquals("north", next().get("rows").get(0).get("id").asText());

        gated.right = "south";
        renew(null);
        JsonNode frame = next();
        assertEquals("snapshot", frame.get("type").asText());
        assertEquals(1, frame.get("sequence").asInt());
        assertEquals("south", frame.get("rows").get(0).get("id").asText());
        assertEquals(List.of("alice {\"q\":\"x\"}", "alice {\"q\":\"x\"}"), gated.asked);
        assertEquals(1, registry.size());
        nothing();
    }

    @Test
    void aQueryRefusedAtARenewalClosesThatSubscriptionAlone() throws Exception {
        subscribe("r", "rows");
        assertEquals("r snapshot", said());

        // Refused by the query, then by what is asked of the source after it.
        for (String right : List.of("", "no key", "no wake")) {
            gated.right = "north";
            subscribe("g", "gated");
            assertEquals("g snapshot", said());

            gated.right = right;
            renew(null);
            List<String> answers = new ArrayList<>(List.of(said(), said()));
            answers.sort(null);
            assertEquals(List.of("g error", "r snapshot"), answers);
            assertEquals(1, registry.size());

            // Closed, not waiting for its right to come back.
            gated.right = "north";
            renew("gated");
            nothing();
        }
    }

    @Test
    void oneTopicIsRenewedWhenToldWhich() throws Exception {
        subscribe("g", "gated");
        assertEquals("g snapshot", said());
        subscribe("r", "rows");
        assertEquals("r snapshot", said());

        renew("gated");
        assertEquals("g snapshot", said());
        nothing();
    }
}
