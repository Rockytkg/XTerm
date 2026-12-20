//! RDP 会话 actor：驱动 IronRDP 会话状态机，并通过回环 WebSocket 桥与前端通信。
//!
//! 与 VNC 的字节透传桥不同，RDP 的协议状态机完全在后端：IronRDP 解码图形更新到
//! 帧缓冲，脏矩形经桥帧协议（见 `codec.rs`）推给前端渲染；前端的键鼠/缩放/剪贴板
//! 消息在这里转成 RDP 输入 PDU 写回服务器。前端断开只影响推帧，RDP 会话继续消费，
//! 重连时重发 Hello + 全帧。

use std::collections::VecDeque;
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use ironrdp::cliprdr::backend::CliprdrBackend;
use ironrdp::cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest,
    FileContentsResponse, FormatDataRequest, FormatDataResponse, LockDataId,
    OwnedFormatDataResponse,
};
use ironrdp::cliprdr::CliprdrClient;
use ironrdp::connector::connection_activation::{
    ConnectionActivationFactory, ConnectionActivationState,
};
use ironrdp::connector::{ConnectionResult, DesktopSize};
use ironrdp::core::WriteBuf;
use ironrdp::displaycontrol::pdu::MonitorLayoutEntry;
use ironrdp::graphics::image_processing::PixelFormat;
use ironrdp::input::{
    Database as InputDatabase, MouseButton, MousePosition, Operation, Scancode, WheelRotations,
};
use ironrdp::pdu::geometry::{InclusiveRectangle, Rectangle as _};
use ironrdp::pdu::input::fast_path::FastPathInputEvent;
use ironrdp::session::image::DecodedImage;
use ironrdp::session::{ActiveStage, ActiveStageBuilder, ActiveStageOutput};
use ironrdp_tokio::{FramedWrite as _, TokioFramed};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Instant;
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use crate::terminal::internal::{
    core::{SessionTransportRuntime, SessionWorkerEvent, TerminalSize, TransportCommand},
    loopback_bridge::{accept_bridge_client, bridge_write},
    transport_events::supervise_transport,
};

use super::codec::{encode_frame, ClientMessage, ServerMessage};

/// TLS 升级后的 RDP 连接帧封装类型。
pub(super) type RdpFramed = TokioFramed<ironrdp_tls::TlsStream<TcpStream>>;

/// 桥客户端首帧（全帧可达数 MB）发送的上限；客户端停滞时超时丢弃，
/// 避免阻塞会话主循环（WS 握手本身在 `accept_bridge_client` 内另有超时）。
const BRIDGE_SETUP_TIMEOUT: Duration = Duration::from_secs(5);

/// Deactivation-Reactivation 序列总时长上限；正常只有几个 PDU，
/// 对端不应答时不能无限等待。
const REACTIVATION_TIMEOUT: Duration = Duration::from_secs(10);

/// 剪贴板后端发给会话 actor 的事件。backend 嵌在 CLIPRDR SVC 处理器内，
/// 没有网络写权限，由 actor 在每个 PDU 处理完后按序取走回调结果。
enum ClipboardEvent {
    /// 远端剪贴板出现文本格式 → 发起 paste 取回内容。
    InitiatePaste(ClipboardFormatId),
    /// 远端请求本地剪贴板数据 → 提交文本响应。
    FormatData(OwnedFormatDataResponse),
    /// 远端文本已取回 → 推给前端。
    RemoteText(String),
    ResponseReceived,
}

// CLIPRDR 响应不含请求 ID。等待期间再发生复制，只保留最新格式。
#[derive(Default)]
enum PasteState {
    #[default]
    Idle,
    Waiting(ClipboardFormatId),
    Superseded(Option<ClipboardFormatId>),
}

/// 文本剪贴板后端：只做 CF_UNICODETEXT/CF_TEXT 双向同步，文件复制等
/// 能力不声明、不处理。远端复制文本时主动发起 paste 取回并推给前端；
/// 本地文本由 actor 写入，远端请求时应答。
#[derive(Default)]
pub(super) struct BridgeClipboardBackend {
    events: VecDeque<ClipboardEvent>,
    local_text: Option<String>,
    paste: PasteState,
}

impl BridgeClipboardBackend {
    fn expire_paste(&mut self) {
        if matches!(self.paste, PasteState::Waiting(_)) {
            self.paste = PasteState::Superseded(None);
        }
        log::warn!(target: "terminal.rdp", "clipboard response timed out, discarding late response");
    }

    fn request_text(&mut self, format: Option<ClipboardFormatId>) {
        if let Some(format) = format {
            self.paste = PasteState::Waiting(format);
            self.events.push_back(ClipboardEvent::InitiatePaste(format));
        }
    }
}

impl std::fmt::Debug for BridgeClipboardBackend {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("BridgeClipboardBackend")
    }
}

ironrdp::core::impl_as_any!(BridgeClipboardBackend);

