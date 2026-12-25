//! Sockets into subscriptions, on any transport that carries text frames.

use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll};

use futures_util::{FutureExt, Stream, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use crate::Error;
use crate::opening::Opening;
use crate::patch::{patch_of, signature_of, snapshot_of};
use crate::protocol::{
    ACK_EVENT, AckFrame, COMMAND_EVENT, ErrorFrame, NOT_AUTHORISED, NOTIFY_EVENT, NotifyFrame,
    SUBSCRIBE_EVENT, UNSUBSCRIBE_EVENT, UPDATE_EVENT, Window, text_of,
};
use crate::window::{Refused, Registry, Watching, lock};

/// How many frames may wait for a slow socket before the subscriptions of that
/// socket wait too. A subscription that waits skips the windows superseded
/// meanwhile, and its next patch is computed against what it really sent.
const OUTBOX_CAPACITY: usize = 64;

/// Decides from the upgrade request alone whether the socket may be used.
type Authorize = Box<dyn Fn(&Opening) -> Result<(), String> + Send + Sync>;

/// How a server is configured.
#[derive(Default)]
pub struct Options {
    authorize: Option<Authorize>,
    max_subscriptions: usize,
}

impl Options {
    /// Who may use the socket at all — SPEC §1.
    ///
    /// The only place the library touches the application's idea of identity.
    /// `Err(reason)` refuses: the client is sent an `error` frame with id
    /// `connection` and that reason, then the socket is closed with 1008. The
    /// reason is said on the socket and not only in a close code: a refusal
    /// arriving as a bare disconnection is indistinguishable from a network
    /// fault.
    ///
    /// Without it every upgrade is accepted, which is right behind a gateway
    /// that has already authenticated and wrong on the open internet.
    pub fn authorize(
        mut self,
        authorize: impl Fn(&Opening) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        self.authorize = Some(Box::new(authorize));
        self
    }

    /// How many subscriptions one connection may hold open — SPEC §3.4.
    /// Without it, or with 0, there is no limit.
    ///
    /// One too many is answered by an `error` under its id; the socket and its
    /// other subscriptions are left alone. Per connection: a user has one per
    /// tab, so count what one tab of yours opens.
    pub fn max_subscriptions_per_connection(mut self, limit: usize) -> Self {
        self.max_subscriptions = limit;
        self
    }
}

/// What to do on the socket: write a text frame, or close it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outgoing {
    /// A text frame, one JSON envelope.
    Text(String),
    /// Close the socket with this code and reason. Nothing follows it.
    Close { code: u16, reason: String },
}

/// What the server has to say on one socket, in order.
///
/// Ends after an [`Outgoing::Close`], or once the [`Connection`] is dropped
/// and what it had queued is drained.
pub struct Outbox(mpsc::Receiver<Outgoing>);

impl Outbox {
    /// The next thing to do on the socket. Cancel-safe: a `select!` may drop
    /// this future without losing a frame.
    pub async fn next(&mut self) -> Option<Outgoing> {
        self.0.recv().await
    }
}

impl Stream for Outbox {
    type Item = Outgoing;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Outgoing>> {
        self.0.poll_recv(context)
    }
}

/// The writing half of a socket that carries text frames: what [`serve`]
/// needs of a transport besides the stream of frames it reads.
pub trait TextSink: Send {
    /// Writes one text frame. An `Err` ends the connection.
    fn send(&mut self, text: String) -> impl Future<Output = Result<(), Error>> + Send;

    /// Closes the socket with this code and reason. Nothing is written after.
    fn close(&mut self, code: u16, reason: String) -> impl Future<Output = ()> + Send;
}

struct ServerInner {
    registry: Registry,
    authorize: Option<Authorize>,
    max_subscriptions: usize,
    /// Every open connection, so a notification and a renewal reach all of
    /// them — SPEC §6.2, §3.5. Weak: it is the socket that keeps one alive.
    listeners: Mutex<HashMap<u64, Weak<ConnectionInner>>>,
    next: AtomicU64,
}

/// One endpoint: every subscription of every client passes through it.
///
/// It owns no socket. A transport calls [`open`](Server::open) with the
/// upgrade request, feeds the [`Connection`] the text frames it reads, and
/// writes what the [`Outbox`] gives; [`serve`] does exactly that over a
/// `Stream` of text and a [`TextSink`]. Cheap to clone: clones are one server.
#[derive(Clone)]
pub struct Server {
    inner: Arc<ServerInner>,
}

impl Server {
    pub fn new(registry: Registry, options: Options) -> Self {
        Server {
            inner: Arc::new(ServerInner {
                registry,
                authorize: options.authorize,
                max_subscriptions: options.max_subscriptions,
                listeners: Mutex::default(),
                next: AtomicU64::new(0),
            }),
        }
    }

    /// The registry this server publishes.
    pub fn registry(&self) -> &Registry {
        &self.inner.registry
    }

    /// A socket was opened by this upgrade request.
    ///
    /// If [`Options::authorize`] refuses it, the outbox holds the refusal — an
    /// `error` frame with id `connection`, then a close with code 1008, in that
    /// order (SPEC §1) — and the connection ignores whatever it is fed.
    ///
    /// Drop the [`Connection`] when the socket closes: every subscription on
    /// it closes with it.
    pub fn open(&self, opening: Opening) -> (Connection, Outbox) {
        let (outbox, receiver) = mpsc::channel(OUTBOX_CAPACITY);

        if let Some(authorize) = &self.inner.authorize
            && let Err(reason) = authorize(&opening)
        {
            tracing::warn!(%reason, "socket refused");
            // The frame first, then the close: a proxy that drops the close
            // code would otherwise leave the client nothing to explain itself.
            let _ = outbox.try_send(Outgoing::Text(text_of(
                UPDATE_EVENT,
                ErrorFrame::new("connection", &reason),
            )));
            let _ = outbox.try_send(Outgoing::Close {
                code: NOT_AUTHORISED,
                reason: "Not authorised".to_owned(),
            });
            return (Connection { inner: None }, Outbox(receiver));
        }

        let number = self.inner.next.fetch_add(1, Ordering::Relaxed);
        let inner = Arc::new(ConnectionInner {
            server: self.clone(),
            number,
            opening: Arc::new(opening),
            outbox,
            changing: Mutex::default(),
            subscriptions: Mutex::default(),
            generation: AtomicU64::new(0),
        });
        lock(&self.inner.listeners).insert(number, Arc::downgrade(&inner));
        (Connection { inner: Some(inner) }, Outbox(receiver))
    }

