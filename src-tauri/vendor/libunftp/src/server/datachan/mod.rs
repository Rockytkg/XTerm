//! Contains code pertaining to the FTP *data* channel.
//!
//! Data-channel transport/TLS setup lives in [`transport`], and transfer logging/metrics helpers
//! live in [`stats`]. This module owns peer-IP verification, session handoff
//! ([`spawn_processing`]), and execution of data-transfer commands (`RETR`, `STOR`, `APPE`,
//! `LIST`, `NLST`, `MLSD`).

mod stats;
mod transport;

use self::{
    stats::{HumanBytes, HumanDuration, TransferSpeed, categorize_and_register_error},
    transport::{DataTlsPolicy, reader, report_tls_error, shutdown_writer, writer},
};
use super::{
    chancomms::{ControlChanMsg, DataChanCmd, DataChanMsg, DataChanRequest},
    session::SharedSession,
    tls::FtpsConfig,
};
use crate::{
    auth::UserDetail,
    metrics,
    storage::{Error, ErrorKind, Metadata, StorageBackend},
};
use std::{ffi::OsStr, net::IpAddr, path::PathBuf, sync::Arc, time::Instant};
use tokio::{
    io::AsyncWriteExt,
    net::TcpStream,
    sync::mpsc::{Receiver, Sender},
};

#[derive(Debug)]
struct DataCommandExecutor<Storage, User>
where
    Storage: StorageBackend<User>,
    Storage::Metadata: Metadata,
    User: UserDetail,
{
    pub user: Arc<Option<User>>,
    pub socket: TcpStream,
    pub control_msg_tx: Sender<ControlChanMsg>,
    pub storage: Arc<Storage>,
    listener: Option<Arc<dyn crate::notification::DataListener>>,
    pub cwd: PathBuf,
    pub tls_policy: DataTlsPolicy,
    pub logger: slog::Logger,
    pub data_cmd_rx: Option<Receiver<DataChanRequest>>,
    pub data_abort_rx: Option<Receiver<()>>,
}