impl CliprdrBackend for BridgeClipboardBackend {
    fn temporary_directory(&self) -> &str {
        // 文本同步不涉及临时文件。
        ""
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::empty()
    }

    fn on_ready(&mut self) {}

    fn on_request_format_list(&mut self) {
        // 剪贴板内容变化由前端经桥消息驱动，这里不主动采集本地剪贴板。
    }

    fn on_process_negotiated_capabilities(
        &mut self,
        capabilities: ClipboardGeneralCapabilityFlags,
    ) {
        log::debug!(target: "terminal.rdp", "cliprdr negotiated capabilities: {capabilities:?}");
    }

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        let format = [
            ClipboardFormatId::CF_UNICODETEXT,
            ClipboardFormatId::CF_TEXT,
        ]
        .into_iter()
        .find(|id| available_formats.iter().any(|format| format.id() == *id));
        if matches!(self.paste, PasteState::Idle) {
            self.request_text(format);
        } else {
            self.paste = PasteState::Superseded(format);
        }
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        let text = self.local_text.as_deref();
        let response = match (request.format, text) {
            (ClipboardFormatId::CF_UNICODETEXT, Some(text)) => {
                OwnedFormatDataResponse::new_unicode_string(text)
            }
            (ClipboardFormatId::CF_TEXT, Some(text)) => OwnedFormatDataResponse::new_string(text),
            _ => OwnedFormatDataResponse::new_error(),
        };
        self.events.push_back(ClipboardEvent::FormatData(response));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        self.events.push_back(ClipboardEvent::ResponseReceived);
        let format = match std::mem::take(&mut self.paste) {
            PasteState::Idle => return,
            PasteState::Waiting(format) => format,
            PasteState::Superseded(next) => {
                self.request_text(next);
                return;
            }
        };
        if response.is_error() {
            return;
        }
        let decoded = match format {
            ClipboardFormatId::CF_TEXT => response.to_string().ok(),
            _ => response.to_unicode_string().ok(),
        };
        if let Some(text) = decoded {
            self.events.push_back(ClipboardEvent::RemoteText(text));
        }
    }

    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}

    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}

    fn on_lock(&mut self, _data_id: LockDataId) {}

    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

pub(super) struct RdpSessionTransport {
    pub listener: TcpListener,
    pub token: String,
    pub framed: RdpFramed,
    pub connection_result: ConnectionResult,
}

impl SessionTransportRuntime for RdpSessionTransport {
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
            log::debug!(target: "terminal.rdp", "rdp session actor started for session {session_id}");
            supervise_transport(&event_tx, run_session_actor(*self, rx, event_tx.clone())).await;
        });
    }
}

enum Output<T> {
    Frame(T),
    Drain(tokio::sync::oneshot::Sender<()>),
}

/// 每个方向只有一个写任务。发送方拿到额度即可继续读，退出时显式排空或取消。
struct OrderedWriter<T> {
    tx: tokio::sync::mpsc::Sender<Output<T>>,
    task: tokio::task::JoinHandle<()>,
}

impl<T: Send + 'static> OrderedWriter<T> {
    fn new<S>(sink: S, capacity: usize) -> Self
    where
        S: futures_util::Sink<T> + Send + 'static,
        S::Error: std::fmt::Display + Send,
    {
        let (tx, mut rx) = tokio::sync::mpsc::channel(capacity);
        let task = tokio::spawn(async move {
            tokio::pin!(sink);
            while let Some(message) = rx.recv().await {
                match message {
                    Output::Frame(frame) => {
                        if let Err(error) = bridge_write(sink.send(frame)).await {
                            log::warn!(target: "terminal.rdp", "rdp write failed: {error}");
                            return;
                        }
                    }
                    Output::Drain(reply) => {
                        let _ = reply.send(());
                    }
                }
            }
        });
        Self { tx, task }
    }

    async fn send(&self, frame: T) -> Result<(), String> {
        bridge_write(self.tx.send(Output::Frame(frame))).await
    }

    async fn drain(&self) -> Result<(), String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        bridge_write(self.tx.send(Output::Drain(tx))).await?;
        bridge_write(rx).await
    }
}

impl<T> Drop for OrderedWriter<T> {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct RdpClient {
    ws: futures_util::stream::SplitStream<WebSocketStream<TcpStream>>,
    writer: OrderedWriter<Message>,
}

impl RdpClient {
    fn new(ws: WebSocketStream<TcpStream>) -> Self {
        let (sink, ws) = ws.split();
        Self {
            ws,
            writer: OrderedWriter::new(sink, 1),
        }
    }

