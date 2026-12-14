//! Sources, and the reads they share (SPEC §5.4).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, Fuse};
use futures_util::{FutureExt, Stream, StreamExt};
use serde_json::Value;
use tokio::sync::watch;
use tokio::task::AbortHandle;

use crate::Error;
use crate::opening::Opening;
use crate::patch::signature_of;
use crate::protocol::Window;

/// How long a burst of changes gathers before a window is read again.
///
/// A feed that fires several times a second would otherwise spend itself
/// re-running the same query. Long enough to turn a salvo into one read, short
/// enough that nobody notices the wait.
pub const COALESCE_DEFAULT: Duration = Duration::from_millis(300);

/// One live list.
///
/// [`read`](Source::read) answers the whole window, never a delta. Turning it
/// into a patch is the server's business, per subscription, because only it
/// knows what that client actually received.
///
/// `read` is written as an `async fn` in an implementation; the future it
/// returns must be `Send`.
pub trait Source: Send + Sync + 'static {
    /// What [`read_query`](Source::read_query) makes of what the client asked,
    /// once checked.
    type Query: Send + Sync + 'static;

    /// The trust boundary: `raw` is JSON off a socket (`Null` when the client
    /// sent no query). Clamp it, whitelist it, default it — see
    /// [`query`](crate::query) — and answer something `read` can act on
    /// without checking again. An `Err` is the reason the client is given, and
    /// opens nothing.
    ///
    /// `opening` is the request that opened the socket, the same for every
    /// subscription of it (SPEC §5.5). Who is asking is read there, never in
    /// `raw`, which the client writes and could fill with someone else. A
    /// source that answers everybody the same ignores it.
    fn read_query(&self, raw: &Value, opening: &Opening) -> Result<Self::Query, String>;

    /// What two identical questions share: two queries with the same key share
    /// one read. Whatever `read_query` took from the opening request is part
    /// of it, or two callers asking the same query would share a window.
    fn key(&self, query: &Self::Query) -> String;

    /// What makes this source worth reading again.
    ///
    /// Called once per shared read — once per distinct key — when it starts,
    /// and dropped when it stops (its last watcher left). Every item is a
    /// reason to read; its value is never looked at. A source with nothing to
    /// follow answers [`Wake::never`]; one woken by changes answers
    /// [`Signal::wake`]. The query is given so a source can wake only the reads
    /// a change concerns.
    fn wake(&self, query: &Self::Query) -> Wake;

    /// The window as it stands.
    ///
    /// An `Err` publishes nothing: a read that failed is not a window that
    /// emptied, and the screens stay on what they had until a read succeeds.
    fn read(&self, query: &Self::Query) -> impl Future<Output = Result<Window, Error>> + Send;
}

