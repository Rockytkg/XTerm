//! Contains shared code for the PASV and EPSV commands.

use crate::{
    auth::UserDetail,
    server::{
        ControlChanErrorKind, ControlChanMsg,
        chancomms::{DataChanRequest, PassiveCommand, PortAllocationError, SwitchboardMessage, SwitchboardSender},
        controlchan::{Reply, ReplyCode, error::ControlChanError, handler::CommandContext},
        datachan,
        session::SharedSession,
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;
use std::{fmt::Debug, io, net::SocketAddr, ops::RangeInclusive, time::Duration};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::{
    mpsc::{Receiver, Sender, channel},
    oneshot,
};

const BIND_RETRIES: u8 = 10;
const LISTEN_BACKLOG: u32 = 1024;
const PASSIVE_ACCEPT_TIMEOUT: Duration = Duration::from_secs(15);

#[async_trait]
pub(crate) trait LegacyReplyProducer<Storage, User>: Send + Sync + Debug
where
    Storage: StorageBackend<User> + 'static,
    User: UserDetail + 'static,
{
    async fn build_reply(&self, args: &CommandContext<Storage, User>, port: u16) -> Result<Reply, ControlChanError>;
}

#[tracing_attributes::instrument]
pub(crate) fn try_port_range(local_addr: SocketAddr, passive_ports: RangeInclusive<u16>) -> io::Result<TcpListener> {
    try_port_range_with_listener(local_addr, passive_ports, |socket| socket.listen(LISTEN_BACKLOG))
}

// Keep listener creation inside the allocation attempt. Injecting this operation lets tests
// force Linux's bind/listen collision without depending on thread scheduling.
fn try_port_range_with_listener(
    local_addr: SocketAddr,
    passive_ports: RangeInclusive<u16>,
    mut listen: impl FnMut(TcpSocket) -> io::Result<TcpListener>,
) -> io::Result<TcpListener> {
    // A dual-stack control connection has an IPv4-mapped local address. Bind an IPv4 socket for it so the
    // passive port is bound to the same address that the PASV reply advertises.
    let ip = local_addr.ip().to_canonical();
    let rng_length = passive_ports.end() - passive_ports.start() + 1;

    let mut listener: io::Result<TcpListener> = Err(io::Error::new(io::ErrorKind::InvalidInput, "Bind retries cannot be 0"));

    for _ in 1..BIND_RETRIES {
        let random_u32 = {
            let mut data = [0; 4];
            getrandom::fill(&mut data).expect("Error generating random port");
            u32::from_ne_bytes(data)
        };

        let port = random_u32 % rng_length as u32 + *passive_ports.start() as u32;
        let s = match ip {
            std::net::IpAddr::V4(_) => TcpSocket::new_v4()?,
            std::net::IpAddr::V6(_) => TcpSocket::new_v6()?,
        };
        // Lets the port be bound again while an earlier connection on it is in TIME_WAIT (#526). On
        // Windows it would also let it be bound while another session is listening on it, and
        // Windows allows a bind over TIME_WAIT without it.
        #[cfg(not(windows))]
        s.set_reuseaddr(true)?;
        // On Linux two sessions can both bind the same port with SO_REUSEADDR, and only the first
        // to listen gets it: the other's listen fails with EADDRINUSE, so it tries another port (#614).
        listener = s.bind(std::net::SocketAddr::new(ip, port as u16)).and_then(|()| listen(s));
        if listener.is_ok() {
            break;
        }
    }

    listener
}

// modifies the session by adding channels that are used to communicate with the data connection
// processing loop.
#[tracing_attributes::instrument]
pub(crate) async fn setup_inter_loop_comms<S, U>(session: SharedSession<S, U>, control_loop_tx: Sender<ControlChanMsg>)
where
    U: UserDetail + 'static,
    S: StorageBackend<U> + 'static,
    S::Metadata: Metadata,
{
    let (cmd_tx, cmd_rx): (Sender<DataChanRequest>, Receiver<DataChanRequest>) = channel(1);
    let (data_abort_tx, data_abort_rx): (Sender<()>, Receiver<()>) = channel(1);

    let mut session = session.lock().await;
    session.data_cmd_tx = Some(cmd_tx);
    session.data_cmd_rx = Some(cmd_rx);
    session.data_abort_tx = Some(data_abort_tx);
    session.data_abort_rx = Some(data_abort_rx);
    session.control_msg_tx = Some(control_loop_tx);
}

// For legacy mode we choose a data port here and start listening on it while letting the control
// channel know (via method return) what the address is that the client should connect to.
#[tracing_attributes::instrument]
pub(crate) async fn handle_legacy_mode<S, U, T>(cmd: &T, args: CommandContext<S, U>) -> Result<Reply, ControlChanError>
where
    U: UserDetail + 'static,
    S: StorageBackend<U> + 'static,
    S::Metadata: Metadata,
    T: LegacyReplyProducer<S, U>,
{
    let binder = args.session.lock().await.binder.clone();
    let listener = match binder {
        Some(binder) => binder
            .lock()
            .await
            .bind(args.local_addr.ip().to_canonical(), args.passive_ports.clone())
            .await
            .and_then(|socket| socket.listen(LISTEN_BACKLOG)),
        None => try_port_range(args.local_addr, args.passive_ports.clone()),
    };
    let listener = match listener {
        Err(_) => return Ok(Reply::new(ReplyCode::CantOpenDataConnection, "No data connection established")),
        Ok(l) => l,
    };

    let port = listener.local_addr()?.port();

    let reply = cmd.build_reply(&args, port).await?;
    let can_accept_connection = match &reply {
        Reply::None => true,
        Reply::CodeAndMsg { code, .. } | Reply::MultiLine { code, .. } => (200..=399).contains(&(*code as u32)),
    };
    if can_accept_connection {
        setup_inter_loop_comms(args.session.clone(), args.tx_control_chan.clone()).await;
        let control_ip = args.session.lock().await.client_addr().ip();
        // Open the data connection in a new task and process it.
        // We cannot await this since we first need to let the client know where to connect :-)
        tokio::spawn(async move {
            // Timeout if the client doesn't connect to the socket in a while, to avoid leaving the socket hanging open permanently.
            // Keep accepting until the deadline if a peer from a mismatched IP races the client.
            let deadline = tokio::time::Instant::now() + PASSIVE_ACCEPT_TIMEOUT;
            loop {
                match tokio::time::timeout_at(deadline, listener.accept()).await {
                    Ok(Ok((mut socket, peer_addr))) => {
                        let (controlchan_ip, datachan_ip) = datachan::canonical_peer_ips(control_ip, peer_addr.ip());
                        if controlchan_ip != datachan_ip {
                            slog::warn!(
                                args.logger,
                                "Closing datachannel for IP ({}) that does not match the IP({}) of the control channel.",
                                datachan_ip,
                                controlchan_ip
                            );
                            if let Err(err) = socket.shutdown().await {
                                slog::debug!(args.logger, "Couldn't close rejected datachannel socket: {:?}", err);
                            }
                            continue;
                        }
                        datachan::spawn_processing(args.logger, args.session, socket, None).await;
                        break;
                    }
                    Ok(Err(e)) => {
                        slog::error!(args.logger, "Error waiting for data connection: {}", e);
                        break;
                    }
                    Err(_) => {
                        slog::warn!(args.logger, "Client did not connect to data port in time");
                        break;
                    }
                }
            }
        });
    }

    Ok(reply)
}

// For delegated mode, we prepare the session and let the listener loop know (via channel) that it
// should choose a data port and check for connections on it.
#[tracing_attributes::instrument]
pub(crate) async fn handle_delegated_mode<S, U>(
    args: CommandContext<S, U>,
    tx: SwitchboardSender<S, U>,
    command: PassiveCommand,
) -> Result<Reply, ControlChanError>
where
    U: UserDetail + 'static,
    S: StorageBackend<U> + 'static,
    S::Metadata: Metadata,
{
    setup_inter_loop_comms(args.session.clone(), args.tx_control_chan).await;

    let (oneshot_tx, oneshot_rx) = oneshot::channel::<Result<Reply, PortAllocationError>>();

    tx.send(SwitchboardMessage::AssignDataPortCommand(args.session.clone(), command, oneshot_tx))
        .await
        .map_err(|_| ControlChanErrorKind::InternalServerError)?;

    match oneshot_rx.await {
        Ok(Ok(reply)) => Ok(reply),
        Ok(Err(_)) => Ok(Reply::new(ReplyCode::CantOpenDataConnection, "Could not allocate passive port")),
        Err(_) => Ok(Reply::new(ReplyCode::CantOpenDataConnection, "Internal error: Channel closed")),
    }
}

#[cfg(test)]
mod tests {
    use super::try_port_range;
    use std::net::{Ipv4Addr, SocketAddr};
    use tokio::{io::AsyncReadExt, net::TcpStream};

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn listen_collision_retries_and_can_exhaust_attempts() {
        use super::{BIND_RETRIES, LISTEN_BACKLOG, try_port_range_with_listener};
        use std::io::ErrorKind;
        use tokio::net::TcpSocket;

        // Bind the competitor before either socket listens, then make it win. This
        // forces the reported kernel failure at listen, rather than at bind.
        for always_collide in [false, true] {
            let mut attempts = 0;
            let result = try_port_range_with_listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 21)), 0..=0, |socket| {
                attempts += 1;
                if always_collide || attempts == 1 {
                    let competitor = TcpSocket::new_v4().unwrap();
                    competitor.set_reuseaddr(true).unwrap();
                    competitor.bind(socket.local_addr().unwrap()).unwrap();
                    let _winner = competitor.listen(LISTEN_BACKLOG).unwrap();
                    let result = socket.listen(LISTEN_BACKLOG);
                    assert_eq!(result.as_ref().unwrap_err().kind(), ErrorKind::AddrInUse);
                    result
                } else {
                    socket.listen(LISTEN_BACKLOG)
                }
            });
            if always_collide {
                assert_eq!(result.unwrap_err().kind(), ErrorKind::AddrInUse);
                assert_eq!(attempts, BIND_RETRIES - 1);
            } else {
                let listener = result.unwrap();
                assert_eq!(attempts, 2);
                let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
                let (_, peer) = listener.accept().await.unwrap();
                assert_eq!(peer, client.local_addr().unwrap());
            }
        }
    }

    // Two sessions must never get the same passive port: the second listener would take or reset
    // the first session's data connection.
    #[tokio::test]
    async fn a_listening_passive_port_is_not_handed_out_again() {
        let local_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 21));
        let listener = try_port_range(local_addr, 0..=0).unwrap();
        let port = listener.local_addr().unwrap().port();

        assert!(try_port_range(local_addr, port..=port).is_err());
    }

    // A session's passive port closes its data connection first, which leaves the port in
    // TIME_WAIT. The next session must still be able to get it (#526).
    #[tokio::test]
    async fn a_passive_port_in_time_wait_is_handed_out_again() {
        let local_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 21));
        let listener = try_port_range(local_addr, 0..=0).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
        let (server_side, _) = listener.accept().await.unwrap();
        drop(server_side);
        assert_eq!(client.read(&mut [0; 1]).await.unwrap(), 0);
        drop(client);
        drop(listener);

        let rebound = try_port_range(local_addr, port..=port).unwrap();
        assert_eq!(rebound.local_addr().unwrap().port(), port);
    }
}
