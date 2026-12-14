//! An adapter for axum's WebSocket upgrade (feature `axum`).
//!
//! ```ignore
//! let app = axum::Router::new().route("/api/live", livewire::axum::route(server.clone()));
//! ```
//!
//! The upgrade request — headers, cookies, URL and the extensions earlier
//! layers attached — becomes the socket's [`Opening`].

use axum::extract::FromRequestParts;
use axum::extract::Request;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, get};
use futures_util::stream::{SplitSink, StreamExt};
use futures_util::{SinkExt, future};

use crate::{Error, Opening, Server, TextSink, serve};

/// A `GET` route that upgrades to a Livewire socket served by `server`.
pub fn route<S>(server: Server) -> MethodRouter<S>
where
    S: Clone + Send + Sync + 'static,
{
    get(move |request: Request| upgrade(server.clone(), request))
}

/// Upgrades one request to a Livewire socket served by `server`.
///
/// For a handler of one's own: it answers the response the upgrade needs,
/// and serves the socket once it is open.
pub async fn upgrade(server: Server, request: Request) -> Response {
    let (mut parts, _body) = request.into_parts();
    let upgrade = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection.into_response(),
    };
    let opening = Opening::from(parts);
    upgrade.on_upgrade(move |socket| async move {
        let (writer, reader) = socket.split();
        // Text frames only; the end of the socket — a close frame or an error
        // — ends the stream.
        let incoming = reader
            .take_while(|message| {
                future::ready(
                    matches!(message, Ok(message) if !matches!(message, Message::Close(_))),
                )
            })
            .filter_map(|message| {
                future::ready(match message {
                    Ok(Message::Text(text)) => Some(text.as_str().to_owned()),
                    _ => None,
                })
            });
        serve(&server, opening, incoming, Writer(writer)).await;
    })
}

struct Writer(SplitSink<WebSocket, Message>);

impl TextSink for Writer {
    async fn send(&mut self, text: String) -> Result<(), Error> {
        Ok(self.0.send(Message::Text(text.into())).await?)
    }

    async fn close(&mut self, code: u16, reason: String) {
        let frame = CloseFrame {
            code,
            reason: reason.into(),
        };
        let _ = self.0.send(Message::Close(Some(frame))).await;
        let _ = self.0.close().await;
    }
}
