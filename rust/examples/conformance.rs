//! Stands up a Livewire server exposing exactly what the shared scenarios
//! expect, so the TypeScript conformance suite
//! (`packages/mock/test/rust-server.spec.ts`) can drive this implementation
//! over a real socket.
//!
//! A test fixture, not an example to copy: four sources, two commands, one
//! way to make the data change, and nothing else.
//!
//! ```text
//! cargo run --example conformance --features axum -- --addr 127.0.0.1:8080
//! ```
//!
//! Sources:
//!
//! - `rows`  a list whose newest row arrives at the top
//! - `still` a window that never changes
//! - `mine`  one row, who opened the socket (`?caller=` of its URL)
//! - `counted` a paged list, counted apart from reading it, and slower
//!
//! Commands `touch` and `announce`, and `POST /touch`, which makes an arrival
//! happen.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::Router;
use axum::http::StatusCode;
use axum::routing::post;
use livewire::{
    CountingSource, Error, Opening, Options, Registry, Row, Server, Signal, Source, Wake, Window,
    query,
};
use serde_json::{Value, json};

#[derive(Clone, Default)]
struct Feed {
    arrivals: Arc<AtomicU64>,
    changes: Signal,
}

impl Feed {
    fn touch(&self) {
        self.arrivals.fetch_add(1, Ordering::SeqCst);
        self.changes.notify();
    }
}

struct Rows(Feed);

impl Source for Rows {
    type Query = ();

    fn read_query(&self, _raw: &Value, _opening: &Opening) -> Result<(), String> {
        Ok(())
    }

    fn key(&self, _query: &()) -> String {
        String::new()
    }

    fn wake(&self, _query: &()) -> Wake {
        self.0.changes.wake()
    }

    async fn read(&self, _query: &()) -> Result<Window, Error> {
        let arrivals = self.0.arrivals.load(Ordering::SeqCst);
        // Newest first, so an arrival pushes the others down without changing
        // them — which is what checks that a row that only moved is not
        // re-sent.
        let mut rows: Vec<Row> = (1..=arrivals)
            .rev()
            .map(|index| Row::new(format!("new-{index}"), "v1"))
            .collect();
        rows.push(Row::new("r1", "v1"));
        rows.push(Row::new("r2", "v1"));
        Ok(Window::new(rows).total(arrivals + 2))
    }
}

struct Still(Feed);

impl Source for Still {
    type Query = ();

    fn read_query(&self, _raw: &Value, _opening: &Opening) -> Result<(), String> {
        Ok(())
    }

    fn key(&self, _query: &()) -> String {
        String::new()
    }

    fn wake(&self, _query: &()) -> Wake {
        self.0.changes.wake()
    }

    async fn read(&self, _query: &()) -> Result<Window, Error> {
        Ok(Window::new(vec![Row::new("always", "v1")]).total(1))
    }
}

/// Who opened the socket, whatever the query claims — SPEC §5.5.
struct Mine(Feed);

impl Source for Mine {
    type Query = String;

    fn read_query(&self, _raw: &Value, opening: &Opening) -> Result<String, String> {
        Ok(opening
            .query_param("caller")
            .filter(|caller| !caller.is_empty())
            .unwrap_or_else(|| "anonymous".to_owned()))
    }

    fn key(&self, caller: &String) -> String {
        caller.clone()
    }

    fn wake(&self, _caller: &String) -> Wake {
        self.0.changes.wake()
    }

    async fn read(&self, caller: &String) -> Result<Window, Error> {
        Ok(Window::new(vec![Row::new(caller.clone(), "v1")]).total(1))
    }
}

/// `rows` over a longer list, paged, whose total takes its time — SPEC §5.6.
struct Counted(Feed);

impl Counted {
    fn total(&self) -> u64 {
        self.0.arrivals.load(Ordering::SeqCst) + 5
    }
}

impl Source for Counted {
    type Query = (String, u64, u64);

    fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<Self::Query, String> {
        Ok((
            query::text(raw, "list").unwrap_or_default(),
            query::whole(raw, "offset", 0),
            query::limit(raw, "limit", 50),
        ))
    }

    fn key(&self, (list, offset, limit): &Self::Query) -> String {
        format!("{list}|{offset}|{limit}")
    }

    fn wake(&self, _query: &Self::Query) -> Wake {
        self.0.changes.wake()
    }

    async fn read(&self, query: &Self::Query) -> Result<Window, Error> {
        Ok(self.read_rows(query).await?.total(self.total()))
    }
}

impl CountingSource for Counted {
    async fn read_rows(&self, (_, offset, limit): &Self::Query) -> Result<Window, Error> {
        let arrivals = self.0.arrivals.load(Ordering::SeqCst);
        let ids = (1..=arrivals)
            .rev()
            .map(|index| format!("new-{index}"))
            .chain((1..=5).map(|index| format!("r{index}")));
        Ok(Window::new(
            ids.skip(*offset as usize)
                .take(*limit as usize)
                .map(|id| Row::new(id, "v1"))
                .collect(),
        ))
    }

    fn count_key(&self, (list, _, _): &Self::Query) -> String {
        list.clone()
    }

    async fn count(&self, _query: &Self::Query) -> Result<u64, Error> {
        tokio::time::sleep(Duration::from_millis(100)).await;
        Ok(self.total())
    }
}

#[tokio::main]
async fn main() {
    let address = std::env::args()
        .skip_while(|argument| argument != "--addr" && argument != "-addr")
        .nth(1)
        .unwrap_or_else(|| "127.0.0.1:0".to_owned());

    let feed = Feed::default();
    // No coalescing to speak of: these scenarios are about the protocol, not
    // about how long a burst gathers.
    let registry = Registry::with_coalesce(Duration::from_millis(1));
    registry.register("rows", Rows(feed.clone()));
    registry.register("still", Still(feed.clone()));
    registry.register("mine", Mine(feed.clone()));
    registry.register_counting("counted", Counted(feed.clone()));
    let server = Server::new(registry, Options::default());

    // What a level 2 server must expose for the suite — SPEC §6.
    let touched = feed.clone();
    server
        .registry()
        .handle("touch", move |_payload, _opening| {
            touched.touch();
            async { Ok(None) }
        });
    let notifier = server.clone();
    server
        .registry()
        .handle("announce", move |_payload, _opening| {
            notifier.notify("announcements", Some(json!({"said": "something happened"})));
            async { Ok(None) }
        });

    let app = Router::new()
        .route("/ws", livewire::axum::route(server))
        .route(
            "/touch",
            post(move || async move {
                feed.touch();
                StatusCode::NO_CONTENT
            }),
        );

    let listener = tokio::net::TcpListener::bind(&address)
        .await
        .expect("the address is free");
    // The port goes to stdout so a test runner that asked for :0 knows where
    // to connect.
    println!("listening {}", listener.local_addr().expect("bound"));
    axum::serve(listener, app).await.expect("the server runs");
}