    async fn next(&mut self) -> Option<Result<Message, tokio_tungstenite::tungstenite::Error>> {
        tokio::select! {
            message = self.ws.next() => message,
            _ = self.writer.tx.closed() => None,
        }
    }
}

type RdpReader = TokioFramed<tokio::io::ReadHalf<ironrdp_tls::TlsStream<TcpStream>>>;

/// 保留握手已读到的字节；普通输入和重新激活 PDU 在同一个 FIFO 内发送。
fn split_network<S>(
    framed: TokioFramed<S>,
) -> (TokioFramed<tokio::io::ReadHalf<S>>, OrderedWriter<Vec<u8>>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Sync + Unpin + 'static,
{
    let (reader, writer) = ironrdp_tokio::split_tokio_framed(framed);
    let sink = futures_util::sink::unfold(writer, |mut writer, frame: Vec<u8>| async move {
        writer.write_all(&frame).await?;
        Ok::<_, std::io::Error>(writer)
    });
    (reader, OrderedWriter::new(sink, 8))
}

async fn run_session_actor(
    transport: RdpSessionTransport,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) {
    let RdpSessionTransport {
        listener,
        token,
        framed,
        connection_result,
    } = transport;

    let (mut reader, network) = split_network(framed);
    let desktop = connection_result.desktop_size;
    let mut image = DecodedImage::new(PixelFormat::RgbA32, desktop.width, desktop.height);
    let mut active = ActiveStageBuilder {
        static_channels: connection_result.static_channels,
        user_channel_id: connection_result.user_channel_id,
        io_channel_id: connection_result.io_channel_id,
        message_channel_id: connection_result.message_channel_id,
        share_id: connection_result.share_id,
        compression_type: connection_result.compression_type,
        enable_server_pointer: connection_result.enable_server_pointer,
        pointer_software_rendering: connection_result.pointer_software_rendering,
    }
    .build();
    let activation_factory = connection_result.activation_factory;
    let mut input_db = InputDatabase::new();
    let mut client: Option<RdpClient> = None;
    // 动态分辨率请求在 Display Control DVC 握手完成前会被 encode_resize 丢弃；
    // 缓存最近一次请求，每处理完一个服务器 PDU 后重试，保证首次 resize 不丢。
    let mut pending_resize: Option<(u32, u32)> = None;
    let mut state = ActorState {
        dirty: Vec::new(),
        next_frame: Instant::now(),
        paste_deadline: None,
        clipboard_stalled: false,
        reader: &mut reader,
        network: &network,
        active: &mut active,
        image: &mut image,
        input_db: &mut input_db,
        activation_factory: &activation_factory,
        client: &mut client,
        pending_resize: &mut pending_resize,
        event_tx: &event_tx,
    };
    if !state.drain_clipboard().await {
        return;
    }
    let _ = event_tx.try_send(SessionWorkerEvent::Ready);

    let mut incoming = std::pin::pin!(accept_bridge_client(&listener, &token));
    loop {
        if state.dirty.len() >= 512 && !state.flush_frame().await {
            break;
        }
        let paste_deadline = state.paste_deadline;
        tokio::select! {
            _ = async { tokio::time::sleep_until(paste_deadline.unwrap()).await }, if paste_deadline.is_some() => {
                // 响应无序号，超时后不能把迟到的数据当作下一次请求的响应。
                state.paste_deadline = None;
                if let Some(backend) = state.active.get_svc_processor_mut::<CliprdrClient>()
                    .and_then(|channel| channel.downcast_backend_mut::<BridgeClipboardBackend>()) {
                    backend.expire_paste();
                    if !state.set_clipboard_stalled(true).await { break; }
                }
            }
            _ = tokio::time::sleep_until(state.next_frame), if !state.dirty.is_empty() => {
                if !state.flush_frame().await {
                    break;
                }
            }
            command = rx.recv() => {
                match command {
                    Some(TransportCommand::Close) | None => {
                        // 尽力发 Shutdown Request 让服务器正常注销；失败无所谓，连接随即关闭。
                        if let Ok(outputs) = state.active.graceful_shutdown() {
                            for output in outputs {
                                if let ActiveStageOutput::ResponseFrame(frame) = output {
                                    let _ = network.send(frame).await;
                                }
                            }
                        }
                        let _ = network.drain().await;
                        break;
                    }
                    // 终端写/字符 resize 不适用于图形会话；输入全部走桥协议。
                    Some(_) => {}
                }
            }
            accepted = &mut incoming => {
                incoming.set(accept_bridge_client(&listener, &token));
                match accepted {
                    Ok(ws) => {
                        let mut next = RdpClient::new(ws);
                        let setup = tokio::time::timeout(
                            BRIDGE_SETUP_TIMEOUT,
                            send_hello_and_full_frame(&mut next, state.image),
                        );
                        match setup.await {
                            Ok(Ok(())) => {
                                state.dirty.clear();
                                if state.client.take().is_some() && !state.release_all_input().await {
                                    break;
                                }
                                if state.clipboard_stalled && send_message(&mut next, &ServerMessage::ClipboardStalled(true)).await.is_err() {
                                    continue;
                                }
                                *state.client = Some(next);
                            }
                            Ok(Err(error)) => log::warn!(target: "terminal.rdp", "rdp bridge client setup failed: {error}"),
                            Err(_) => log::warn!(target: "terminal.rdp", "rdp bridge client setup timed out"),
                        }
                    }
                    Err(error) => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                            "RDP bridge listener failed: {error}"
                        )));
                        break;
                    }
                }
            }
            _ = network.tx.closed() => {
                state.fail("RDP network writer stopped".into());
                break;
            }
            read = state.reader.read_pdu() => {
                match read {
                    Ok((action, frame)) => {
                        match state.active.process(state.image, action, &frame, state.reader.last_read_at()) {
                            Ok(outputs) => {
                                if !state.handle_outputs(outputs).await || !state.drain_clipboard().await {
                                    break;
                                }
                                // 服务器 PDU 可能完成了 DVC 握手，趁机补发缓存的 resize。
                                if !state.flush_pending_resize().await {
                                    break;
                                }
                            }
                            Err(error) => {
                                let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                                    "RDP session processing failed: {error}"
                                )));
                                break;
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Closed(Some(
                            "RDP server closed the connection".to_string(),
                        )));
                        break;
                    }
                    Err(error) => {
                        let _ = event_tx.try_send(SessionWorkerEvent::Failed(format!(
                            "RDP connection failed: {error}"
                        )));
                        break;
                    }
                }
            }
            message = async { state.client.as_mut().expect("guarded by precondition").next().await }, if state.client.is_some() => {
                match message {
                    Some(Ok(Message::Binary(data))) => {
                        match ClientMessage::decode(&data) {
                            Ok(message) => {
                                if !state.handle_client_message(message).await {
                                    break;
                                }
                            }
                            Err(error) => {
                                log::debug!(target: "terminal.rdp", "ignoring malformed bridge message: {error}");
                            }
                        }
                    }
                    // 前端断开/出错：会话继续存活，重连时重发 Hello + 全帧。
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        state.dirty.clear();
                        *state.client = None;
                        // 浏览器断开后不会再发送 keyup/pointerup；清理数据库状态并
                        // 把释放事件发给服务器，避免重连前远端仍卡住输入。
                        if !state.release_all_input().await {
                            break;
                        }
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    log::debug!(target: "terminal.rdp", "rdp session actor stopped");
}

/// 会话主循环各处理函数共享的可变状态束，避免在长调用链上逐层透传参数。
struct ActorState<'a> {
    dirty: Vec<InclusiveRectangle>,
    next_frame: Instant,
    paste_deadline: Option<Instant>,
    clipboard_stalled: bool,
    reader: &'a mut RdpReader,
    network: &'a OrderedWriter<Vec<u8>>,
    active: &'a mut ActiveStage,
    image: &'a mut DecodedImage,
    input_db: &'a mut InputDatabase,
    activation_factory: &'a ConnectionActivationFactory,
    client: &'a mut Option<RdpClient>,
    pending_resize: &'a mut Option<(u32, u32)>,
    event_tx: &'a tokio::sync::mpsc::Sender<SessionWorkerEvent>,
}

