//! Live query synchronisation over one WebSocket: a client subscribes to a
//! question, receives its answer, then every answer after it.
//!
//! This is the Rust server of the contract in `packages/protocol/SPEC.md`.
//! That document is normative — where this code and the specification
//! disagree, the specification is right and this is a bug.
//!
//! # The pieces
//!
//! - A [`Source`] is one live list: it validates a query, says which queries
//!   share a read ([`Source::key`]), what wakes it ([`Source::wake`]) and reads
//!   the whole window ([`Source::read`]). One that is slow to count is a
//!   [`CountingSource`] as well, and its rows need not wait for its total.
//! - A [`Registry`] holds the sources by topic and the commands by name, and
//!   runs one shared read per distinct key.
//! - A [`Server`] turns sockets into subscriptions. It does not own a socket:
//!   [`Server::open`] answers a [`Connection`] fed with the text frames that
//!   arrive, and an [`Outbox`] of what to write back. [`serve`] drives the two
//!   over any `Stream` of text and any [`TextSink`]; the `axum` feature adds a
//!   ready-made route.
//!
//! ```no_run
//! use livewire::{Opening, Registry, Row, Server, Options, Signal, Source, Wake, Window};
//! use serde_json::Value;
//!
//! struct Queues { changes: Signal }
//!
//! impl Source for Queues {
//!     type Query = (u64, u64);
//!
//!     fn read_query(&self, raw: &Value, _opening: &Opening) -> Result<Self::Query, String> {
//!         Ok((livewire::query::whole(raw, "offset", 0), livewire::query::limit(raw, "limit", 50)))
//!     }
//!     fn key(&self, (offset, limit): &Self::Query) -> String { format!("{offset}:{limit}") }
//!     fn wake(&self, _query: &Self::Query) -> Wake { self.changes.wake() }
//!     async fn read(&self, _query: &Self::Query) -> Result<Window, livewire::Error> {
//!         Ok(Window::new(vec![Row::new("orders", "v1").with("depth", 12)]))
//!     }
//! }
//!
//! let registry = Registry::new();
//! registry.register("queues", Queues { changes: Signal::new() });
//! let server = Server::new(registry, Options::default());
//! ```

mod opening;
mod patch;
mod protocol;
pub mod query;
mod server;
mod window;

#[cfg(feature = "axum")]
pub mod axum;

pub use opening::Opening;
pub use protocol::{
    ACK_EVENT, COMMAND_EVENT, NOT_AUTHORISED, NOTIFY_EVENT, Row, SUBSCRIBE_EVENT,
    UNSUBSCRIBE_EVENT, UPDATE_EVENT, Window,
};
pub use server::{Connection, Options, Outbox, Outgoing, Server, TextSink, serve};
pub use window::{COALESCE_DEFAULT, CountingSource, Registry, Signal, Source, Wake};

/// What a read, a sink or a transport may fail with.
pub type Error = Box<dyn std::error::Error + Send + Sync>;