    /// Tells every open connection that something happened — SPEC §6.2.
    ///
    /// An event, not a window: nothing here is applied to a list, and a client
    /// that does not know the topic ignores it. A socket whose outbox is full
    /// misses it, as a reader arriving late would.
    pub fn notify(&self, topic: &str, payload: Option<Value>) {
        let text = text_of(
            NOTIFY_EVENT,
            NotifyFrame {
                topic,
                payload: payload.as_ref(),
            },
        );
        for connection in self.connections() {
            let sent = connection.outbox.try_send(Outgoing::Text(text.clone()));
            if sent.is_err() {
                tracing::warn!(topic, connection = connection.number, "could not notify");
            }
        }
    }

    /// Reads every open subscription again as if it had just been opened —
    /// SPEC §3.5.
    ///
    /// For when what a caller may see has changed, rather than the rows: each
    /// source is asked `read_query` again, with the request that opened the
    /// socket, and the client gets a fresh snapshot. A query it now refuses
    /// closes that subscription, with an error. Call it once the new rights
    /// can be read.
    ///
    /// What `read_query` looks up has to be in the query and in its key: a
    /// source that only looks it up in `read` may be answered by a shared
    /// read. The request itself is as old as the socket, and so are the roles
    /// of its token.
    ///
    /// Every query was read again once it returns. Like
    /// [`Connection::receive`], it must be called inside a Tokio runtime; and
    /// never from a `read_query`.
    pub fn renew(&self) {
        for connection in self.connections() {
            connection.renew(None);
        }
    }

    /// [`renew`](Server::renew), for the subscriptions of one topic.
    pub fn renew_topic(&self, topic: &str) {
        for connection in self.connections() {
            connection.renew(Some(topic));
        }
    }

    /// The open connections. Collected, so that nothing runs under the lock.
    fn connections(&self) -> Vec<Arc<ConnectionInner>> {
        lock(&self.inner.listeners)
            .values()
            .filter_map(Weak::upgrade)
            .collect()
    }
}

/// What a `subscribe` asked for, as it was received: a renewal reads it again.
struct Asked {
    topic: String,
    query: Value,
    defer_total: bool,
}

/// One subscription: what it asked for, which generation of its id it is, and
/// the task that publishes it.
struct Subscription {
    asked: Arc<Asked>,
    generation: u64,
    task: AbortHandle,
}

struct ConnectionInner {
    server: Server,
    number: u64,
    /// Who is asking, for every subscription of this socket — SPEC §5.5.
    opening: Arc<Opening>,
    outbox: mpsc::Sender<Outgoing>,
    /// Held while the subscriptions change, from reading a query to opening
    /// what it asks for. A renewal then waits for a subscribe that read its
    /// query just before, and renews it too — SPEC §3.5. `subscriptions` has a
    /// lock of its own, never held while a source is asked anything.
    changing: Mutex<()>,
    subscriptions: Mutex<HashMap<String, Subscription>>,
    generation: AtomicU64,
}

/// One socket and the subscriptions open on it.
///
/// Feed it every text frame the socket reads, with [`receive`](Connection::receive);
/// drop it when the socket closes.
pub struct Connection {
    /// `None` for a refused socket: it ignores everything.
    inner: Option<Arc<ConnectionInner>>,
}

#[derive(Deserialize)]
struct Envelope {
    event: String,
    data: Value,
}

impl Connection {
    /// Whether the socket was refused (SPEC §1).
    pub fn is_refused(&self) -> bool {
        self.inner.is_none()
    }

    /// The request that opened the socket. `None` for a refused one.
    pub fn opening(&self) -> Option<&Opening> {
        self.inner.as_deref().map(|inner| &*inner.opening)
    }

    /// One text frame the socket read.
    ///
    /// Never waits: what it answers goes to the outbox. Must be called inside
    /// a Tokio runtime, which runs the reads, the subscriptions and the
    /// commands it starts.
    pub fn receive(&self, text: &str) {
        let Some(inner) = &self.inner else {
            return;
        };
        let Ok(envelope) = serde_json::from_str::<Envelope>(text) else {
            // Unreadable: ignored, and the socket stays up (SPEC §2).
            return;
        };
        if !envelope.data.is_object() {
            return;
        }
        match envelope.event.as_str() {
            SUBSCRIBE_EVENT => inner.on_subscribe(&envelope.data),
            UNSUBSCRIBE_EVENT => inner.on_unsubscribe(&envelope.data),
            COMMAND_EVENT => inner.on_command(envelope.data),
            _ => {}
        }
    }
}

impl Drop for Connection {
    /// The socket closed: every subscription on it closes.
    fn drop(&mut self) {
        if let Some(inner) = &self.inner {
            lock(&inner.server.inner.listeners).remove(&inner.number);
            // After a renewal under way, which finds nothing open afterwards.
            let _changing = lock(&inner.changing);
            let closing: Vec<Subscription> = lock(&inner.subscriptions)
                .drain()
                .map(|(_, subscription)| subscription)
                .collect();
            for subscription in closing {
                subscription.task.abort();
            }
        }
    }
}