impl ActorState<'_> {
    /// 在事件通道关闭前保留具体失败原因。
    fn fail(&self, message: String) -> bool {
        let _ = self.event_tx.try_send(SessionWorkerEvent::Failed(message));
        false
    }

    /// 处理一次 `ActiveStage::process` 的输出；返回 false 表示会话应结束。
    async fn handle_outputs(&mut self, outputs: Vec<ActiveStageOutput>) -> bool {
        for output in outputs {
            match output {
                ActiveStageOutput::ResponseFrame(frame) => {
                    if let Err(error) = self.network.send(frame).await {
                        return self.fail(format!("RDP connection write failed: {error}"));
                    }
                }
                ActiveStageOutput::GraphicsUpdate(rect) => {
                    if self.client.is_some() {
                        queue_update(
                            &mut self.dirty,
                            rect,
                            self.image.width(),
                            self.image.height(),
                        );
                    }
                }
                ActiveStageOutput::Terminate(reason) => {
                    let description = reason.description();
                    if let Some(active_client) = self.client.as_mut() {
                        let _ = send_message(
                            active_client,
                            &ServerMessage::Disconnect(description.clone()),
                        )
                        .await;
                        let _ = active_client.writer.drain().await;
                    }
                    let _ = self
                        .event_tx
                        .try_send(SessionWorkerEvent::Closed(Some(description)));
                    return false;
                }
                ActiveStageOutput::DeactivateAll => {
                    self.dirty.clear();
                    // 服务器要求重新激活（典型触发：我们发了动态分辨率请求）。
                    match run_deactivation_reactivation(
                        self.reader,
                        self.network,
                        self.activation_factory,
                    )
                    .await
                    {
                        Ok((desktop_size, share_id)) => {
                            self.active.set_share_id(share_id);
                            if desktop_size.width != self.image.width()
                                || desktop_size.height != self.image.height()
                            {
                                *self.image = DecodedImage::new(
                                    PixelFormat::RgbA32,
                                    desktop_size.width,
                                    desktop_size.height,
                                );
                                if let Some(active_client) = self.client.as_mut() {
                                    if let Err(error) = send_message(
                                        active_client,
                                        &ServerMessage::Resize {
                                            width: desktop_size.width,
                                            height: desktop_size.height,
                                        },
                                    )
                                    .await
                                    {
                                        log::warn!(target: "terminal.rdp", "rdp bridge resize notify failed: {error}");
                                        *self.client = None;
                                    }
                                }
                            }
                            if let Some(active_client) = self.client.as_mut() {
                                if let Err(error) = send_full_frame(active_client, self.image).await
                                {
                                    log::warn!(target: "terminal.rdp", "rdp bridge frame send failed: {error}");
                                    *self.client = None;
                                }
                            }
                        }
                        Err(error) => {
                            return self.fail(error);
                        }
                    }
                }
                ActiveStageOutput::ServerRedirection(_) => {
                    return self.fail("RDP server redirection is unsupported".into());
                }
                ActiveStageOutput::AutoReconnectFailed => {
                    return self.fail("RDP automatic reconnection failed".into());
                }
                // 软件指针已合成到帧缓冲；单桌面桥不转发 RemoteApp、音频及状态通知。
                ActiveStageOutput::PointerDefault
                | ActiveStageOutput::PointerHidden
                | ActiveStageOutput::PointerPosition { .. }
                | ActiveStageOutput::PointerBitmap(_)
                | ActiveStageOutput::MultitransportRequest(_)
                | ActiveStageOutput::MonitorLayout(_)
                | ActiveStageOutput::WindowingOrders(_)
                | ActiveStageOutput::WindowSurfaceUpdates(_)
                | ActiveStageOutput::SaveSessionInfo { .. }
                | ActiveStageOutput::SessionId(_)
                | ActiveStageOutput::AutoReconnectCookie(_)
                | ActiveStageOutput::LogonErrors(_)
                | ActiveStageOutput::KeyboardIndicators(_)
                | ActiveStageOutput::KeyboardImeStatus(_)
                | ActiveStageOutput::PlaySound(_)
                | ActiveStageOutput::ServerStatus(_)
                | ActiveStageOutput::AutoDetect(_) => {}
            }
        }
        true
    }

    async fn flush_frame(&mut self) -> bool {
        let Some(client) = self.client.as_mut() else {
            self.dirty.clear();
            return true;
        };
        let started = Instant::now();
        let result = send_dirty_rects(client, self.image, &self.dirty).await;
        self.dirty.clear();
        // 空闲后的首次更新立即发送；连续更新时按实际编码和写入耗时降频。
        let interval =
            (started.elapsed() * 2).clamp(Duration::from_millis(16), Duration::from_millis(100));
        self.next_frame = started + interval;
        if let Err(error) = result {
            log::warn!(target: "terminal.rdp", "rdp bridge frame send failed: {error}");
            *self.client = None;
            return self.release_all_input().await;
        }
        true
    }

    /// 处理前端桥消息；返回 false 表示会话应结束。
    async fn handle_client_message(&mut self, message: ClientMessage) -> bool {
        match message {
            ClientMessage::PointerMove { x, y } => {
                self.apply_input(vec![Operation::MouseMove(MousePosition { x, y })])
                    .await
            }
            ClientMessage::PointerButton { button, pressed } => {
                let Some(button) = map_mouse_button(button) else {
                    return true;
                };
                let operation = if pressed {
                    Operation::MouseButtonPressed(button)
                } else {
                    Operation::MouseButtonReleased(button)
                };
                self.apply_input(vec![operation]).await
            }
            ClientMessage::Wheel { delta } => {
                // MS-RDPBCGR 的 WheelRotationMask 以 WHEEL_DELTA(120) 为一格，且是
                // 9-bit 有符号域 [-256, 255]（ironrdp-pdu 编码时校验该范围）。
                let rotation_units = delta.saturating_mul(120).clamp(-256, 255);
                self.apply_input(vec![Operation::WheelRotations(WheelRotations {
                    is_vertical: true,
                    rotation_units,
                })])
                .await
            }
            ClientMessage::Key {
                scancode,
                pressed,
                extended,
            } => {
                // ironrdp 的扩展键约定为 0xE000 前缀位。
                let code = if extended {
                    scancode | 0xE000
                } else {
                    scancode
                };
                let scancode = Scancode::from_u16(code);
                let operation = if pressed {
                    Operation::KeyPressed(scancode)
                } else {
                    Operation::KeyReleased(scancode)
                };
                self.apply_input(vec![operation]).await
            }
            ClientMessage::ResizeRequest { width, height } => {
                *self.pending_resize = Some(MonitorLayoutEntry::adjust_display_size(
                    u32::from(width),
                    u32::from(height),
                ));
                self.flush_pending_resize().await
            }
            ClientMessage::ClipboardText(text) => {
                let Some(cliprdr) = self.active.get_svc_processor_mut::<CliprdrClient>() else {
                    return true;
                };
                let Some(backend) = cliprdr.downcast_backend_mut::<BridgeClipboardBackend>() else {
                    return true;
                };
                // 本地复制也会取代尚未返回的远端内容。
                if !matches!(backend.paste, PasteState::Idle) {
                    backend.paste = PasteState::Superseded(None);
                }
                backend.local_text = Some(text);
                let messages = match cliprdr
                    .initiate_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)])
                {
                    Ok(messages) => messages,
                    Err(error) => {
                        log::warn!(target: "terminal.rdp", "cliprdr initiate copy failed: {error}");
                        return true;
                    }
                };
                self.write_svc_messages(messages).await
            }
        }
    }

    /// 处理剪贴板 backend 事件；返回 false 表示会话应结束。
    async fn drain_clipboard(&mut self) -> bool {
        while let Some(event) = self
            .active
            .get_svc_processor_mut::<CliprdrClient>()
            .and_then(|channel| channel.downcast_backend_mut::<BridgeClipboardBackend>())
            .and_then(|backend| backend.events.pop_front())
        {
            if !self.handle_clipboard_event(event).await {
                return false;
            }
        }
        true
    }

    async fn set_clipboard_stalled(&mut self, stalled: bool) -> bool {
        if self.clipboard_stalled != stalled {
            self.clipboard_stalled = stalled;
            return self
                .send_clipboard(ServerMessage::ClipboardStalled(stalled))
                .await;
        }
        true
    }

    async fn send_clipboard(&mut self, message: ServerMessage) -> bool {
        if let Some(client) = self.client.as_mut() {
            if let Err(error) = send_message(client, &message).await {
                log::warn!(target: "terminal.rdp", "clipboard delivery failed: {error}");
                *self.client = None;
                return self.release_all_input().await;
            }
        }
        true
    }

    async fn handle_clipboard_event(&mut self, event: ClipboardEvent) -> bool {
        match event {
            ClipboardEvent::InitiatePaste(format) => {
                let Some(cliprdr) = self.active.get_svc_processor_mut::<CliprdrClient>() else {
                    return true;
                };
                match cliprdr.initiate_paste(format) {
                    Ok(messages) => {
                        self.paste_deadline = Some(Instant::now() + Duration::from_secs(10));
                        self.write_svc_messages(messages).await
                    }
                    Err(error) => {
                        if let Some(backend) =
                            cliprdr.downcast_backend_mut::<BridgeClipboardBackend>()
                        {
                            backend.paste = PasteState::Idle;
                        }
                        log::warn!(target: "terminal.rdp", "cliprdr initiate paste failed: {error}");
                        true
                    }
                }
            }
            ClipboardEvent::FormatData(response) => {
                let Some(cliprdr) = self.active.get_svc_processor_mut::<CliprdrClient>() else {
                    return true;
                };
                match cliprdr.submit_format_data(response) {
                    Ok(messages) => self.write_svc_messages(messages).await,
                    Err(error) => {
                        log::warn!(target: "terminal.rdp", "cliprdr submit format data failed: {error}");
                        true
                    }
                }
            }
            ClipboardEvent::ResponseReceived => {
                self.paste_deadline = None;
                self.set_clipboard_stalled(false).await
            }
            ClipboardEvent::RemoteText(text) => {
                self.send_clipboard(ServerMessage::ClipboardText(text))
                    .await
            }
        }
    }

    async fn write_svc_messages(
        &mut self,
        messages: ironrdp::svc::SvcProcessorMessages<CliprdrClient>,
    ) -> bool {
        let frame = match self.active.process_svc_processor_messages(messages) {
            Ok(frame) => frame,
            Err(error) => {
                return self.fail(format!("cliprdr message encode failed: {error}"));
            }
        };
        if frame.is_empty() {
            return true;
        }
        match self.network.send(frame).await {
            Ok(()) => true,
            Err(error) => self.fail(format!("RDP connection write failed: {error}")),
        }
    }

    /// 应用一批输入操作并写回 fast-path 输入帧；指针移动会改动帧缓冲，
    /// 产出的脏矩形随批推给前端。返回 false 表示会话应结束。
    async fn apply_input(&mut self, operations: Vec<Operation>) -> bool {
        let events = self.input_db.apply(operations);
        self.apply_input_events(&events).await
    }

    async fn release_all_input(&mut self) -> bool {
        let events = self.input_db.release_all();
        self.apply_input_events(&events).await
    }

    async fn apply_input_events(&mut self, events: &[FastPathInputEvent]) -> bool {
        if events.is_empty() {
            return true;
        }
        let outputs = match self.active.process_fastpath_input(self.image, events) {
            Ok(outputs) => outputs,
            Err(error) => {
                log::warn!(target: "terminal.rdp", "RDP input processing failed: {error}");
                return true;
            }
        };
        self.handle_outputs(outputs).await
    }

    /// 尝试下发缓存的动态分辨率请求；Display Control DVC 未就绪时保留 pending
    /// 等待下次重试。返回 false 表示会话应结束。
    async fn flush_pending_resize(&mut self) -> bool {
        let Some((width, height)) = *self.pending_resize else {
            return true;
        };
        match self.active.encode_resize(width, height, None, None) {
            // DVC 未握手完成（或服务器不支持）：保留待重试。
            None => true,
            Some(Ok(bytes)) => {
                *self.pending_resize = None;
                match self.network.send(bytes).await {
                    Ok(()) => true,
                    Err(error) => self.fail(format!("RDP connection write failed: {error}")),
                }
            }
            // 编码错误不会自愈（尺寸已被 adjust_display_size 钳制），丢弃。
            Some(Err(error)) => {
                log::warn!(target: "terminal.rdp", "RDP resize request encode failed: {error}");
                *self.pending_resize = None;
                true
            }
        }
    }
}

