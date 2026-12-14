//! The axum adapter, over a real socket: the upgrade request reaches the
//! sources, and a refusal is a frame then a 1008 close.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use livewire::{
    Error, NOT_AUTHORISED, Opening, Options, Registry, Row, Server, Source, Wake, Window,
};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// One row: the session cookie and the tenant header of the upgrade.
struct Whoami;

impl Source for Whoami {
    type Query = String;

    fn read_query(&self, _raw: &Value, opening: &Opening) -> Result<String, String> {
        let session = opening.cookie("session").ok_or("no session")?;
        let tenant = opening.header("x-tenant").unwrap_or("none");
        Ok(format!("{session}/{tenant}"))
    }

    fn key(&self, query: &String) -> String {
        query.clone()
    }

    fn wake(&self, _query: &String) -> Wake {
        Wake::never()
    }

    async fn read(&self, query: &String) -> Result<Window, Error> {
        Ok(Window::new(vec![Row::new(query.clone(), "v1")]))
    }
}

async fn listening(options: Options) -> String {
    let registry = Registry::new();
    registry.register("whoami", Whoami);
    let server = Server::new(registry, options);
    let app = axum::Router::new().route("/live", livewire::axum::route(server));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("ws://{address}/live")
}

async fn next_text<S>(socket: &mut S) -> Value
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .expect("a frame arrives")
            .expect("the socket is open")
            .expect("the frame is readable");
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

#[tokio::test]
async fn the_upgrade_request_reaches_the_source() {
    let url = listening(Options::default()).await;
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("cookie", "theme=dark; session=s-42".parse().unwrap());
    request
        .headers_mut()
        .insert("x-tenant", "acme".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();

    let subscribe = json!({"event": "subscribe", "data": {"id": "a", "topic": "whoami"}});
    socket
        .send(Message::Text(subscribe.to_string().into()))
        .await
        .unwrap();

    let frame = next_text(&mut socket).await;
    assert_eq!(frame["event"], "update");
    assert_eq!(frame["data"]["type"], "snapshot");
    assert_eq!(
        frame["data"]["rows"],
        json!([{"id": "s-42/acme", "updatedAt": "v1"}])
    );
}

#[tokio::test]
async fn a_refused_socket_is_told_why_then_closed_with_1008() {
    let url = listening(
        Options::default().authorize(|opening| match opening.cookie("session") {
            Some(_) => Ok(()),
            None => Err("sign in first".to_owned()),
        }),
    )
    .await;
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();

    let frame = next_text(&mut socket).await;
    assert_eq!(
        frame,
        json!({"event": "update", "data": {"id": "connection", "type": "error", "reason": "sign in first"}})
    );

    let closing = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .expect("the socket closes");
    match closing {
        Some(Ok(Message::Close(Some(close)))) => {
            assert_eq!(close.code, CloseCode::from(NOT_AUTHORISED));
        }
        other => panic!("expected a close frame, got {other:?}"),
    }
}
