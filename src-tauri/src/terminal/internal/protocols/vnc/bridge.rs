//! Loopback WebSocket ↔ TCP bridge for VNC sessions.
//!
//! The frontend RFB client (noVNC) cannot open raw TCP sockets, so each VNC
//! session owns a WebSocket listener on 127.0.0.1 that splices the frontend
//! onto the VNC server's TCP stream. Access is gated by a per-session random
//! token in the URL query so no other local process can hijack the bridge.
//!
//! In "terminated" mode the backend already completed the RFB handshake with
//! the server; the bridge replays a synthetic security=None handshake to the
//! frontend and then splices bytes. In "passthrough" mode (server offers
//! only security types the backend cannot answer) the buffered server
//! handshake is replayed and the stream is forwarded untouched.

use bytes::{Buf, Bytes};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use crate::terminal::internal::{
    core::{SessionTransportRuntime, SessionWorkerEvent, TerminalSize, TransportCommand},
    loopback_bridge::{accept_bridge_client, bridge_write},
    transport_events::supervise_transport,
};

use super::handshake::ServerHandshake;

/// Bytes the frontend sends before the streams are spliced and that must be
/// swallowed because the backend already sent them to the server:
/// terminated mode = client version (12) + security selection (1) +
/// ClientInit (1); passthrough mode = client version (12).
const TERMINATED_CLIENT_PREAMBLE_LEN: usize = 14;
const PASSTHROUGH_CLIENT_PREAMBLE_LEN: usize = 12;

pub(super) struct VncSessionTransport {
    pub listener: TcpListener,
    pub token: String,
    pub server: TcpStream,
    pub handshake: ServerHandshake,
}

impl SessionTransportRuntime for VncSessionTransport {
    fn initial_size(&self) -> Option<TerminalSize> {
        None
    }

    fn spawn(
        self: Box<Self>,
        session_id: String,
        rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
        event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    ) {
        tokio::spawn(async move {
            log::debug!(target: "terminal.vnc", "vnc bridge actor started for session {session_id}");
            supervise_transport(&event_tx, run_bridge_actor(*self, rx, event_tx.clone())).await;
        });
    }
}

struct BridgeClient {
    ws: WebSocketStream<TcpStream>,
    swallow: usize,
}