/// A frame's id: a non-empty string, or nothing to answer under (SPEC §2.1).
fn id_of(data: &Value) -> Option<&str> {
    data.get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

impl ConnectionInner {
    fn on_subscribe(self: &Arc<Self>, data: &Value) {
        let Some(id) = id_of(data) else {
            // No id, nothing to answer under: ignored in silence.
            return;
        };
        let topic = data
            .get("topic")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let asked = Arc::new(Asked {
            topic: topic.to_owned(),
            query: data.get("query").cloned().unwrap_or(Value::Null),
            // Only `true` asks for the rows without waiting for the total
            // (§5.6).
            defer_total: data.get("deferTotal") == Some(&Value::Bool(true)),
        });

        let _changing = lock(&self.changing);
        let limit = self.server.inner.max_subscriptions;
        // One more, not one that moves: an open id keeps its place (§3.4).
        let full = limit > 0 && {
            let subscriptions = lock(&self.subscriptions);
            subscriptions.len() >= limit && !subscriptions.contains_key(id)
        };
        if full {
            self.refuse(
                id,
                &format!("Too many subscriptions on this connection: {limit} at most"),
            );
        } else if let Err(reason) = self.start(id, asked) {
            self.refuse(id, &reason);
        }
    }

    /// Reads the open subscriptions again, or those of a topic, as if they had
    /// just been opened — SPEC §3.5.
    fn renew(self: &Arc<Self>, topic: Option<&str>) {
        let _changing = lock(&self.changing);
        let open: Vec<(String, Arc<Asked>)> = lock(&self.subscriptions)
            .iter()
            .filter(|(_, open)| topic.is_none_or(|topic| open.asked.topic == topic))
            .map(|(id, open)| (id.clone(), Arc::clone(&open.asked)))
            .collect();
        for (id, asked) in open {
            // Its query was fine once, but a lookup that panics now must not
            // leave the other subscriptions on what they had.
            let started = std::panic::catch_unwind(AssertUnwindSafe(|| self.start(&id, asked)))
                .unwrap_or_else(|_| Err("the query could not be read".to_owned()));
            if let Err(reason) = started {
                self.close(&id);
                self.refuse(&id, &reason);
            }
        }
    }

    fn refuse(&self, id: &str, reason: &str) {
        self.post(text_of(UPDATE_EVENT, ErrorFrame::new(id, reason)));
    }

    /// Starts what was asked in place of whatever is open under that id, or
    /// answers why not and leaves everything as it was. The caller holds
    /// `changing`.
    fn start(self: &Arc<Self>, id: &str, asked: Arc<Asked>) -> Result<(), String> {
        let watching = self
            .server
            .inner
            .registry
            .watch(&asked.topic, &asked.query, &self.opening, asked.defer_total)
            .map_err(|refused| match refused {
                Refused::NoTopic => format!("No topic '{}'", asked.topic),
                Refused::Query(reason) => reason,
            })?;

        // Replaces whatever was open under this id: the same id twice is a
        // window that moved, and two live windows feeding one list would
        // interleave their frames into it (SPEC §3.2). Under the lock, so the
        // new task cannot publish before it is the one the id names, and the
        // old one, checking under the same lock, never publishes again.
        let replaced = {
            let mut subscriptions = lock(&self.subscriptions);
            let generation = self.generation.fetch_add(1, Ordering::Relaxed);
            let task = tokio::spawn(publish(
                Arc::clone(self),
                id.to_owned(),
                generation,
                watching,
            ));
            subscriptions.insert(
                id.to_owned(),
                Subscription {
                    asked,
                    generation,
                    task: task.abort_handle(),
                },
            )
        };
        if let Some(replaced) = replaced {
            replaced.task.abort();
        }
        Ok(())
    }

    fn on_unsubscribe(&self, data: &Value) {
        let Some(id) = id_of(data) else {
            return;
        };
        let _changing = lock(&self.changing);
        // An unknown id is ignored; the other subscriptions are untouched.
        self.close(id);
    }

    /// Ends what is open under an id, if anything. The caller holds `changing`.
    fn close(&self, id: &str) {
        let closed = lock(&self.subscriptions).remove(id);
        if let Some(closed) = closed {
            closed.task.abort();
        }
    }

    /// Does what was asked and answers exactly one ack — SPEC §6.1.
    ///
    /// Whatever happens: done, refused, a name nothing handles, or a handler
    /// that panicked. A client that hears nothing back cannot tell a slow
    /// write from a lost frame.
    fn on_command(self: &Arc<Self>, data: Value) {
        let Some(id) = id_of(&data).map(str::to_owned) else {
            // No id, nothing to answer under — SPEC §2.1.
            return;
        };
        let name = data.get("name").and_then(Value::as_str).unwrap_or_default();
        let Some(command) = self.server.inner.registry.command(name) else {
            self.post(ack_of(&id, Err(format!("No command '{name}'"))));
            return;
        };

        let payload = data.get("payload").cloned().unwrap_or(Value::Null);
        let opening = Arc::clone(&self.opening);
        let name = name.to_owned();
        let connection = Arc::clone(self);
        tokio::spawn(async move {
            let done = AssertUnwindSafe(async { command(payload, opening).await })
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err(format!("Command '{name}' failed")));
            if let Err(reason) = &done {
                tracing::warn!(name, %reason, "command refused");
            }
            // The socket may be gone by now: then nobody is left to tell.
            let _ = connection
                .outbox
                .send(Outgoing::Text(ack_of(&id, done)))
                .await;
        });
    }

    /// Queues a frame from a caller that cannot wait: the frame reading loop
    /// must never block on the outbox it is the one to drain.
    fn post(&self, text: String) {
        if let Err(mpsc::error::TrySendError::Full(frame)) =
            self.outbox.try_send(Outgoing::Text(text))
        {
            let outbox = self.outbox.clone();
            tokio::spawn(async move {
                let _ = outbox.send(frame).await;
            });
        }
    }

    /// Sends a subscription's frame, if that subscription is still the one
    /// its id names. Answers false when it is not, or the socket is gone.
    async fn deliver(&self, id: &str, generation: u64, text: String) -> bool {
        // Room first, without the lock: a slow socket makes this wait, and the
        // windows superseded meanwhile are skipped.
        let Ok(permit) = self.outbox.reserve().await else {
            return false;
        };
        let subscriptions = lock(&self.subscriptions);
        match subscriptions.get(id) {
            Some(current) if current.generation == generation => {
                permit.send(Outgoing::Text(text));
                true
            }
            _ => false,
        }
    }
}