impl<Storage, User> DataCommandExecutor<Storage, User>
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn execute(mut self, session_arc: SharedSession<Storage, User>) {
        let mut data_cmd_rx = self.data_cmd_rx.take().unwrap();
        let mut data_abort_rx = self.data_abort_rx.take().unwrap();
        let mut timeout_delay = Box::pin(tokio::time::sleep(std::time::Duration::from_secs(5 * 60)));
        // TODO: Use configured timeout
        tokio::select! {
            Some(request) = data_cmd_rx.recv() => {
                if !request.data_tls {
                    self.tls_policy.ftps_mode = FtpsConfig::Off;
                }
                // PATCH(xterm): do not hold the session lock across the transfer; ABOR and
                // STAT on the control loop must be able to lock the session concurrently.
                self.handle_incoming(DataChanMsg::ExternalCommand(request.command), request.start_pos, &mut data_abort_rx).await;
            },
            Some(_) = data_abort_rx.recv() => {
                self.handle_incoming(DataChanMsg::Abort, 0, &mut data_abort_rx).await;
            },
            _ = &mut timeout_delay => {
                slog::warn!(self.logger, "Data channel connection timed out");
            }
        };
        let mut session = session_arc.lock().await;
        session.data_busy = false;
    }

    #[tracing_attributes::instrument(skip(abort_rx))]
    async fn handle_incoming(self, incoming: DataChanMsg, start_pos: u64, abort_rx: &mut Receiver<()>) {
        match incoming {
            DataChanMsg::Abort => {
                slog::info!(self.logger, "Data channel abort received");
            }
            DataChanMsg::ExternalCommand(command) => {
                let p = command.path().unwrap_or_default();
                slog::debug!(self.logger, "Data channel command received: {:?}", command; "path" => p);
                self.execute_command(command, start_pos, abort_rx).await;
            }
        }
    }

    #[tracing_attributes::instrument(skip(abort_rx))]
    async fn execute_command(self, cmd: DataChanCmd, start_pos: u64, abort_rx: &mut Receiver<()>) {
        match cmd {
            DataChanCmd::Retr { path } => {
                self.exec_retr(path, start_pos, abort_rx).await;
            }
            DataChanCmd::Stor { path } => {
                self.exec_stor(path, start_pos, abort_rx).await;
            }
            DataChanCmd::Appe { path } => {
                self.exec_appe(path, abort_rx).await;
            }
            DataChanCmd::List { path, .. } => {
                self.exec_list_variant(path, ListCommand::List).await;
            }
            DataChanCmd::Nlst { path } => {
                self.exec_list_variant(path, ListCommand::Nlst).await;
            }
            DataChanCmd::Mlsd { path } => {
                self.exec_mlsd(path).await;
            }
        }
    }

    #[tracing_attributes::instrument(skip(abort_rx))]
    async fn exec_retr(self, path: String, start_pos: u64, abort_rx: &mut Receiver<()>) {
        let path = self.cwd.join(path);
        // PATCH(xterm): observe payload bytes, but report success only after storage commits.
        let observer = self.listener.as_ref().and_then(|listener| listener.start_transfer(&path, false, start_pos));
        let tx: Sender<ControlChanMsg> = self.control_msg_tx.clone();
        let mut output = match writer(self.socket, self.tls_policy, &self.logger, "retr", observer.clone()).await {
            Ok(writer) => writer,
            Err(err) => {
                report_tls_error(&self.logger, &tx, err).await;
                return;
            }
        };

        let start_time = Instant::now();
        // PATCH(xterm): listen for ABOR throughout the transfer. Dropping the transfer future
        // closes the transfer reader/writer; the ABOR command handler already replies 226.
        let result = tokio::select! {
            biased;
            _ = abort_rx.recv() => {
                slog::info!(self.logger, "RETR {:?} aborted by client ABOR", &path);
                let _ = output.shutdown().await;
                return;
            }
            result = async {
                let user = (*self.user).as_ref().unwrap();
                if let Some(observer) = &observer {
                    if let Ok(meta) = self.storage.metadata(user, &path).await {
                        observer.download_size(start_pos, meta.len());
                    }
                }
                self.storage.get_into(user, path.clone(), start_pos, &mut output).await
            } => result,
        };

        shutdown_writer(output.as_mut(), &self.logger, "RETR").await;

        if let Some(observer) = observer {
            observer.finish(result.as_ref().err().map(ToString::to_string));
        }
        let duration = start_time.elapsed();
        match result {
            Ok(bytes_copied) => {
                slog::info!(
                    self.logger,
                    "Successful RETR {:?}; Duration {}; Bytes copied {}; Transfer speed {}; start_pos={}",
                    &path,
                    HumanDuration(duration),
                    HumanBytes(bytes_copied),
                    TransferSpeed(bytes_copied as f64 / duration.as_secs_f64()),
                    start_pos,
                );

                // only register transfer of a single file transfer
                if start_pos == 0 {
                    metrics::inc_transferred("retr", "success");
                }

                if let Err(err) = tx
                    .send(ControlChanMsg::SentData {
                        bytes: bytes_copied,
                        path: path.to_string_lossy().to_string(),
                    })
                    .await
                {
                    slog::error!(self.logger, "Could not notify control channel of successful RETR: {:?}", err);
                }
            }
            Err(err) => {
                let io_error_kind = err.get_io_error().map(|e| e.kind());

                if io_error_kind == Some(std::io::ErrorKind::BrokenPipe) {
                    if start_pos == 0 {
                        slog::warn!(
                            self.logger,
                            "Client halted RETR transfer (BrokenPipe). Certain FTP clients may do this to download file sections separately, in which case RESTarts may occur and will be logged at DEBUG level. Refer to your FTP client's documentation if this causes issues. Path {:?}; Duration {} (number of bytes copied unknown).",
                            &path,
                            HumanDuration(duration)
                        );
                    } else {
                        slog::debug!(
                            self.logger,
                            "RETR transfer stopped by client (BrokenPipe). Remember, this could be standard for some FTP clients. Path {:?}; Duration {} (number of bytes copied unknown); start_pos {}",
                            &path,
                            HumanDuration(duration),
                            start_pos
                        );
                    }
                } else {
                    slog::warn!(
                        self.logger,
                        "Error during RETR {:?} transfer after {}: {:?}; start_pos={}",
                        &path,
                        HumanDuration(duration),
                        err,
                        start_pos
                    );
                }

                // only register transfer errors for a single file transfer once
                if start_pos == 0 {
                    categorize_and_register_error(&self.logger, &err, "retr");
                }

                if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                    slog::warn!(self.logger, "Could not notify control channel of error with RETR: {:?}", err);
                }
            }
        }
    }

    #[tracing_attributes::instrument(skip(abort_rx))]
    async fn exec_stor(self, path: String, start_pos: u64, abort_rx: &mut Receiver<()>) {
        let path = self.cwd.join(path);
        // PATCH(xterm): observe payload bytes, but report success only after storage commits.
        let observer = self.listener.as_ref().and_then(|listener| listener.start_transfer(&path, true, start_pos));
        let tx = self.control_msg_tx.clone();
        let input = match reader(self.socket, self.tls_policy, &self.logger, "stor", observer.clone()).await {
            Ok(reader) => reader,
            Err(err) => {
                report_tls_error(&self.logger, &tx, err).await;
                return;
            }
        };

        let start_time = Instant::now();
        // PATCH(xterm): drop the storage future and close the data socket on ABOR; ABOR replies 226 itself.
        let put_result = tokio::select! {
            biased;
            _ = abort_rx.recv() => {
                slog::info!(self.logger, "STOR {:?} aborted by client ABOR", &path);
                return;
            }
            result = self.storage.put((*self.user).as_ref().unwrap(), input, path.clone(), start_pos) => result,
        };
        if let Some(observer) = observer {
            observer.finish(put_result.as_ref().err().map(ToString::to_string));
        }
        let duration = start_time.elapsed();

        match put_result {
            Ok(bytes) => {
                slog::info!(
                    self.logger,
                    "Successful STOR {:?}; Duration {}; Bytes copied {}; Transfer speed {}; start_pos={}",
                    &path,
                    HumanDuration(duration),
                    HumanBytes(bytes),
                    TransferSpeed(bytes as f64 / duration.as_secs_f64()),
                    start_pos,
                );

                // only register transfer of a single file transfer
                if start_pos == 0 {
                    metrics::inc_transferred("stor", "success");
                }

                if let Err(err) = tx
                    .send(ControlChanMsg::WrittenData {
                        bytes,
                        path: path.to_string_lossy().to_string(),
                    })
                    .await
                {
                    slog::error!(self.logger, "Could not notify control channel of successful STOR: {:?}", err);
                }
            }
            Err(err) => {
                slog::warn!(self.logger, "Error during STOR transfer after {}: {:?}", HumanDuration(duration), err);

                // only register transfer errors for a single file transfer once
                if start_pos == 0 {
                    categorize_and_register_error(&self.logger, &err, "stor");
                }

                if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                    slog::error!(self.logger, "Could not notify control channel of error with STOR: {:?}", err);
                }
            }
        }
    }

    #[tracing_attributes::instrument(skip(abort_rx))]
    async fn exec_appe(self, path: String, abort_rx: &mut Receiver<()>) {
        let path = self.cwd.join(&path);
        // Get current file size, or 0 if file doesn't exist
        let start_pos = match self.storage.metadata((*self.user).as_ref().unwrap(), &path).await {
            Ok(meta) => meta.len(),
            Err(_) => 0,
        };

        // PATCH(xterm): observe payload bytes, but report success only after storage commits.
        let observer = self.listener.as_ref().and_then(|listener| listener.start_transfer(&path, true, start_pos));
        let tx = self.control_msg_tx.clone();
        let input = match reader(self.socket, self.tls_policy, &self.logger, "appe", observer.clone()).await {
            Ok(reader) => reader,
            Err(err) => {
                report_tls_error(&self.logger, &tx, err).await;
                return;
            }
        };

        let start_time = Instant::now();
        // PATCH(xterm): drop the storage future and close the data socket on ABOR; ABOR replies 226 itself.
        let put_result = tokio::select! {
            biased;
            _ = abort_rx.recv() => {
                slog::info!(self.logger, "APPE {:?} aborted by client ABOR", &path);
                return;
            }
            result = self.storage.put((*self.user).as_ref().unwrap(), input, path.clone(), start_pos) => result,
        };
        if let Some(observer) = observer {
            observer.finish(put_result.as_ref().err().map(ToString::to_string));
        }
        let duration = start_time.elapsed();

        match put_result {
            Ok(bytes) => {
                slog::info!(
                    self.logger,
                    "Successful APPE {:?}; Duration {}; Bytes copied {}; Transfer speed {}; start_pos={}",
                    &path,
                    HumanDuration(duration),
                    HumanBytes(bytes),
                    TransferSpeed(bytes as f64 / duration.as_secs_f64()),
                    start_pos,
                );

                metrics::inc_transferred("appe", "success");

                if let Err(err) = tx
                    .send(ControlChanMsg::WrittenData {
                        bytes,
                        path: path.to_string_lossy().to_string(),
                    })
                    .await
                {
                    slog::error!(self.logger, "Could not notify control channel of successful APPE: {:?}", err);
                }
            }
            Err(err) => {
                slog::warn!(self.logger, "Error during APPE transfer after {}: {:?}", HumanDuration(duration), err);

                categorize_and_register_error(&self.logger, &err, "appe");

                if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                    slog::error!(self.logger, "Could not notify control channel of error with APPE: {:?}", err);
                }
            }
        }
    }

    #[tracing_attributes::instrument]
    async fn exec_list_variant(self, path: Option<String>, command: ListCommand) {
        let path = self.resolve_path(path);
        let tx = self.control_msg_tx.clone();
        let mut output = match writer(self.socket, self.tls_policy, &self.logger, command.as_lower_str(), None).await {
            Ok(writer) => writer,
            Err(err) => {
                report_tls_error(&self.logger, &tx, err).await;
                return;
            }
        };

        let start_time = Instant::now();

        let list_result = match command {
            ListCommand::List => self.storage.list_fmt((*self.user).as_ref().unwrap(), path.clone()).await,
            ListCommand::Nlst => self
                .storage
                .nlst((*self.user).as_ref().unwrap(), path.clone())
                .await
                .map_err(|e| Error::new(ErrorKind::PermanentDirectoryNotAvailable, e)),
        };

        match list_result {
            Ok(cursor) => {
                slog::debug!(self.logger, "Copying future for {}", command.as_str());
                let mut input = cursor;
                let result = tokio::io::copy(&mut input, &mut output).await;

                shutdown_writer(output.as_mut(), &self.logger, command.as_str()).await;
                let duration = start_time.elapsed();

                match result {
                    Ok(bytes) => {
                        slog::info!(
                            self.logger,
                            "Successful LIST {:?}; Duration {}; Bytes copied {}; Transfer speed {}",
                            path,
                            HumanDuration(duration),
                            HumanBytes(bytes),
                            TransferSpeed(bytes as f64 / duration.as_secs_f64()),
                        );
                        metrics::inc_transferred(command.as_lower_str(), "success");
                        if let Err(err) = tx.send(ControlChanMsg::DirectorySuccessfullyListed).await {
                            slog::error!(self.logger, "Could not notify control channel of error with {}: {:?}", command.as_str(), err);
                        }
                    }
                    Err(e) => {
                        let duration = start_time.elapsed();
                        slog::warn!(
                            self.logger,
                            "Failed to send directory list for path {:?} ({} command) after {}: {:?}",
                            path,
                            command.as_str(),
                            HumanDuration(duration),
                            e,
                        );

                        let err = Error::from(e);
                        categorize_and_register_error(&self.logger, &err, command.as_lower_str());
                        if let Err(err) = tx.send(ControlChanMsg::ConnectionReset).await {
                            slog::error!(self.logger, "Could not notify control channel of failed {}: {:?}", command.as_str(), err);
                        }
                    }
                }
            }
            Err(err) => {
                let duration = start_time.elapsed();

                slog::warn!(
                    self.logger,
                    "Failed to retrieve directory list for path {:?} ({} command) from storage backend after {}: {:?}",
                    path,
                    command.as_str(),
                    HumanDuration(duration),
                    err,
                );

                categorize_and_register_error(&self.logger, &err, command.as_lower_str());

                if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                    slog::error!(self.logger, "Could not notify control channel of error with {}: {:?}", command.as_str(), err);
                }
            }
        }
    }

    #[tracing_attributes::instrument]
    async fn exec_mlsd(self, path: Option<String>) {
        let path = self.resolve_path(path);
        let tx = self.control_msg_tx.clone();
        let mut output = match writer(self.socket, self.tls_policy, &self.logger, "mlsd", None).await {
            Ok(writer) => writer,
            Err(err) => {
                report_tls_error(&self.logger, &tx, err).await;
                return;
            }
        };

        let start_time = Instant::now();

        let list_result = self.storage.list((*self.user).as_ref().unwrap(), path.clone()).await;

        match list_result {
            Ok(files) => {
                let mut buffer = String::new();
                for file_info in files {
                    // The lookup below takes the name as stored; only the listing shows it as UTF-8.
                    let name = file_info
                        .path
                        .as_path()
                        .components()
                        .next_back()
                        .map_or(OsStr::new("unknown"), |component| component.as_os_str());
                    let filename = name.to_string_lossy();

                    // MLSD describes a symlink by what it points to, like MLST. A link whose target
                    // is unavailable (dangling or outside the root) is left out, as MLST answers 550
                    // for it, without failing the rest of the listing.
                    let metadata = if file_info.metadata.is_symlink() {
                        match self.storage.metadata((*self.user).as_ref().unwrap(), path.join(name)).await {
                            Ok(target) => target,
                            Err(err) => {
                                slog::debug!(self.logger, "MLSD: leaving out symlink {:?} with an unavailable target: {}", filename, err);
                                continue;
                            }
                        }
                    } else {
                        file_info.metadata
                    };
                    let facts_str = crate::server::controlchan::commands::mlst::format_facts(&metadata);
                    let line = format!("{} {}", facts_str, filename);
                    buffer.push_str(&line);
                    buffer.push_str("\r\n");
                }

                // Send the formatted data
                let mut input = std::io::Cursor::new(buffer.into_bytes());
                let result = tokio::io::copy(&mut input, &mut output).await;

                shutdown_writer(output.as_mut(), &self.logger, "MLSD").await;

                let duration = start_time.elapsed();

                match result {
                    Ok(bytes) => {
                        slog::info!(
                            self.logger,
                            "Successful MLSD {:?}; Duration {}; Bytes copied {}; Transfer speed {}",
                            path,
                            HumanDuration(duration),
                            HumanBytes(bytes),
                            TransferSpeed(bytes as f64 / duration.as_secs_f64())
                        );

                        metrics::inc_transferred("mlsd", "success");

                        if let Err(err) = tx.send(ControlChanMsg::DirectorySuccessfullyListed).await {
                            slog::error!(self.logger, "Could not notify control channel of successful MLSD: {:?}", err);
                        }
                    }
                    Err(err) => {
                        slog::warn!(
                            self.logger,
                            "Failed to copy MLSD data to client after {}. Error: {:?}",
                            HumanDuration(duration),
                            err
                        );
                        if let Err(err) = tx.send(ControlChanMsg::ConnectionReset).await {
                            slog::error!(self.logger, "Could not notify control channel of failed MLSD: {:?}", err);
                        }
                    }
                }
            }
            Err(err) => {
                let duration = start_time.elapsed();
                slog::warn!(
                    self.logger,
                    "Failed to retrieve directory list for path {:?} (MLSD command) from storage backend after {}: {:?}",
                    path,
                    HumanDuration(duration),
                    err,
                );

                categorize_and_register_error(&self.logger, &err, "mlsd");

                if let Err(err) = tx.send(ControlChanMsg::StorageError(err)).await {
                    slog::error!(self.logger, "Could not notify control channel of error with MLSD: {:?}", err);
                }
            }
        }
    }

    fn resolve_path(&self, path: Option<String>) -> PathBuf {
        match path {
            Some(path) => {
                if path == "." {
                    self.cwd.clone()
                } else {
                    self.cwd.join(path)
                }
            }
            None => self.cwd.clone(),
        }
    }
}

