//! Contains the shared code for listener modes that prebind control and data connections, including for proxy protocol mode.

use crate::server::failed_logins::FailedLoginsCache;
use crate::server::shutdown;
use crate::server::switchboard::{SocketAddrPair, Switchboard};
use crate::{
    auth::UserDetail,
    server::{
        Reply,
        chancomms::{PassiveCommand, PortAllocationError, SwitchboardMessage},
        datachan::spawn_processing,
        ftpserver::chosen::OptionsHolder,
        session::SharedSession,
    },
    storage::StorageBackend,
};
use std::{net::IpAddr, sync::Arc};
use tokio::io::AsyncWriteExt;
use tokio::sync::oneshot;

// PreboundListener binds to port(s) in advance including passive ports
pub(super) struct PreboundListener<Storage, User>
where
    Storage: StorageBackend<User>,
    User: UserDetail,
{
    pub listener: tokio::net::TcpListener,
    pub logger: slog::Logger,
    #[cfg_attr(not(feature = "proxy_protocol"), allow(dead_code))]
    pub external_control_port: Option<u16>,
    // See `ServerBuilder::proxy_protocol_peer_filter`.
    #[cfg_attr(not(feature = "proxy_protocol"), allow(dead_code))]
    pub peer_filter: Option<crate::server::ftpserver::ProxyPeerFilter>,
    pub options: OptionsHolder<Storage, User>,
    pub switchboard: Switchboard<Storage, User>,
    pub shutdown_topic: Arc<shutdown::Notifier>,
    pub failed_logins: Option<Arc<FailedLoginsCache>>,
}

impl<Storage, User> PreboundListener<Storage, User>
where
    Storage: StorageBackend<User> + 'static,
    User: UserDetail + 'static,
{
    pub(crate) async fn handle_switchboard_message(&mut self, msg: SwitchboardMessage<Storage, User>) {
        match msg {
            SwitchboardMessage::AssignDataPortCommand(session_arc, command, tx) => {
                self.select_and_register_passive_port(session_arc, command, tx).await;
            }
            // This is sent from the control loop when it exits, so that the port is freed
            SwitchboardMessage::CloseDataPortCommand(session_arc) => {
                let session = session_arc.lock().await;
                if let Some(active_datachan) = &session.switchboard_active_datachan {
                    slog::info!(
                        self.logger,
                        "Unregistering active data channel port because the control channel is closing {:?}",
                        active_datachan
                    );
                    self.switchboard.unregister_by_key(active_datachan);
                }
            }
        }
    }

    // this function finds (by hashing <srcip>.<dstport>) the session
    // that requested this data channel connection in the switchboard
    // hashmap, and then calls the spawn_data_processing function with
    // the tcp_stream
    pub(crate) async fn dispatch_data_connection(&mut self, mut tcp_stream: tokio::net::TcpStream, connection: SocketAddrPair) {
        match self.switchboard.get_session_by_connection_pair(&connection).await {
            Some(session) => {
                spawn_processing(self.logger.clone(), session, tcp_stream, Some(connection.source.ip())).await;
                self.switchboard.unregister_by_connection_pair(&connection);
            }
            None => {
                slog::warn!(self.logger, "Unexpected connection ({:?})", connection);
                if let Err(e) = tcp_stream.shutdown().await {
                    slog::error!(self.logger, "Error during tcp_stream shutdown: {:?}", e);
                }
            }
        }
    }

    async fn select_and_register_passive_port(
        &mut self,
        session_arc: SharedSession<Storage, User>,
        command: PassiveCommand,
        tx: oneshot::Sender<Result<Reply, PortAllocationError>>,
    ) {
        slog::info!(self.logger, "Received internal message to allocate data port");

        let connection = session_arc.lock().await.control_connection;
        let Some(connection) = connection else {
            slog::error!(self.logger, "Could not allocate port for session without connection details");
            if tx.send(Err(PortAllocationError)).is_err() {
                slog::error!(self.logger, "Could not send port allocation error to PASV handler");
            }
            return;
        };

        // Refuse PASV on IPv6 before reserving a switchboard entry; PASV cannot encode an IPv6 address.
        // EPSV replies with the port only, so it works on either.
        let pasv_ip = match (command, connection.destination.ip().to_canonical()) {
            (PassiveCommand::Epsv, _) => None,
            (PassiveCommand::Pasv, IpAddr::V4(ip)) => Some(ip),
            (PassiveCommand::Pasv, IpAddr::V6(_)) => {
                slog::warn!(self.logger, "PASV is not supported on an IPv6 control connection");
                if tx.send(Err(PortAllocationError)).is_err() {
                    slog::error!(self.logger, "Could not send port allocation error to PASV handler");
                }
                return;
            }
        };

        let result = match self.switchboard.reserve(session_arc.clone()).await {
            Ok(port) => Ok(match pasv_ip {
                Some(ip) => super::controlchan::commands::make_pasv_reply(&self.logger, self.options.passive_host.clone(), &ip, port).await,
                None => super::controlchan::commands::make_epsv_reply(port),
            }),
            Err(_) => Err(PortAllocationError),
        };

        if tx.send(result).is_err() {
            slog::error!(self.logger, "Could not send port allocation reply to PASV handler");
        }
    }
}
