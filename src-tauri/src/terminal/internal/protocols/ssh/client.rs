use std::{
    ops::{Deref, DerefMut},
    sync::Arc,
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine as _};
use parking_lot::Mutex;
use ring::digest;

use super::{
    core::{SessionTransportRuntime, SessionWorkerEvent, TerminalSize, TransportCommand},
    ssh_transport::spawn_ssh_transport_actor,
};

pub(crate) type SharedSshSession = Arc<russh::client::Handle<RusshClient>>;

/// 通道在进入 stream（ChannelCloseOnDrop 生效）前因错误或超时被丢弃时，
/// russh 不会自动向远端发送 CHANNEL_CLOSE；共享 SSH 连接上这会留下远端通道。
pub(crate) struct ChannelCloseGuard(Option<russh::Channel<russh::client::Msg>>);

impl ChannelCloseGuard {
    pub(crate) fn new(channel: russh::Channel<russh::client::Msg>) -> Self {
        Self(Some(channel))
    }

    pub(crate) fn into_inner(mut self) -> russh::Channel<russh::client::Msg> {
        self.0.take().expect("channel guard holds channel")
    }

    pub(crate) async fn close_explicitly(mut self) {
        if let Some(channel) = &self.0 {
            if matches!(
                tokio::time::timeout(Duration::from_secs(2), channel.close()).await,
                Ok(Ok(()))
            ) {
                self.0.take();
            }
        }
    }
}

impl Deref for ChannelCloseGuard {
    type Target = russh::Channel<russh::client::Msg>;

    fn deref(&self) -> &Self::Target {
        self.0.as_ref().expect("channel guard holds channel")
    }
}

impl DerefMut for ChannelCloseGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().expect("channel guard holds channel")
    }
}

impl Drop for ChannelCloseGuard {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            tokio::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(2), channel.close()).await;
            });
        }
    }
}

pub(super) struct SshShellTransport {
    pub(super) session: SharedSshSession,
    pub(super) early_data: Vec<u8>,
    pub(super) channel: russh::Channel<russh::client::Msg>,
}

pub(super) struct SshSessionTransport {
    pub(super) transport: SshShellTransport,
    pub(super) initial_size: TerminalSize,
}

impl SessionTransportRuntime for SshSessionTransport {
    fn initial_size(&self) -> Option<TerminalSize> {
        Some(self.initial_size)
    }

    fn supports_pixel_resize(&self) -> bool {
        true
    }

    fn supports_raw_bytes(&self) -> bool {
        true
    }

    fn spawn(
        self: Box<Self>,
        session_id: String,
        rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
        event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    ) {
        spawn_ssh_transport_actor(session_id, self.transport, rx, event_tx);
    }
}

#[derive(Clone)]
pub struct RusshClient {
    pub(super) host_key: Arc<Mutex<Option<RusshHostKey>>>,
}

#[derive(Clone, Debug)]
pub(super) struct RusshHostKey {
    pub(super) algorithm: String,
    pub(super) fingerprint: String,
}

impl RusshClient {
    pub(super) fn new(host_key: Arc<Mutex<Option<RusshHostKey>>>) -> Self {
        Self { host_key }
    }
}

impl russh::client::Handler for RusshClient {
    type Error = russh::Error;

    async fn disconnected(
        &mut self,
        reason: russh::client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        use russh::client::DisconnectReason;
        // 不记录远端可控的描述或终端内容，并保留 russh 默认错误传播行为。
        match reason {
            DisconnectReason::ReceivedDisconnect(info) => {
                log::info!(target: "ssh.transport", "SSH disconnect received code={:?}", info.reason_code);
                Ok(())
            }
            DisconnectReason::Error(error) => {
                let cause = match &error {
                    russh::Error::KeepaliveTimeout => "keepalive_timeout",
                    russh::Error::HUP => "hangup",
                    russh::Error::IO(io) => {
                        log::warn!(target: "ssh.transport",
                            "SSH transport ended cause=io_error kind={:?} os_code={:?}",
                            io.kind(), io.raw_os_error());
                        return Err(error);
                    }
                    russh::Error::Disconnect => "disconnect",
                    _ => "protocol_error",
                };
                log::info!(target: "ssh.transport", "SSH transport ended cause={cause}");
                Err(error)
            }
        }
    }

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let server_public_key = server_public_key.public_key();
        let algorithm = server_public_key.algorithm().to_string();
        use russh::keys::PublicKeyBase64;

        let digest = digest::digest(&digest::SHA256, &server_public_key.public_key_bytes());
        let fingerprint = format!("SHA256:{}", STANDARD_NO_PAD.encode(digest.as_ref()));
        let mut host_key = self.host_key.lock();
        *host_key = Some(RusshHostKey {
            algorithm,
            fingerprint,
        });
        Ok(true)
    }
}