/// Starts processing for the data connection. This will spawn a new async task that will wait for
/// a command from the control channel after which it will start to process the specified socket
/// that is connected to the client.
///
/// logger: logger set up with needed context for use by the data channel.
/// session_arc: the user session that is also shared with the control channel.
/// socket: the data socket we'll be working with.
/// peer_ip: optional client IP for the data connection when already known from a PROXY header or
/// accepted prebound connection rather than the socket's direct peer address.
#[tracing_attributes::instrument]
pub async fn spawn_processing<Storage, User>(logger: slog::Logger, session_arc: SharedSession<Storage, User>, mut socket: TcpStream, peer_ip: Option<IpAddr>)
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    // We introduce a block scope here to keep the lock on the session minimal. We basically copy the needed info
    // out and then unlock.

    let command_executor = {
        let mut session = session_arc.lock().await;

        let datachan_ip = match peer_ip {
            Some(ip) => ip,
            None => match socket.peer_addr() {
                Ok(datachan_addr) => datachan_addr.ip(),
                Err(err) => {
                    slog::error!(logger, "Couldn't determine data channel address: {:?}", err);
                    return;
                }
            },
        };
        // Canonical forms: on a dual-stack listener an IPv4 client is an IPv4-mapped IPv6
        // address on the control channel and a plain IPv4 one on an active data channel.
        // Using `client_addr()` compares against the PROXY header client IP in proxy protocol
        // mode rather than the proxy socket IP.
        let (controlchan_ip, datachan_ip) = canonical_peer_ips(session.client_addr().ip(), datachan_ip);
        if controlchan_ip != datachan_ip {
            if let Err(err) = socket.shutdown().await {
                slog::error!(
                    logger,
                    "Couldn't close datachannel for IP ({}) that does not match the IP({}) of the control channel: {:?}",
                    datachan_ip,
                    controlchan_ip,
                    err
                )
            } else {
                slog::warn!(
                    logger,
                    "Closing datachannel for IP ({}) that does not match the IP({}) of the control channel.",
                    datachan_ip,
                    controlchan_ip
                )
            }
            return;
        }

        let username = session.username.as_ref().cloned().unwrap_or_else(|| String::from("unknown"));
        let logger = logger.new(slog::o!("username" => username));
        let control_msg_tx: Sender<ControlChanMsg> = match session.control_msg_tx {
            Some(ref tx) => tx.clone(),
            None => {
                slog::error!(logger, "Control loop message sender expected to be set up. Aborting data loop.");
                return;
            }
        };
        let data_cmd_rx = match session.data_cmd_rx.take() {
            Some(rx) => rx,
            None => {
                slog::error!(logger, "Data loop command receiver expected to be set up. Aborting data loop.");
                return;
            }
        };
        let data_abort_rx = match session.data_abort_rx.take() {
            Some(rx) => rx,
            None => {
                slog::error!(logger, "Data loop abort receiver expected to be set up. Aborting data loop.");
                return;
            }
        };
        // Whether TLS is used is decided per transfer command, in `execute`.
        let tls_policy = DataTlsPolicy {
            ftps_mode: session.ftps_config.clone(),
            session_reuse: session.ftps_session_reuse,
            cmd_tls_established: session.cmd_tls.was_established(),
            control_cert_chain: session.cert_chain.clone(),
        };
        let command_executor = DataCommandExecutor {
            user: session.user.clone(),
            socket,
            control_msg_tx,
            storage: Arc::clone(&session.storage),
            listener: session.listener.clone(),
            cwd: session.cwd.clone(),
            tls_policy,
            logger,
            data_abort_rx: Some(data_abort_rx),
            data_cmd_rx: Some(data_cmd_rx),
        };

        // The control channel need to know if the data channel is busy so that it doesn't time out
        // while the session is still in progress.
        session.data_busy = true;

        command_executor
    };

    tokio::spawn(command_executor.execute(session_arc));
}