/// Deactivation-Reactivation 序列：服务器接受了新的显示器布局后重新交换
/// 能力并完成 finalize。期间独占读端，写入仍经同一个网络队列。整个过程通常
/// 只有几个 PDU；对端不应答时超时按会话失败处理，避免 actor 永久挂起。
async fn run_deactivation_reactivation(
    reader: &mut RdpReader,
    network: &OrderedWriter<Vec<u8>>,
    activation_factory: &ConnectionActivationFactory,
) -> Result<(DesktopSize, u32), String> {
    let mut sequence = activation_factory.create();
    let mut buf = WriteBuf::new();
    let run = async {
        loop {
            let written = ironrdp_tokio::single_sequence_step_read(reader, &mut sequence, &mut buf)
                .await
                .map_err(|error| {
                    format!("RDP deactivation-reactivation sequence failed: {error}")
                })?;
            if written.size().is_some() {
                network.send(buf.filled().to_vec()).await?;
            }
            if let ConnectionActivationState::Finalized {
                desktop_size,
                share_id,
                ..
            } = sequence.connection_activation_state()
            {
                return Ok((desktop_size, share_id));
            }
        }
    };
    tokio::time::timeout(REACTIVATION_TIMEOUT, run)
        .await
        .map_err(|_| "RDP deactivation-reactivation sequence timed out".to_string())?
}