async fn run_bridge_actor(
    transport: VncSessionTransport,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) {
    let VncSessionTransport {
        listener,
        token,
        mut server,
        handshake,
    } = transport;
    let passthrough = matches!(handshake, ServerHandshake::Passthrough(_));
    let _ = event_tx.try_send(SessionWorkerEvent::Ready);

    let mut client: Option<BridgeClient> = None;
    // Passthrough mode can only replay the server handshake once; a second
    // client cannot be re-negotiated with the real server.
    let mut passthrough_handshake_replayed = false;
    // Server bytes read while no frontend client is attached; delivered to the
    // next client after its (replayed) handshake.
    let mut pending_len = 0;
    let mut read_buffer = vec![0_u8; 64 * 1024];

    loop {
        tokio::select! {
            command = rx.recv() => {
                match command {
                    // Terminal writes/resizes do not apply to the video path;
                    // the RFB client talks to the server through this bridge.
                    Some(TransportCommand::Close) | None => break,
                    Some(_) => {}
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => match accept_bridge_client(stream, &token).await {
                        Ok(ws) => {
                            match prepare_client(
                                ws,
                                &handshake,
                                &read_buffer[..pending_len],
                                passthrough && passthrough_handshake_replayed,
                            )
                            .await
                            {
                                Ok(next) => {
                                    pending_len = 0;
                                    passthrough_handshake_replayed = true;
                                    client = Some(next);
                                }
                                Err(error) => log::warn!(target: "terminal.vnc", "vnc bridge client setup failed: {error}"),
                            }
                        }
                        Err(error) => log::warn!(target: "terminal.vnc", "vnc bridge websocket accept failed: {error}"),
                    },
                    Err(error) => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                            "VNC bridge listener failed: {error}"
                        )));
                        break;
                    }
                }
            }
            // 前端未接入时最多预读一块，后续通过 TCP 背压等待接入。
            read = server.read(&mut read_buffer), if pending_len == 0 => {
                match read {
                    Ok(0) => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Closed(Some(
                            "VNC server closed the connection".to_string(),
                        )));
                        break;
                    }
                    Ok(size) => {
                        if let Some(active) = client.as_mut() {
                            let payload = Bytes::copy_from_slice(&read_buffer[..size]);
                            // 转发可能只完成部分帧，继续复用会让新客户端从 RFB 消息中间开始。
                            if let Err(error) = bridge_write(active.ws.send(Message::Binary(payload))).await {
                                let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                                    "VNC frontend write failed: {error}"
                                )));
                                break;
                            }
                        } else {
                            pending_len = size;
                        }
                    }
                    Err(error) => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                            "VNC server connection failed: {error}"
                        )));
                        break;
                    }
                }
            }
            message = async { client.as_mut().expect("guarded by precondition").ws.next().await }, if client.is_some() => {
                match message {
                    Some(Ok(Message::Binary(data))) => {
                        let Some(active) = client.as_mut() else { continue };
                        let mut data = data;
                        if active.swallow > 0 {
                            let skip = active.swallow.min(data.len());
                            active.swallow -= skip;
                            data.advance(skip);
                        }
                        if !data.is_empty() && bridge_write(server.write_all(&data)).await.is_err() {
                            let _ = event_tx.try_send(SessionWorkerEvent::Failed(
                                "VNC server connection write failed".to_string(),
                            ));
                            break;
                        }
                    }
                    // The frontend closed (or errored). Terminated sessions
                    // stay alive for a re-attach; a passthrough session cannot
                    // redo the server-side handshake and ends here.
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        client = None;
                        if passthrough {
                            let _ = event_tx.try_send(SessionWorkerEvent::Closed(Some(
                                "VNC client disconnected".to_string(),
                            )));
                            break;
                        }
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    let _ = server.shutdown().await;
}

/// Sends the replayed handshake to a freshly connected frontend client and
/// returns the client state with the number of client preamble bytes to
/// swallow before splicing the streams.
async fn prepare_client(
    mut ws: WebSocketStream<TcpStream>,
    handshake: &ServerHandshake,
    pending_server_bytes: &[u8],
    passthrough_reattach: bool,
) -> Result<BridgeClient, String> {
    let swallow = match handshake {
        ServerHandshake::Terminated(terminated) => {
            // Emulate an RFB 3.8 server that requires no authentication; the
            // real handshake (including any password auth) already happened
            // between the backend and the server.
            send_binary(&mut ws, b"RFB 003.008\n").await?;
            send_binary(&mut ws, &[1, 1]).await?; // one security type: None
            send_binary(&mut ws, &[0, 0, 0, 0]).await?; // SecurityResult: OK
            send_binary(&mut ws, &terminated.server_init).await?;
            TERMINATED_CLIENT_PREAMBLE_LEN
        }
        ServerHandshake::Passthrough(buffered) => {
            if passthrough_reattach {
                return Err("passthrough VNC bridge cannot re-run the server handshake".to_string());
            }
            send_binary(&mut ws, buffered).await?;
            PASSTHROUGH_CLIENT_PREAMBLE_LEN
        }
    };
    if !pending_server_bytes.is_empty() {
        send_binary(&mut ws, pending_server_bytes).await?;
    }
    Ok(BridgeClient { ws, swallow })
}

async fn send_binary(ws: &mut WebSocketStream<TcpStream>, bytes: &[u8]) -> Result<(), String> {
    bridge_write(ws.send(Message::Binary(Bytes::copy_from_slice(bytes))))
        .await
        .map_err(|error| format!("failed to send handshake replay: {error}"))
}