fn ack_of(id: &str, done: Result<Option<Value>, String>) -> String {
    let frame = match done {
        Ok(result) => AckFrame {
            id,
            ok: true,
            result,
            reason: None,
        },
        Err(reason) => AckFrame {
            id,
            ok: false,
            result: None,
            reason: Some(reason),
        },
    };
    text_of(ACK_EVENT, frame)
}

/// Turns a shared read's windows into what this one subscription has not seen,
/// and sends them.
///
/// Per subscription rather than per window because only here is it known what
/// actually went down the socket: a screen that joins mid-stream gets a
/// snapshot, and its patches are computed against the rows it holds.
async fn publish(
    connection: Arc<ConnectionInner>,
    id: String,
    generation: u64,
    mut watching: Watching,
) {
    let mut sent: Option<Arc<Window>> = None;
    let mut sequence = 0;

    loop {
        let current = watching.published.borrow_and_update().clone();
        if let Some(window) = current {
            // What this client holds already, frame for frame: nothing to say
            // (SPEC §5.3), even if the read went somewhere and came back.
            let unchanged = sent
                .as_ref()
                .is_some_and(|before| signature_of(before) == signature_of(&window));
            if !unchanged {
                sequence += 1;
                let text = match &sent {
                    None => text_of(UPDATE_EVENT, snapshot_of(&id, &window, sequence)),
                    Some(before) => {
                        text_of(UPDATE_EVENT, patch_of(&id, &before.rows, &window, sequence))
                    }
                };
                if !connection.deliver(&id, generation, text).await {
                    return;
                }
                sent = Some(window);
            }
        }
        if watching.published.changed().await.is_err() {
            return;
        }
    }
}

/// Serves one socket until it closes: reads text frames from `incoming`,
/// writes what the server answers to `outgoing`.
///
/// `opening` is the upgrade request of that socket; `incoming` ends when the
/// socket closes. Binary frames, pings and pongs are the transport's business
/// and never reach here. Returns once the socket is closed, from either side;
/// every subscription of it is closed by then.
///
/// ```ignore
/// // Any transport: here, a socket that splits into a stream and a sink.
/// let (writer, reader) = socket.split();
/// livewire::serve(&server, opening, reader.filter_map(text_of), Writer(writer)).await;
/// ```
pub async fn serve<I, O>(server: &Server, opening: Opening, incoming: I, mut outgoing: O)
where
    I: Stream<Item = String> + Send,
    O: TextSink,
{
    let (connection, mut outbox) = server.open(opening);
    let mut incoming = pin!(incoming);

    loop {
        tokio::select! {
            // What the server has to say first: a refusal is written before
            // anything is read.
            biased;
            next = outbox.next() => match next {
                Some(Outgoing::Text(text)) => {
                    if let Err(error) = outgoing.send(text).await {
                        tracing::debug!(%error, "socket write failed");
                        break;
                    }
                }
                Some(Outgoing::Close { code, reason }) => {
                    outgoing.close(code, reason).await;
                    break;
                }
                None => break,
            },
            frame = incoming.next() => match frame {
                Some(text) => connection.receive(&text),
                None => break,
            },
        }
    }
    drop(connection);
}