#[derive(Debug)]
enum ListCommand {
    List,
    Nlst,
}

impl ListCommand {
    fn as_str(&self) -> &'static str {
        match self {
            ListCommand::List => "LIST",
            ListCommand::Nlst => "NLST",
        }
    }

    fn as_lower_str(&self) -> &'static str {
        match self {
            ListCommand::List => "list",
            ListCommand::Nlst => "nlst",
        }
    }
}

pub(crate) fn canonical_peer_ips(control: IpAddr, data: IpAddr) -> (IpAddr, IpAddr) {
    (control.to_canonical(), data.to_canonical())
}

#[cfg(test)]
mod tests {
    use super::canonical_peer_ips;
    use std::net::IpAddr;

    #[test]
    fn canonical_peer_ips_matches_ipv4_and_ipv4_mapped_ipv6() {
        let mapped: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        let plain: IpAddr = "127.0.0.1".parse().unwrap();

        let (control, data) = canonical_peer_ips(mapped, plain);
        assert_eq!(control, data);
        assert_eq!(control, plain);

        let (control, data) = canonical_peer_ips(plain, mapped);
        assert_eq!(control, data);
        assert_eq!(data, plain);
    }

    #[test]
    fn canonical_peer_ips_rejects_different_hosts_and_address_families() {
        let mapped_a: IpAddr = "::ffff:10.0.0.1".parse().unwrap();
        let plain_b: IpAddr = "10.0.0.2".parse().unwrap();
        let (control, data) = canonical_peer_ips(mapped_a, plain_b);
        assert_ne!(control, data);

        let v6_loopback: IpAddr = "::1".parse().unwrap();
        let v4_loopback: IpAddr = "127.0.0.1".parse().unwrap();
        let (control, data) = canonical_peer_ips(v6_loopback, v4_loopback);
        assert_ne!(control, data);
    }
}