async fn send_hello_and_full_frame(
    client: &mut RdpClient,
    image: &DecodedImage,
) -> Result<(), String> {
    send_message(
        client,
        &ServerMessage::Hello {
            width: image.width(),
            height: image.height(),
        },
    )
    .await?;
    send_full_frame(client, image).await?;
    client.writer.drain().await
}

async fn send_full_frame(client: &mut RdpClient, image: &DecodedImage) -> Result<(), String> {
    if image.width() == 0 || image.height() == 0 {
        return Ok(());
    }
    // 全帧就是一个覆盖整个画面的脏矩形。
    let full = InclusiveRectangle {
        left: 0,
        top: 0,
        right: image.width() - 1,
        bottom: image.height() - 1,
    };
    send_dirty_rects(client, image, &[full]).await
}

// 分片前合并相邻更新，避免同一帧内反复传输超过单包上限的全屏图像。
fn queue_update(
    dirty: &mut Vec<InclusiveRectangle>,
    rect: InclusiveRectangle,
    width: u16,
    height: u16,
) {
    if rect.left > rect.right
        || rect.top > rect.bottom
        || rect.right >= width
        || rect.bottom >= height
    {
        return;
    }
    if let Some(last) = dirty.last_mut() {
        let merged = last.union(&rect);
        let area = |r: &InclusiveRectangle| u64::from(r.width()) * u64::from(r.height());
        if area(&merged) <= area(last) + area(&rect) {
            *last = merged;
            return;
        }
    }
    dirty.push(rect);
}

