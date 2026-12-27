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

use bytes::{Buf, BufMut, Bytes, BytesMut};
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

const READ_SIZE: usize = 64 * 1024;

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
    if event_tx.send(SessionWorkerEvent::Ready).await.is_err() {
        return;
    }

    let mut buffer = BytesMut::with_capacity(READ_SIZE);
    let forwarding = async {
        loop {
            // 未接入时最多预读一块，握手失败不消耗已读数据。
            let mut incoming = std::pin::pin!(accept_bridge_client(&listener, &token));
            let ws = loop {
                tokio::select! {
                    accepted = &mut incoming => match accepted {
                        Ok(ws) => break ws,
                        Err(error) => return SessionWorkerEvent::Failed(format!("VNC bridge listener failed: {error}")),
                    },
                    read = read_server(&mut server, &mut buffer), if buffer.is_empty() => {
                        if let Err(end) = read {
                            return end;
                        }
                    }
                }
            };
            let BridgeClient { ws, mut swallow } = match prepare_client(ws, &handshake, &buffer)
                .await
            {
                Ok(client) => client,
                Err(error) => {
                    log::warn!(target: "terminal.vnc", "vnc bridge client setup failed: {error}");
                    continue;
                }
            };
            buffer.clear();
            let (mut sink, mut stream) = ws.split();
            let (mut reader, mut writer) = server.split();
            // 两个方向各自在写完一块后再读，避免慢速接收方阻塞反向输入。
            let downstream = async {
                loop {
                    if let Err(end) = read_server(&mut reader, &mut buffer).await {
                        return end;
                    }
                    let payload = buffer.split().freeze();
                    if let Err(error) = bridge_write(sink.send(Message::Binary(payload))).await {
                        return SessionWorkerEvent::Failed(format!(
                            "VNC frontend write failed: {error}"
                        ));
                    }
                }
            };
            let upstream = async {
                while let Some(Ok(message)) = stream.next().await {
                    match message {
                        Message::Binary(mut data) => {
                            let skip = swallow.min(data.len());
                            swallow -= skip;
                            data.advance(skip);
                            if !data.is_empty() {
                                bridge_write(writer.write_all(&data)).await?;
                            }
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
                Ok::<_, String>(())
            };
            {
                tokio::pin!(downstream);
                tokio::select! {
                    end = &mut downstream => return end,
                    result = upstream => if let Err(error) = result {
                        // 远端写失败时，仍允许在途的最后一帧完成 WebSocket 发送。
                        return tokio::time::timeout(std::time::Duration::from_millis(500), downstream)
                            .await.unwrap_or_else(|_| SessionWorkerEvent::Failed(format!("VNC server write failed: {error}")));
                    }
                }
            }
            // RFB 的帧边界、像素格式和压缩字典都由前端持有。即使当前没有在写，
            // 新客户端也不能复用旧字节流，必须重新建立 RFB 会话。
            return SessionWorkerEvent::Closed(Some("VNC client disconnected".into()));
        }
    };
    tokio::pin!(forwarding);
    loop {
        tokio::select! {
            command = rx.recv() => {
                if matches!(command, None | Some(TransportCommand::Close)) {
                    return;
                }
            }
            end = &mut forwarding => {
                let _ = event_tx.send(end).await;
                return;
            }
        }
    }
}

async fn read_server(
    server: &mut (impl tokio::io::AsyncRead + Unpin),
    buffer: &mut BytesMut,
) -> Result<(), SessionWorkerEvent> {
    buffer.reserve(READ_SIZE);
    match server.read_buf(&mut buffer.limit(READ_SIZE)).await {
        Ok(0) => Err(SessionWorkerEvent::Closed(Some(
            "VNC server closed the connection".into(),
        ))),
        Ok(_) => Ok(()),
        Err(error) => Err(SessionWorkerEvent::Failed(format!(
            "VNC server connection failed: {error}"
        ))),
    }
}

/// Sends the replayed handshake to a freshly connected frontend client and
/// returns the client state with the number of client preamble bytes to
/// swallow before splicing the streams.
async fn prepare_client(
    mut ws: WebSocketStream<TcpStream>,
    handshake: &ServerHandshake,
    pending_server_bytes: &[u8],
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

#[cfg(test)]
mod tests {
    use super::super::handshake::TerminatedHandshake;
    use super::*;
    use crate::terminal::internal::loopback_bridge::bind_loopback_bridge;

    #[tokio::test]
    async fn frontend_close_releases_idle_rfb_stream() {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let server = TcpStream::connect(remote.local_addr().unwrap())
                .await
                .unwrap();
            let (mut peer, _) = remote.accept().await.unwrap();
            let bridge = bind_loopback_bridge("vnc").await.unwrap();
            let socket = TcpStream::connect(bridge.listener.local_addr().unwrap())
                .await
                .unwrap();
            let transport = VncSessionTransport {
                listener: bridge.listener,
                token: bridge.token,
                server,
                handshake: ServerHandshake::Terminated(TerminatedHandshake {
                    server_init: vec![0; 24],
                    desktop_name: String::new(),
                    width: 1,
                    height: 1,
                }),
            };
            let (_commands, rx) = tokio::sync::mpsc::unbounded_channel();
            let (tx, mut events) = tokio::sync::mpsc::channel(1);
            let actor = run_bridge_actor(transport, rx, tx);
            let client = async {
                let (mut ws, _) = tokio_tungstenite::client_async(bridge.url, socket)
                    .await
                    .unwrap();
                for _ in 0..4 {
                    assert!(matches!(ws.next().await, Some(Ok(Message::Binary(_)))));
                }
                ws.close(None).await.unwrap();
                assert!(matches!(
                    events.recv().await,
                    Some(SessionWorkerEvent::Ready)
                ));
                assert!(matches!(
                    events.recv().await,
                    Some(SessionWorkerEvent::Closed(_))
                ));
                assert_eq!(peer.read(&mut [0; 1]).await.unwrap(), 0);
            };
            tokio::join!(actor, client);
        })
        .await
        .unwrap();
    }
}