/// What wakes one shared read: a stream whose every item is a reason to read
/// again. Its end means nothing will wake that read any more; the window it
/// last published stays.
pub struct Wake(Fuse<BoxStream<'static, ()>>);

impl Wake {
    /// Never wakes: a list that does not change.
    pub fn never() -> Self {
        Wake::from_stream(stream::pending())
    }

    /// Wakes on every item of `stream`.
    pub fn from_stream(stream: impl Stream<Item = ()> + Send + 'static) -> Self {
        Wake(stream.boxed().fuse())
    }
}

impl Stream for Wake {
    type Item = ();

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<()>> {
        self.0.poll_next_unpin(context)
    }
}

/// Something that changed, for every read that follows it.
///
/// Cheap to clone: clones are one signal. [`notify`](Signal::notify) wakes
/// every [`Wake`] made by [`wake`](Signal::wake) — every shared read, not one
/// of them — and several notifications before a read gets to them are one
/// reason to read, not several.
#[derive(Clone)]
pub struct Signal {
    changes: Arc<watch::Sender<u64>>,
}

impl Signal {
    pub fn new() -> Self {
        Signal {
            changes: Arc::new(watch::Sender::new(0)),
        }
    }

    /// Something changed.
    pub fn notify(&self) {
        self.changes
            .send_modify(|count| *count = count.wrapping_add(1));
    }

    /// A wake that follows this signal from now on.
    pub fn wake(&self) -> Wake {
        let changes = self.changes.subscribe();
        Wake::from_stream(stream::unfold(changes, |mut changes| async move {
            changes.changed().await.ok()?;
            Some(((), changes))
        }))
    }

    /// How many wakes still follow this signal: one per shared read running.
    pub fn followers(&self) -> usize {
        self.changes.receiver_count()
    }
}

impl Default for Signal {
    fn default() -> Self {
        Signal::new()
    }
}

/// The window a shared read last published; `None` until its first read.
pub(crate) type Published = Option<Arc<Window>>;

/// Something the server can be asked to do, with the request that opened the
/// socket it was asked on.
pub(crate) type Command = Arc<
    dyn Fn(Value, Arc<Opening>) -> BoxFuture<'static, Result<Option<Value>, String>> + Send + Sync,
>;

/// A source as the registry holds it, whatever its query type.
trait Topic: Send + Sync {
    /// Checks a query and answers its key, and how to start a read of it.
    fn open(&self, raw: &Value, opening: &Opening) -> Result<Opened, String>;
}

/// Starts the one read of a key, publishing into the sender it is given.
type Pump =
    Box<dyn FnOnce(Arc<watch::Sender<Published>>, Duration) -> BoxFuture<'static, ()> + Send>;

struct Opened {
    key: String,
    pump: Pump,
}

struct Typed<S>(Arc<S>);

impl<S: Source> Topic for Typed<S> {
    fn open(&self, raw: &Value, opening: &Opening) -> Result<Opened, String> {
        let query = self.0.read_query(raw, opening)?;
        let key = self.0.key(&query);
        let source = Arc::clone(&self.0);
        Ok(Opened {
            key,
            pump: Box::new(move |published, coalesce| {
                pump(source, query, published, coalesce).boxed()
            }),
        })
    }
}

/// One shared read: whoever asks the same question watches this.
struct Shared {
    published: Arc<watch::Sender<Published>>,
    watchers: usize,
    pump: AbortHandle,
}

struct Inner {
    sources: RwLock<HashMap<String, Arc<dyn Topic>>>,
    commands: RwLock<HashMap<String, Command>>,
    windows: Mutex<HashMap<String, Shared>>,
    coalesce: Duration,
}

/// The sources a server publishes, the commands it answers, and the reads they
/// share.
///
/// Registration is explicit: a list of what a server serves is worth reading.
/// Cheap to clone: clones are one registry.
#[derive(Clone)]
pub struct Registry {
    inner: Arc<Inner>,
}

/// Why a subscription could not be opened.
#[derive(Debug, PartialEq)]
pub(crate) enum Refused {
    NoTopic,
    Query(String),
}

/// One watcher of a shared read. Dropping it leaves; the last to leave stops
/// the read and forgets it.
pub(crate) struct Watching {
    pub(crate) published: watch::Receiver<Published>,
    registry: Registry,
    key: String,
}

impl Drop for Watching {
    fn drop(&mut self) {
        self.registry.leave(&self.key);
    }
}

impl Registry {
    /// An empty registry, gathering bursts for [`COALESCE_DEFAULT`].
    pub fn new() -> Self {
        Registry::with_coalesce(COALESCE_DEFAULT)
    }

    /// An empty registry, gathering bursts for `coalesce` before a read.
    pub fn with_coalesce(coalesce: Duration) -> Self {
        Registry {
            inner: Arc::new(Inner {
                sources: RwLock::default(),
                commands: RwLock::default(),
                windows: Mutex::default(),
                coalesce,
            }),
        }
    }

    /// Publishes a source under a topic. Registering a topic twice replaces
    /// it, for subscriptions opened from then on.
    pub fn register<S: Source>(&self, topic: impl Into<String>, source: S) {
        let typed: Arc<dyn Topic> = Arc::new(Typed(Arc::new(source)));
        write(&self.inner.sources).insert(topic.into(), typed);
    }

    /// Adds something a client can ask the server to do — SPEC §6.1.
    ///
    /// The handler is given the command's payload (`Null` when there is none)
    /// and the request that opened the socket it arrived on. It answers what
    /// the caller should get back, or `None`; an `Err` refuses, and its text is
    /// the reason the client is given. What the command changed is not
    /// returned here: it reaches the screens through the subscriptions that
    /// were watching it, on their own schedule.
    ///
    /// Registering a name twice replaces it.
    pub fn handle<F, Fut>(&self, name: impl Into<String>, command: F)
    where
        F: Fn(Value, Arc<Opening>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Option<Value>, String>> + Send + 'static,
    {
        let erased: Command = Arc::new(move |payload, opening| command(payload, opening).boxed());
        write(&self.inner.commands).insert(name.into(), erased);
    }

    /// What this server publishes, sorted.
    pub fn topics(&self) -> Vec<String> {
        let mut topics: Vec<String> = read(&self.inner.sources).keys().cloned().collect();
        topics.sort();
        topics
    }

    pub(crate) fn command(&self, name: &str) -> Option<Command> {
        read(&self.inner.commands).get(name).cloned()
    }

    /// Watches the read answering that question, starting it if nobody asked
    /// it yet.
    ///
    /// Two watchers asking the same question share one read: the second is
    /// handed what the window already holds, and no query is run. Must be
    /// called inside a Tokio runtime, which runs the read.
    pub(crate) fn watch(
        &self,
        topic: &str,
        raw: &Value,
        opening: &Opening,
    ) -> Result<Watching, Refused> {
        let found = read(&self.inner.sources).get(topic).cloned();
        let opened = found
            .ok_or(Refused::NoTopic)?
            .open(raw, opening)
            .map_err(Refused::Query)?;
        // The topic is part of the key: two sources may well both answer "".
        let key = format!("{topic}\u{0}{}", opened.key);

        let mut windows = lock(&self.inner.windows);
        let shared = windows.entry(key.clone()).or_insert_with(|| {
            let published = Arc::new(watch::Sender::new(None));
            let pump = tokio::spawn((opened.pump)(Arc::clone(&published), self.inner.coalesce));
            Shared {
                published,
                watchers: 0,
                pump: pump.abort_handle(),
            }
        });
        shared.watchers += 1;
        let mut published = shared.published.subscribe();
        // A new watcher has seen nothing yet, whatever the window holds: a late
        // one is handed it, rather than left waiting for the next change.
        published.mark_changed();
        Ok(Watching {
            published,
            registry: self.clone(),
            key,
        })
    }

    /// The last watcher out stops the read and drops the entry — otherwise the
    /// map is a leak the size of every filter ever typed.
    fn leave(&self, key: &str) {
        let mut windows = lock(&self.inner.windows);
        if let Some(shared) = windows.get_mut(key) {
            shared.watchers -= 1;
            if shared.watchers == 0 {
                shared.pump.abort();
                windows.remove(key);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn reads_running(&self) -> usize {
        lock(&self.inner.windows).len()
    }
}

impl Default for Registry {
    fn default() -> Self {
        Registry::new()
    }
}

/// Reads once, then on every gathered burst, and publishes what changed.
async fn pump<S: Source>(
    source: Arc<S>,
    query: S::Query,
    published: Arc<watch::Sender<Published>>,
    coalesce: Duration,
) {
    // The wake first, then the first read: a change landing between the two is
    // either in that read or wakes the next one, never lost.
    let mut wake = source.wake(&query);
    let mut signature = None;
    read_into(&*source, &query, &published, &mut signature).await;

    while wake.next().await.is_some() {
        // Gather the rest of the burst, then read once for all of it.
        let gathered = tokio::time::sleep(coalesce);
        tokio::pin!(gathered);
        loop {
            tokio::select! {
                () = &mut gathered => break,
                more = wake.next() => if more.is_none() { break },
            }
        }
        read_into(&*source, &query, &published, &mut signature).await;
    }
}

/// Reads the window and publishes it, unless it did not move (SPEC §5.3).
async fn read_into<S: Source>(
    source: &S,
    query: &S::Query,
    published: &watch::Sender<Published>,
    signature: &mut Option<String>,
) {
    match source.read(query).await {
        Ok(window) => {
            let next = signature_of(&window);
            if signature.as_ref() != Some(&next) {
                *signature = Some(next);
                published.send_replace(Some(Arc::new(window)));
            }
        }
        // Saying nothing leaves the screens on what they had, which is the
        // truthful answer until the next read succeeds.
        Err(error) => tracing::warn!(%error, "read failed, nothing published"),
    }
}

// A lock is only poisoned by a panic while it was held, and nothing here
// panics under one: the maps stay usable either way.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn read<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

// Mirrors go/window_test.go and go/wake_test.go.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Row;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::time::{sleep, timeout};

    /// A source whose reads are counted, so sharing and silence can be seen.
    struct Counting {
        reads: Arc<Mutex<HashMap<String, usize>>>,
        window: Arc<Mutex<Window>>,
        changes: Signal,
        broken: Arc<AtomicBool>,
    }

    #[derive(Clone)]
    struct Handle {
        reads: Arc<Mutex<HashMap<String, usize>>>,
        window: Arc<Mutex<Window>>,
        changes: Signal,
        broken: Arc<AtomicBool>,
    }

    impl Handle {
        fn reads(&self) -> usize {
            lock(&self.reads).values().sum()
        }

        fn reads_of(&self, key: &str) -> usize {
            lock(&self.reads).get(key).copied().unwrap_or(0)
        }

        fn move_to(&self, window: Window) {
            *lock(&self.window) = window;
            self.changes.notify();
        }
    }

    fn counting() -> (Counting, Handle) {
        let handle = Handle {
            reads: Arc::default(),
            window: Arc::new(Mutex::new(Window::new(vec![Row::new("a", "v1")]))),
            changes: Signal::new(),
            broken: Arc::default(),
        };
        let source = Counting {
            reads: Arc::clone(&handle.reads),
            window: Arc::clone(&handle.window),
            changes: handle.changes.clone(),
            broken: Arc::clone(&handle.broken),
        };
        (source, handle)
    }

    impl Source for Counting {
        type Query = String;

        fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<String, String> {
            Ok(crate::query::text(raw, "key").unwrap_or_default())
        }

        fn key(&self, query: &String) -> String {
            query.clone()
        }

        fn wake(&self, _query: &String) -> Wake {
            self.changes.wake()
        }

        async fn read(&self, query: &String) -> Result<Window, Error> {
            *lock(&self.reads).entry(query.clone()).or_default() += 1;
            if self.broken.load(Ordering::SeqCst) {
                return Err("the database is gone".into());
            }
            Ok(lock(&self.window).clone())
        }
    }

    fn registry_of() -> (Registry, Handle) {
        // A short coalescing window: these tests are about what is read, not
        // about how long a burst gathers.
        let registry = Registry::with_coalesce(Duration::from_millis(20));
        let (source, handle) = counting();
        registry.register("rows", source);
        (registry, handle)
    }

    fn asking(registry: &Registry, key: &str) -> Watching {
        registry
            .watch(
                "rows",
                &serde_json::json!({ "key": key }),
                &Opening::default(),
            )
            .expect("the topic is registered")
    }

    /// The next window this watcher has not seen.
    async fn next_window(watching: &mut Watching) -> Arc<Window> {
        timeout(Duration::from_secs(2), async {
            loop {
                watching.published.changed().await.unwrap();
                if let Some(window) = watching.published.borrow_and_update().clone() {
                    return window;
                }
            }
        })
        .await
        .expect("no window arrived")
    }

    async fn nothing_new(watching: &mut Watching) {
        let changed = timeout(Duration::from_millis(100), watching.published.changed()).await;
        assert!(
            changed.is_err(),
            "published {:?}",
            watching.published.borrow()
        );
    }

    async fn eventually(what: &str, mut check: impl FnMut() -> bool) {
        for _ in 0..400 {
            if check() {
                return;
            }
            sleep(Duration::from_millis(5)).await;
        }
        panic!("{what}");
    }

    #[tokio::test]
    async fn one_read_for_two_subscriptions_asking_the_same_question() {
        let (registry, source) = registry_of();

        let mut first = asking(&registry, "a");
        next_window(&mut first).await;
        let mut second = asking(&registry, "a");
        next_window(&mut second).await;

        assert_eq!(source.reads(), 1);
    }

    #[tokio::test]
    async fn two_reads_for_two_different_questions() {
        let (registry, source) = registry_of();

        let mut one = asking(&registry, "a");
        let mut two = asking(&registry, "b");
        next_window(&mut one).await;
        next_window(&mut two).await;

        assert_eq!((source.reads_of("a"), source.reads_of("b")), (1, 1));
    }

    #[tokio::test]
    async fn the_topic_is_part_of_the_key() {
        let (registry, source) = registry_of();
        let (other, _) = counting();
        registry.register("others", other);

        let mut rows = asking(&registry, "a");
        let mut others = registry
            .watch(
                "others",
                &serde_json::json!({ "key": "a" }),
                &Opening::default(),
            )
            .unwrap();
        next_window(&mut rows).await;
        next_window(&mut others).await;

        assert_eq!(registry.reads_running(), 2);
        assert_eq!(source.reads(), 1);
    }

    #[tokio::test]
    async fn a_late_watcher_gets_what_the_window_already_holds() {
        let (registry, source) = registry_of();

        let mut first = asking(&registry, "a");
        next_window(&mut first).await;
        let mut second = asking(&registry, "a");
        let window = next_window(&mut second).await;

        assert_eq!(window.rows[0].id, "a");
        assert_eq!(source.reads(), 1);
    }

    // The leak this guards against: one entry per filter ever typed, held for
    // the life of the process.
    #[tokio::test]
    async fn the_question_is_forgotten_when_the_last_watcher_leaves() {
        let (registry, source) = registry_of();

        let mut first = asking(&registry, "a");
        next_window(&mut first).await;
        let mut second = asking(&registry, "a");
        next_window(&mut second).await;

        drop(first);
        assert_eq!(registry.reads_running(), 1);
        drop(second);
        assert_eq!(registry.reads_running(), 0);

        let mut third = asking(&registry, "a");
        next_window(&mut third).await;
        assert_eq!(source.reads(), 2);
    }

    #[tokio::test]
    async fn an_unknown_topic_or_a_refused_query_opens_nothing() {
        struct Picky;
        impl Source for Picky {
            type Query = ();
            fn read_query(&self, _: &Value, _: &Opening) -> Result<(), String> {
                Err("not like that".into())
            }
            fn key(&self, _: &()) -> String {
                String::new()
            }
            fn wake(&self, _: &()) -> Wake {
                Wake::never()
            }
            async fn read(&self, _: &()) -> Result<Window, Error> {
                Ok(Window::default())
            }
        }
        let registry = Registry::new();
        registry.register("picky", Picky);

        let unknown = registry.watch("nothing", &Value::Null, &Opening::default());
        let refused = registry.watch("picky", &Value::Null, &Opening::default());

        assert_eq!(unknown.err(), Some(Refused::NoTopic));
        assert_eq!(refused.err(), Some(Refused::Query("not like that".into())));
        assert_eq!(registry.reads_running(), 0);
    }

    #[tokio::test]
    async fn nothing_is_published_when_a_read_returns_the_same_window() {
        let (registry, source) = registry_of();

        let mut watching = asking(&registry, "a");
        next_window(&mut watching).await;

        source.changes.notify();
        eventually("no second read", || source.reads() == 2).await;
        nothing_new(&mut watching).await;
    }

    #[tokio::test]
    async fn it_publishes_when_the_window_actually_moved() {
        let (registry, source) = registry_of();

        let mut watching = asking(&registry, "a");
        next_window(&mut watching).await;

        source.move_to(Window::new(vec![Row::new("a", "v2")]));
        let moved = next_window(&mut watching).await;

        assert_eq!(moved.rows[0].updated_at, "v2");
    }

    #[tokio::test]
    async fn a_burst_becomes_one_read() {
        let (registry, source) = registry_of();

        let mut watching = asking(&registry, "a");
        next_window(&mut watching).await;

        for _ in 0..50 {
            source.changes.notify();
            tokio::task::yield_now().await;
        }

        // One at subscription, one for the whole burst.
        eventually("no read for the burst", || source.reads() == 2).await;
        sleep(Duration::from_millis(80)).await;
        assert_eq!(source.reads(), 2, "the burst was not gathered");
    }

    // A read that failed is not a window that emptied: saying nothing leaves
    // the screen on what it had.
    #[tokio::test]
    async fn a_failed_read_publishes_nothing() {
        let (registry, source) = registry_of();

        let mut watching = asking(&registry, "a");
        next_window(&mut watching).await;

        source.broken.store(true, Ordering::SeqCst);
        source.move_to(Window::default());
        eventually("no second read", || source.reads() == 2).await;
        nothing_new(&mut watching).await;
    }

    // One change, every key: two shared reads of one source, and every change
    // reaches both — the defect Go's single wake channel had (0.7.0).
    #[tokio::test]
    async fn every_read_of_a_source_is_woken() {
        let (registry, source) = registry_of();

        let mut one = asking(&registry, "one");
        let mut two = asking(&registry, "two");
        next_window(&mut one).await;
        next_window(&mut two).await;

        for version in 2..=6 {
            source.move_to(Window::new(vec![Row::new("a", format!("v{version}"))]));
            assert_eq!(
                next_window(&mut one).await.rows[0].updated_at,
                format!("v{version}")
            );
            assert_eq!(
                next_window(&mut two).await.rows[0].updated_at,
                format!("v{version}")
            );
        }
        assert_eq!((source.reads_of("one"), source.reads_of("two")), (6, 6));
    }

    // The wake a read is given ends with it, or every filter ever typed would
    // stay followed.
    #[tokio::test]
    async fn a_stopped_read_releases_its_wake() {
        let (registry, source) = registry_of();

        let mut one = asking(&registry, "one");
        next_window(&mut one).await;
        let mut two = asking(&registry, "two");
        next_window(&mut two).await;
        eventually("two wakes", || source.changes.followers() == 2).await;

        drop(one);
        eventually("one wake left", || source.changes.followers() == 1).await;
        drop(two);
        eventually("no wake left", || source.changes.followers() == 0).await;
    }

    // A change landing while the first read runs is not lost: the wake was
    // registered before it.
    #[tokio::test]
    async fn a_change_during_the_first_read_wakes_the_next() {
        struct Slow {
            changes: Signal,
            version: Arc<AtomicUsize>,
        }
        impl Source for Slow {
            type Query = ();
            fn read_query(&self, _: &Value, _: &Opening) -> Result<(), String> {
                Ok(())
            }
            fn key(&self, _: &()) -> String {
                String::new()
            }
            fn wake(&self, _: &()) -> Wake {
                self.changes.wake()
            }
            async fn read(&self, _: &()) -> Result<Window, Error> {
                let version = self.version.load(Ordering::SeqCst);
                if version == 1 {
                    // The change lands while this read is under way.
                    self.version.store(2, Ordering::SeqCst);
                    self.changes.notify();
                }
                Ok(Window::new(vec![Row::new("a", format!("v{version}"))]))
            }
        }
        let registry = Registry::with_coalesce(Duration::from_millis(1));
        registry.register(
            "slow",
            Slow {
                changes: Signal::new(),
                version: Arc::new(AtomicUsize::new(1)),
            },
        );

        let mut watching = registry
            .watch("slow", &Value::Null, &Opening::default())
            .unwrap();
        let mut last = next_window(&mut watching).await;
        if last.rows[0].updated_at == "v1" {
            last = next_window(&mut watching).await;
        }
        assert_eq!(last.rows[0].updated_at, "v2");
    }

    #[tokio::test]
    async fn a_wake_that_ends_leaves_the_window_as_it_was() {
        struct Once;
        impl Source for Once {
            type Query = ();
            fn read_query(&self, _: &Value, _: &Opening) -> Result<(), String> {
                Ok(())
            }
            fn key(&self, _: &()) -> String {
                String::new()
            }
            fn wake(&self, _: &()) -> Wake {
                Wake::from_stream(stream::iter([()]))
            }
            async fn read(&self, _: &()) -> Result<Window, Error> {
                Ok(Window::new(vec![Row::new("a", "v1")]))
            }
        }
        let registry = Registry::with_coalesce(Duration::from_millis(1));
        registry.register("once", Once);

        let mut first = registry
            .watch("once", &Value::Null, &Opening::default())
            .unwrap();
        next_window(&mut first).await;
        sleep(Duration::from_millis(30)).await;
        let mut late = registry
            .watch("once", &Value::Null, &Opening::default())
            .unwrap();
        assert_eq!(next_window(&mut late).await.rows[0].id, "a");
    }
}