async fn send_dirty_rects(
    client: &mut RdpClient,
    image: &DecodedImage,
    rects: &[InclusiveRectangle],
) -> Result<(), String> {
    const MAX_PIXELS: usize = 2 * 1024 * 1024;
    debug_assert_eq!(image.bytes_per_pixel(), 4);
    let mut batch = Vec::with_capacity(rects.len().min(256));
    let mut pixels = 0;
    for rect in rects {
        let width = rect.width();
        let mut y = rect.top;
        // 大幅全屏更新按完整行切片，每帧最多 8 MiB 像素数据。
        let rows = (MAX_PIXELS / usize::from(width)).min(usize::from(u16::MAX)) as u16;
        while y <= rect.bottom {
            let height = rows.min(rect.bottom - y + 1);
            let area = usize::from(width) * usize::from(height);
            if pixels + area > MAX_PIXELS || batch.len() == usize::from(u16::MAX) {
                send_bytes(client, encode_frame(&batch, image.data(), image.stride())).await?;
                batch.clear();
                pixels = 0;
            }
            batch.push([rect.left, y, width, height]);
            pixels += area;
            y += height;
        }
    }
    if !batch.is_empty() {
        send_bytes(client, encode_frame(&batch, image.data(), image.stride())).await?;
    }
    Ok(())
}

