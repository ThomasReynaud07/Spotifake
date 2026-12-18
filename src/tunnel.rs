//! Tunnel WebSocket → TCP vers le broker MQTT.
//!
//! Le broker n'accepte que du MQTT « brut » (port 1883) et un navigateur ne sait pas ouvrir de
//! socket TCP. Ce tunnel relaie donc, octet pour octet, ce que le navigateur envoie en WebSocket
//! vers le broker, et inversement. Le serveur ne lit ni ne modifie les paquets MQTT.
//!
//! La destination est fixée par la configuration : ce n'est pas un proxy ouvert.

use crate::config::Mqtt;
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

const MAX_MESSAGE: usize = 16 * 1024 * 1024;

pub async fn handler(ws: WebSocketUpgrade, State(target): State<Mqtt>) -> Response {
    ws.protocols(["mqtt"]).max_message_size(MAX_MESSAGE).on_upgrade(move |socket| run(socket, target))
}

async fn run(mut socket: WebSocket, target: Mqtt) {
    let stream = match timeout(Duration::from_secs(10), TcpStream::connect((target.host.as_str(), target.port))).await {
        Ok(Ok(stream)) => stream,
        _ => {
            let _ = socket.send(Message::Close(Some(CloseFrame { code: 1011, reason: "Broker injoignable".into() }))).await;
            return;
        }
    };
    let _ = stream.set_nodelay(true);
    relay(socket, stream).await;
}

/// Relaie les octets dans les deux sens jusqu'à ce que l'un des côtés se ferme.
/// Le contrôle de flux est naturel : on n'attend la lecture suivante qu'une fois l'écriture terminée.
pub async fn relay(socket: WebSocket, stream: TcpStream) {
    let (mut tcp_read, mut tcp_write) = stream.into_split();
    let (mut ws_tx, mut ws_rx) = socket.split();

    let to_browser = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match tcp_read.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws_tx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = ws_tx.close().await;
    };

    let to_broker = async {
        while let Some(Ok(message)) = ws_rx.next().await {
            match message {
                Message::Binary(data) => {
                    if tcp_write.write_all(&data).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = tcp_write.shutdown().await;
    };

    tokio::select! {
        _ = to_browser => {},
        _ = to_broker => {},
    }
}