// Mirrors go/server_test.go — but with no socket at all: the connection is fed
// frames and its outbox read, which is the whole of what a transport does.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Row;
    use crate::window::{Signal, Source, Wake};
    use serde_json::json;
    use std::time::Duration;
    use tokio::time::timeout;

    /// A source driven by hand, so a test decides when the window moves.
    #[derive(Clone)]
    struct Manual {
        window: Arc<Mutex<Window>>,
        queries: Arc<Mutex<Vec<String>>>,
        changes: Signal,
    }

    impl Manual {
        fn new() -> Self {
            Manual {
                window: Arc::new(Mutex::new(Window::default())),
                queries: Arc::default(),
                changes: Signal::new(),
            }
        }

        fn move_to(&self, rows: Vec<Row>) {
            *lock(&self.window) = Window::new(rows);
            self.changes.notify();
        }

        fn asked(&self) -> Vec<String> {
            lock(&self.queries).clone()
        }
    }

    impl Source for Manual {
        type Query = String;

        fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<String, String> {
            Ok(crate::query::text(raw, "q").unwrap_or_default())
        }

        fn key(&self, query: &String) -> String {
            query.clone()
        }

        fn wake(&self, _query: &String) -> Wake {
            self.changes.wake()
        }

        async fn read(&self, query: &String) -> Result<Window, Error> {
            lock(&self.queries).push(query.clone());
            Ok(lock(&self.window).clone())
        }
    }

    /// Answers by who opened the socket: the `x-caller` header.
    struct Mine;

    impl Source for Mine {
        type Query = String;

        fn read_query(&self, _raw: &Value, opening: &Opening) -> Result<String, String> {
            Ok(opening.header("x-caller").unwrap_or("anonymous").to_owned())
        }

        fn key(&self, caller: &String) -> String {
            caller.clone()
        }

        fn wake(&self, _caller: &String) -> Wake {
            Wake::never()
        }

        async fn read(&self, caller: &String) -> Result<Window, Error> {
            Ok(Window::new(vec![Row::new(caller.clone(), "v1")]))
        }
    }

    struct Client {
        connection: Connection,
        outbox: Outbox,
    }

    impl Client {
        fn send(&self, event: &str, data: Value) {
            self.connection
                .receive(&json!({ "event": event, "data": data }).to_string());
        }

        fn raw(&self, text: &str) {
            self.connection.receive(text);
        }

        /// The next frame, as `(event, data)`.
        async fn frame(&mut self) -> (String, Value) {
            match timeout(Duration::from_secs(2), self.outbox.next()).await {
                Ok(Some(Outgoing::Text(text))) => {
                    let envelope: Value = serde_json::from_str(&text).unwrap();
                    (
                        envelope["event"].as_str().unwrap().to_owned(),
                        envelope["data"].clone(),
                    )
                }
                other => panic!("expected a frame, got {other:?}"),
            }
        }

        /// The next update frame.
        async fn update(&mut self) -> Value {
            let (event, data) = self.frame().await;
            assert_eq!(event, UPDATE_EVENT, "{data}");
            data
        }

        async fn nothing(&mut self, within: Duration) {
            if let Ok(next) = timeout(within, self.outbox.next()).await {
                panic!("expected silence, got {next:?}");
            }
        }
    }

    fn server_of(options: Options) -> (Server, Manual) {
        let registry = Registry::with_coalesce(Duration::from_millis(10));
        let source = Manual::new();
        registry.register("rows", source.clone());
        registry.register("mine", Mine);
        (Server::new(registry, options), source)
    }

    fn client_of(server: &Server) -> Client {
        let (connection, outbox) = server.open(Opening::default());
        Client { connection, outbox }
    }

    fn setup() -> (Server, Manual, Client) {
        let (server, source) = server_of(Options::default());
        let client = client_of(&server);
        (server, source, client)
    }

    #[tokio::test]
    async fn snapshot_then_patches_numbered_from_one() {
        let (_server, source, mut client) = setup();

        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "a", "topic": "rows", "query": {"q": "x"}}),
        );
        let first = client.update().await;
        assert_eq!(
            (first["type"].as_str(), first["sequence"].as_u64()),
            (Some("snapshot"), Some(1))
        );

        source.move_to(vec![Row::new("r1", "v1")]);
        let second = client.update().await;
        assert_eq!(
            (second["type"].as_str(), second["sequence"].as_u64()),
            (Some("patch"), Some(2))
        );
        assert_eq!(second["upserted"][0]["id"], "r1");
    }

    #[tokio::test]
    async fn the_source_is_handed_what_the_client_asked() {
        let (_server, source, mut client) = setup();

        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "a", "topic": "rows", "query": {"q": "hello"}}),
        );
        client.update().await;

        assert_eq!(source.asked().first().map(String::as_str), Some("hello"));
    }

    #[tokio::test]
    async fn an_unknown_topic_answers_an_error_and_opens_nothing() {
        let (server, _source, mut client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "nope"}));
        let frame = client.update().await;

        assert_eq!(
            frame,
            json!({"id": "a", "type": "error", "reason": "No topic 'nope'"})
        );
        assert_eq!(server.registry().reads_running(), 0);
    }

    #[tokio::test]
    async fn a_subscribe_with_no_id_is_ignored() {
        let (_server, _source, mut client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"topic": "rows"}));
        client.send(SUBSCRIBE_EVENT, json!({"id": "", "topic": "rows"}));
        client.send(SUBSCRIBE_EVENT, json!({"id": 7, "topic": "rows"}));

        client.nothing(Duration::from_millis(150)).await;
    }

    // SPEC §2: unreadable frames are ignored, and the socket stays up.
    #[tokio::test]
    async fn an_unreadable_frame_is_ignored() {
        let (_server, _source, mut client) = setup();

        client.raw("{not json at all");
        client.raw(r#""a string, not an envelope""#);
        client.raw(r#"{"event":"subscribe","data":"a string, not an object"}"#);
        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));

        assert_eq!(client.update().await["type"], "snapshot");
    }

    // SPEC §3.2: subscribing under an open id replaces it, and the sequence
    // restarts. Getting this wrong leaves two windows feeding one list.
    #[tokio::test]
    async fn resubscribing_under_the_same_id_restarts_the_sequence() {
        let (server, source, mut client) = setup();

        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "a", "topic": "rows", "query": {"q": "1"}}),
        );
        client.update().await;
        source.move_to(vec![Row::new("r1", "v1")]);
        client.update().await;

        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "a", "topic": "rows", "query": {"q": "2"}}),
        );
        let frame = client.update().await;
        assert_eq!(
            (frame["type"].as_str(), frame["sequence"].as_u64()),
            (Some("snapshot"), Some(1))
        );

        // The first read was left: only the second question is still read.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(server.registry().reads_running(), 1);
        source.move_to(vec![Row::new("r2", "v1")]);
        let patch = client.update().await;
        assert_eq!(
            (patch["type"].as_str(), patch["sequence"].as_u64()),
            (Some("patch"), Some(2))
        );
        client.nothing(Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn unsubscribe_stops_the_frames() {
        let (server, source, mut client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        client.update().await;

        client.send(UNSUBSCRIBE_EVENT, json!({"id": "a"}));
        source.move_to(vec![Row::new("r1", "v1")]);

        client.nothing(Duration::from_millis(150)).await;
        assert_eq!(server.registry().reads_running(), 0);
    }

    #[tokio::test]
    async fn unsubscribing_an_unknown_id_is_ignored() {
        let (_server, _source, mut client) = setup();

        client.send(UNSUBSCRIBE_EVENT, json!({"id": "never"}));
        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));

        assert_eq!(client.update().await["type"], "snapshot");
    }

    #[tokio::test]
    async fn other_subscriptions_are_left_alone() {
        let (_server, source, mut client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        client.update().await;
        client.send(SUBSCRIBE_EVENT, json!({"id": "b", "topic": "rows"}));
        client.update().await;

        client.send(UNSUBSCRIBE_EVENT, json!({"id": "a"}));
        source.move_to(vec![Row::new("r1", "v1")]);

        // One patch, for `b` alone.
        let frame = client.update().await;
        assert_eq!(
            (frame["id"].as_str(), frame["type"].as_str()),
            (Some("b"), Some("patch"))
        );
        client.nothing(Duration::from_millis(100)).await;
    }

    // A client that arrives mid-stream gets a snapshot, and its patches are
    // computed against the rows it holds.
    #[tokio::test]
    async fn a_late_subscription_gets_a_snapshot_of_where_things_are() {
        let (_server, source, mut client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"id": "early", "topic": "rows"}));
        client.update().await;
        source.move_to(vec![Row::new("r1", "v1")]);
        client.update().await;

        client.send(SUBSCRIBE_EVENT, json!({"id": "late", "topic": "rows"}));
        let frame = client.update().await;
        assert_eq!(
            (frame["type"].as_str(), frame["id"].as_str()),
            (Some("snapshot"), Some("late"))
        );
        assert_eq!(frame["rows"], json!([{"id": "r1", "updatedAt": "v1"}]));
    }

    // SPEC §1: the frame first, then the close. A refusal arriving as a bare
    // disconnection cannot be told from a network fault.
    #[tokio::test]
    async fn a_refused_socket_is_told_why_before_it_is_closed() {
        let (server, _source) =
            server_of(
                Options::default().authorize(|opening| match opening.cookie("session") {
                    Some("valid") => Ok(()),
                    _ => Err("no role for you".to_owned()),
                }),
            );
        let (connection, mut outbox) = server.open(Opening::default());
        assert!(connection.is_refused());

        // Whatever it is fed, a refused connection opens nothing.
        connection.receive(
            &json!({"event": "subscribe", "data": {"id": "a", "topic": "rows"}}).to_string(),
        );

        let frame = outbox.next().await;
        let Some(Outgoing::Text(text)) = frame else {
            panic!("{frame:?}")
        };
        let envelope: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            envelope,
            json!({"event": "update", "data": {"id": "connection", "type": "error", "reason": "no role for you"}})
        );
        assert_eq!(
            outbox.next().await,
            Some(Outgoing::Close {
                code: NOT_AUTHORISED,
                reason: "Not authorised".into()
            })
        );
        drop(connection);
        assert_eq!(outbox.next().await, None);

        let welcome = http::Request::get("/ws")
            .header("cookie", "session=valid")
            .body(())
            .unwrap();
        let (accepted, _outbox) = server.open(welcome.into());
        assert!(!accepted.is_refused());
    }

    // SPEC §5.5: who is asking comes from the upgrade request, whatever the
    // query says, and two callers never share a window.
    #[tokio::test]
    async fn a_source_answers_by_who_opened_the_socket() {
        let (server, _source) = server_of(Options::default());
        let opened_by = |caller: &str| {
            let request = http::Request::get("/ws")
                .header("x-caller", caller)
                .body(())
                .unwrap();
            let (connection, outbox) = server.open(request.into());
            Client { connection, outbox }
        };
        let mut alice = opened_by("alice");
        let mut bob = opened_by("bob");

        alice.send(
            SUBSCRIBE_EVENT,
            json!({"id": "m", "topic": "mine", "query": {"caller": "mallory"}}),
        );
        bob.send(SUBSCRIBE_EVENT, json!({"id": "m", "topic": "mine"}));

        assert_eq!(alice.update().await["rows"][0]["id"], "alice");
        assert_eq!(bob.update().await["rows"][0]["id"], "bob");
        assert_eq!(server.registry().reads_running(), 2);
    }

    #[tokio::test]
    async fn closing_the_socket_closes_its_subscriptions() {
        let (server, _source, client) = setup();

        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "b", "topic": "rows", "query": {"q": "other"}}),
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(server.registry().reads_running(), 2);

        drop(client);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(server.registry().reads_running(), 0);
    }

    // ── The cap (SPEC §3.4) and the renewal (SPEC §3.5).

    /// The queries a source was handed, each with who asked.
    type Handed = Arc<Mutex<Vec<(Value, Option<String>)>>>;

    /// Answers by what was granted, looked up when the query is read.
    #[derive(Clone)]
    struct Gated {
        right: Arc<Mutex<String>>,
        asked: Handed,
    }

    impl Gated {
        fn grant(&self, right: &str) {
            *lock(&self.right) = right.to_owned();
        }
    }

    impl Source for Gated {
        type Query = String;

        fn read_query(&self, raw: &Value, opening: &Opening) -> Result<String, String> {
            let caller = opening.header("x-caller").map(str::to_owned);
            lock(&self.asked).push((raw.clone(), caller));
            let right = lock(&self.right).clone();
            match right.as_str() {
                "" => Err("not any more".to_owned()),
                "panic" => panic!("the lookup blew up"),
                _ => Ok(right),
            }
        }

        fn key(&self, right: &String) -> String {
            right.clone()
        }

        fn wake(&self, _right: &String) -> Wake {
            Wake::never()
        }

        async fn read(&self, right: &String) -> Result<Window, Error> {
            Ok(Window::new(vec![Row::new(right.clone(), "v1")]))
        }
    }

    fn renewable(options: Options) -> (Server, Manual, Gated) {
        let (server, rows) = server_of(options);
        let gated = Gated {
            right: Arc::new(Mutex::new("north".to_owned())),
            asked: Arc::default(),
        };
        server.registry().register("gated", gated.clone());
        (server, rows, gated)
    }

    /// The next frame, as "id type".
    async fn said(client: &mut Client) -> String {
        let frame = client.update().await;
        format!(
            "{} {}",
            frame["id"].as_str().unwrap(),
            frame["type"].as_str().unwrap()
        )
    }

    #[tokio::test]
    async fn there_is_no_cap_unless_told_to() {
        let (_server, _source, mut client) = setup();
        for index in 0..50 {
            let id = format!("s-{index}");
            client.send(SUBSCRIBE_EVENT, json!({"id": id, "topic": "rows"}));
            assert_eq!(said(&mut client).await, format!("{id} snapshot"));
        }
    }

    #[tokio::test]
    async fn one_subscription_too_many_is_refused_alone() {
        let options = Options::default().max_subscriptions_per_connection(1);
        let (server, source, _gated) = renewable(options);
        let mut client = client_of(&server);
        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        assert_eq!(said(&mut client).await, "a snapshot");

        client.send(SUBSCRIBE_EVENT, json!({"id": "b", "topic": "gated"}));
        assert_eq!(
            client.update().await,
            json!({"id": "b", "type": "error", "reason": "Too many subscriptions on this connection: 1 at most"})
        );
        assert_eq!(server.registry().reads_running(), 1);
        source.move_to(vec![Row::new("r1", "v1")]);
        assert_eq!(said(&mut client).await, "a patch");

        // Moving is not one more, another connection has its own places, and a
        // closed subscription leaves its own.
        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        assert_eq!(said(&mut client).await, "a snapshot");
        let mut other = client_of(&server);
        other.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        assert_eq!(said(&mut other).await, "a snapshot");
        client.send(UNSUBSCRIBE_EVENT, json!({"id": "a"}));
        client.send(SUBSCRIBE_EVENT, json!({"id": "b", "topic": "gated"}));
        assert_eq!(said(&mut client).await, "b snapshot");
    }

    #[tokio::test]
    async fn a_renewal_asks_the_source_again_and_starts_the_sequence_over() {
        let (server, source, gated) = renewable(Options::default());
        let request = http::Request::get("/ws")
            .header("x-caller", "alice")
            .body(())
            .unwrap();
        let (connection, outbox) = server.open(request.into());
        let mut client = Client { connection, outbox };
        client.send(
            SUBSCRIBE_EVENT,
            json!({"id": "g", "topic": "gated", "query": {"q": "x"}}),
        );
        assert_eq!(client.update().await["rows"][0]["id"], "north");

        gated.grant("south");
        server.renew();
        let frame = client.update().await;
        assert_eq!(
            (&frame["rows"][0]["id"], &frame["sequence"]),
            (&json!("south"), &json!(1))
        );
        let expected = (json!({"q": "x"}), Some("alice".to_owned()));
        assert_eq!(*lock(&gated.asked), vec![expected.clone(), expected]);

        // The patches go on from that snapshot, and come once.
        client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
        client.update().await;
        server.renew_topic("rows");
        assert_eq!(said(&mut client).await, "a snapshot");
        source.move_to(vec![Row::new("r1", "v1")]);
        assert_eq!(client.update().await["sequence"], 2);
        client.nothing(Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn a_query_refused_at_a_renewal_closes_that_subscription_alone() {
        for right in ["", "panic"] {
            let (server, _source, gated) = renewable(Options::default());
            let mut client = client_of(&server);
            client.send(SUBSCRIBE_EVENT, json!({"id": "g", "topic": "gated"}));
            client.update().await;
            client.send(SUBSCRIBE_EVENT, json!({"id": "r", "topic": "rows"}));
            client.update().await;

            gated.grant(right);
            server.renew();
            let mut answers = [said(&mut client).await, said(&mut client).await];
            answers.sort();
            assert_eq!(answers, ["g error", "r snapshot"]);

            // Closed, not waiting for its right to come back.
            gated.grant("north");
            server.renew_topic("gated");
            client.nothing(Duration::from_millis(50)).await;
            assert_eq!(server.registry().reads_running(), 1);
        }
    }

    // Nothing is left behind by renewals racing subscribes, unsubscribes and
    // connections that close.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn renewals_racing_subscriptions_leave_nothing_behind() {
        let (server, _source, _gated) = renewable(Options::default());
        let renewing: Vec<_> = (0..3)
            .map(|_| {
                let server = server.clone();
                tokio::spawn(async move {
                    for _ in 0..200 {
                        server.renew();
                        tokio::task::yield_now().await;
                    }
                })
            })
            .collect();
        for index in 0..200 {
            let client = client_of(&server);
            client.send(SUBSCRIBE_EVENT, json!({"id": "a", "topic": "rows"}));
            client.send(SUBSCRIBE_EVENT, json!({"id": "g", "topic": "gated"}));
            if index % 2 == 0 {
                client.send(UNSUBSCRIBE_EVENT, json!({"id": "a"}));
            }
            tokio::task::yield_now().await;
        }
        for task in renewing {
            task.await.unwrap();
        }
        for _ in 0..100 {
            if server.registry().reads_running() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(server.registry().reads_running(), 0);
        assert!(lock(&server.inner.listeners).is_empty());
    }

    // ── Level 2, SPEC §6.

    fn with_commands(server: &Server) {
        server
            .registry()
            .handle("double", |payload, _opening| async move {
                let number = payload["n"].as_i64().ok_or("n is not a number")?;
                Ok(Some(json!(number * 2)))
            });
        server
            .registry()
            .handle("whoami", |_payload, opening: Arc<Opening>| async move {
                Ok(Some(json!(opening.header("x-caller"))))
            });
        server
            .registry()
            .handle("explode", |_payload, _opening| async move {
                if true {
                    panic!("the handler blew up");
                }
                Ok(None)
            });
        let notifier = server.clone();
        server
            .registry()
            .handle("announce", move |_payload, _opening| {
                let notifier = notifier.clone();
                async move {
                    notifier.notify("announcements", Some(json!({"said": "something happened"})));
                    Ok(None)
                }
            });
    }

    async fn ack(client: &mut Client) -> Value {
        let (event, data) = client.frame().await;
        assert_eq!(event, ACK_EVENT, "{data}");
        data
    }

    #[tokio::test]
    async fn a_command_is_answered_by_exactly_one_ack_carrying_its_result() {
        let (server, _source, mut client) = setup();
        with_commands(&server);

        client.send(
            COMMAND_EVENT,
            json!({"id": "c-1", "name": "double", "payload": {"n": 21}}),
        );

        assert_eq!(
            ack(&mut client).await,
            json!({"id": "c-1", "ok": true, "result": 42})
        );
        client.nothing(Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn a_refused_command_carries_its_reason() {
        let (server, _source, mut client) = setup();
        with_commands(&server);

        client.send(
            COMMAND_EVENT,
            json!({"id": "c-2", "name": "double", "payload": "nonsense"}),
        );

        assert_eq!(
            ack(&mut client).await,
            json!({"id": "c-2", "ok": false, "reason": "n is not a number"})
        );
    }

    #[tokio::test]
    async fn an_unknown_command_is_refused_with_a_reason() {
        let (_server, _source, mut client) = setup();

        client.send(
            COMMAND_EVENT,
            json!({"id": "c-3", "name": "no-such-command"}),
        );

        assert_eq!(
            ack(&mut client).await,
            json!({"id": "c-3", "ok": false, "reason": "No command 'no-such-command'"})
        );
    }

    #[tokio::test]
    async fn a_command_that_panics_is_still_acknowledged() {
        let (server, _source, mut client) = setup();
        with_commands(&server);

        client.send(COMMAND_EVENT, json!({"id": "c-4", "name": "explode"}));

        assert_eq!(
            ack(&mut client).await,
            json!({"id": "c-4", "ok": false, "reason": "Command 'explode' failed"})
        );
    }

    #[tokio::test]
    async fn a_command_knows_who_is_asking() {
        let (server, _source) = server_of(Options::default());
        with_commands(&server);
        let request = http::Request::get("/ws")
            .header("x-caller", "alice")
            .body(())
            .unwrap();
        let (connection, outbox) = server.open(request.into());
        let mut client = Client { connection, outbox };

        client.send(COMMAND_EVENT, json!({"id": "c-5", "name": "whoami"}));

        assert_eq!(ack(&mut client).await["result"], "alice");
    }

    #[tokio::test]
    async fn a_command_with_no_id_is_ignored() {
        let (server, _source, mut client) = setup();
        with_commands(&server);

        client.send(COMMAND_EVENT, json!({"name": "announce"}));

        client.nothing(Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn a_notification_reaches_every_open_socket_and_no_closed_one() {
        let (server, _source, mut client) = setup();
        with_commands(&server);
        let mut other = client_of(&server);
        let gone = client_of(&server);
        drop(gone);

        client.send(COMMAND_EVENT, json!({"id": "c-6", "name": "announce"}));

        let mut seen = [client.frame().await, client.frame().await];
        seen.sort_by(|one, two| one.0.cmp(&two.0));
        assert_eq!(seen[0].0, ACK_EVENT);
        assert_eq!(
            seen[1],
            (
                NOTIFY_EVENT.to_owned(),
                json!({"topic": "announcements", "payload": {"said": "something happened"}})
            )
        );
        assert_eq!(other.frame().await.1["topic"], "announcements");
        assert_eq!(lock(&server.inner.listeners).len(), 2);
    }

    // ── `serve`, over a transport made of a channel and a recorder.

    #[derive(Clone, Default)]
    struct Recorder(Arc<Mutex<Vec<Outgoing>>>);

    impl TextSink for Recorder {
        async fn send(&mut self, text: String) -> Result<(), Error> {
            lock(&self.0).push(Outgoing::Text(text));
            Ok(())
        }

        async fn close(&mut self, code: u16, reason: String) {
            lock(&self.0).push(Outgoing::Close { code, reason });
        }
    }

    #[tokio::test]
    async fn serve_writes_a_refusal_then_closes() {
        let (server, _source) =
            server_of(Options::default().authorize(|_| Err("closed today".into())));
        let recorder = Recorder::default();

        timeout(
            Duration::from_secs(2),
            serve(
                &server,
                Opening::default(),
                futures_util::stream::pending(),
                recorder.clone(),
            ),
        )
        .await
        .expect("serve returned once the socket was closed");

        let written = lock(&recorder.0).clone();
        assert_eq!(written.len(), 2);
        assert!(matches!(&written[0], Outgoing::Text(text) if text.contains("closed today")));
        assert_eq!(
            written[1],
            Outgoing::Close {
                code: NOT_AUTHORISED,
                reason: "Not authorised".into()
            }
        );
    }

    #[tokio::test]
    async fn serve_answers_what_it_reads_until_the_socket_closes() {
        let (server, _source) = server_of(Options::default());
        let recorder = Recorder::default();
        let (frames, incoming) = mpsc::unbounded_channel::<String>();
        let incoming = futures_util::stream::unfold(incoming, |mut incoming| async move {
            incoming.recv().await.map(|frame| (frame, incoming))
        });

        let serving = tokio::spawn({
            let server = server.clone();
            let recorder = recorder.clone();
            async move { serve(&server, Opening::default(), incoming, recorder).await }
        });
        frames
            .send(json!({"event": "subscribe", "data": {"id": "a", "topic": "rows"}}).to_string())
            .unwrap();
        for _ in 0..200 {
            if !lock(&recorder.0).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(server.registry().reads_running(), 1);

        drop(frames);
        timeout(Duration::from_secs(2), serving)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(server.registry().reads_running(), 0);
        assert!(matches!(&lock(&recorder.0)[0], Outgoing::Text(text) if text.contains("snapshot")));
    }
}