async fn send_message(client: &mut RdpClient, message: &ServerMessage) -> Result<(), String> {
    send_bytes(client, message.encode()).await
}

async fn send_bytes(client: &mut RdpClient, bytes: Vec<u8>) -> Result<(), String> {
    client
        .writer
        .send(Message::Binary(Bytes::from(bytes)))
        .await
}

fn map_mouse_button(button: u8) -> Option<MouseButton> {
    match button {
        0 => Some(MouseButton::Left),
        1 => Some(MouseButton::Right),
        2 => Some(MouseButton::Middle),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_paste_discards_late_response_before_requesting_new_text() {
        let mut backend = BridgeClipboardBackend::default();
        let formats = [ClipboardFormat::new(ClipboardFormatId::CF_TEXT)];
        backend.on_remote_copy(&formats);
        backend.events.pop_front();
        backend.expire_paste();
        backend.on_remote_copy(&formats);
        backend.on_format_data_response(FormatDataResponse::new_string("old"));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::ResponseReceived)
        ));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::InitiatePaste(_))
        ));
        assert!(backend.events.is_empty());
    }

    #[test]
    fn non_text_copy_invalidates_pending_response() {
        let mut backend = BridgeClipboardBackend::default();
        backend.on_remote_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_TEXT)]);
        backend.events.pop_front();
        backend.on_remote_copy(&[]);
        backend.on_format_data_response(FormatDataResponse::new_string("stale"));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::ResponseReceived)
        ));
        assert!(backend.events.is_empty());
        assert!(matches!(backend.paste, PasteState::Idle));
    }

    #[test]
    fn clipboard_waits_for_previous_response_and_skips_superseded_text() {
        let mut backend = BridgeClipboardBackend::default();
        let plain = ClipboardFormat::new(ClipboardFormatId::CF_TEXT);
        let unicode = ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT);
        backend.on_remote_copy(std::slice::from_ref(&plain));
        backend.on_remote_copy(&[plain]);
        backend.on_remote_copy(&[unicode]);
        assert_eq!(backend.events.len(), 1);
        backend.events.pop_front();
        backend.on_format_data_response(FormatDataResponse::new_string("old"));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::ResponseReceived)
        ));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::InitiatePaste(
                ClipboardFormatId::CF_UNICODETEXT
            ))
        ));
        backend.on_format_data_response(FormatDataResponse::new_unicode_string("最新"));
        assert!(matches!(
            backend.events.pop_front(),
            Some(ClipboardEvent::ResponseReceived)
        ));
        assert!(matches!(backend.events.pop_front(),
            Some(ClipboardEvent::RemoteText(text)) if text == "最新"));
        assert!(backend.events.is_empty());
    }
}

#[cfg(test)]
mod network_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn coalesce_before_splitting_large_frames_without_filling_gaps() {
        let mut dirty = Vec::new();
        let mut push = |left, right| {
            queue_update(
                &mut dirty,
                InclusiveRectangle {
                    left,
                    right,
                    top: 0,
                    bottom: 2159,
                },
                3840,
                2160,
            )
        };
        push(0, 1999);
        push(0, 1999);
        push(2001, 3839);
        push(0, 3840);
        assert_eq!(dirty.len(), 2);
        assert_eq!(dirty[0].right, 1999);
    }

    #[tokio::test]
    async fn stalled_network_write_preserves_read_ahead_and_frame_order() {
        let (socket, mut peer) = tokio::io::duplex(4);
        let (mut reader, network) = split_network(TokioFramed::new_with_leftover(
            socket,
            bytes::BytesMut::from(&[3, 0, 0][..]),
        ));
        tokio::time::timeout(Duration::from_secs(2), async {
            network.send(vec![1; 16]).await.unwrap();
            network.send(vec![2; 4]).await.unwrap();
            peer.write_all(&[7, 2, 0xf0, 0x80]).await.unwrap();
            assert_eq!(
                &reader.read_pdu().await.unwrap().1[..],
                &[3, 0, 0, 7, 2, 0xf0, 0x80]
            );
            let mut data = [0; 20];
            peer.read_exact(&mut data).await.unwrap();
            network.drain().await.unwrap();
            assert_eq!(data[..16], [1; 16]);
            assert_eq!(data[16..], [2; 4]);
            drop(peer);
            network.send(vec![3]).await.unwrap();
            network.tx.closed().await;
            assert!(network.drain().await.is_err());
        })
        .await
        .unwrap();
    }
}
