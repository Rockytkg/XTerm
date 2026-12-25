//! The [RFC 2428](https://www.rfc-editor.org/rfc/rfc2428#section-2) Extended Port (`EPRT`) command.
//! It supplies an IPv4 or IPv6 address and port for an active data connection.

use crate::{
    auth::UserDetail,
    server::{
        controlchan::{
            Reply, ReplyCode,
            error::ControlChanError,
            handler::{CommandContext, CommandHandler},
        },
        datachan,
    },
    storage::{Metadata, StorageBackend},
};
use async_trait::async_trait;
use std::net::{IpAddr, SocketAddr};
use tokio::net::TcpStream;

/// The [RFC 2428](https://www.rfc-editor.org/rfc/rfc2428#section-2) Extended Port (`EPRT`) command.
#[derive(Debug)]
pub struct Eprt {
    addr: String,
}

impl Eprt {
    pub fn new(addr: String) -> Self {
        Self { addr }
    }
}

// RFC 2428 section 2: <d><net-prt><d><net-addr><d><tcp-port><d>.
// Protocol 1 is IPv4 and protocol 2 is IPv6; the delimiter is chosen by the client.
#[derive(Debug, PartialEq, Eq)]
enum EprtParseError {
    Syntax,
    UnsupportedProtocol,
}

fn parse_eprt(value: &str) -> Result<SocketAddr, EprtParseError> {
    let delimiter = value.chars().next().ok_or(EprtParseError::Syntax)?;
    if !(33..=126).contains(&(delimiter as u32)) || delimiter.is_ascii_alphanumeric() || value.len() < 5 {
        return Err(EprtParseError::Syntax);
    }
    let fields: Vec<&str> = value.split(delimiter).collect();
    if fields.len() != 5 || !fields[0].is_empty() || !fields[4].is_empty() {
        return Err(EprtParseError::Syntax);
    }
    if !matches!(fields[1], "1" | "2") {
        return Err(EprtParseError::UnsupportedProtocol);
    }
    let ip: IpAddr = fields[2].parse().map_err(|_| EprtParseError::Syntax)?;
    if !matches!((fields[1], ip), ("1", IpAddr::V4(_)) | ("2", IpAddr::V6(_))) {
        return Err(EprtParseError::Syntax);
    }
    let port: u16 = fields[3].parse().map_err(|_| EprtParseError::Syntax)?;
    if port == 0 {
        return Err(EprtParseError::Syntax);
    }
    Ok(SocketAddr::new(ip, port))
}

#[async_trait]
impl<Storage, User> CommandHandler<Storage, User> for Eprt
where
    User: UserDetail + 'static,
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
{
    #[tracing_attributes::instrument]
    async fn handle(&self, args: CommandContext<Storage, User>) -> Result<Reply, ControlChanError> {
        let addr = match parse_eprt(&self.addr) {
            Ok(addr) => addr,
            Err(EprtParseError::Syntax) => return Ok(Reply::new(ReplyCode::ParameterSyntaxError, "Invalid EPRT address format")),
            Err(EprtParseError::UnsupportedProtocol) => {
                return Ok(Reply::new(ReplyCode::UnsupportedNetworkProtocol, "Network protocol not supported, use (1,2)"));
            }
        };
        let CommandContext {
            logger,
            tx_control_chan,
            session,
            ..
        } = args;
        // RFC 2577 (the FTP bounce attack): an active-mode address must refer to the control peer
        // on an unprivileged port so the command cannot probe unrelated hosts or privileged ports.
        let client_ip = session.lock().await.client_addr().ip().to_canonical();
        if addr.ip().to_canonical() != client_ip || addr.port() < 1024 {
            slog::warn!(
                logger,
                "Refusing EPRT {}: it must name the address of the client ({}) and a port of 1024 or above",
                addr,
                client_ip
            );
            return Ok(Reply::new(ReplyCode::ParameterSyntaxError, "Illegal EPRT address"));
        }
        let stream = match TcpStream::connect(addr).await {
            Ok(stream) => stream,
            Err(err) => {
                slog::error!(logger, "Could not connect to client for active mode: {}", err);
                return Ok(Reply::new(ReplyCode::CantOpenDataConnection, "Could not establish data connection"));
            }
        };
        super::active_common::setup_inter_loop_comms(session.clone(), tx_control_chan).await;
        datachan::spawn_processing(logger, session, stream, None).await;
        Ok(Reply::new(ReplyCode::CommandOkay, "EPRT command successful"))
    }
}

#[cfg(test)]
mod tests {
    use super::{EprtParseError, parse_eprt};

    #[test]
    fn parses_extended_addresses() {
        assert_eq!(parse_eprt("|1|127.0.0.1|1024|").unwrap().to_string(), "127.0.0.1:1024");
        assert_eq!(parse_eprt("!2!::1!65535!").unwrap().to_string(), "[::1]:65535");
        for value in [
            "",
            "|1|::1|123|",
            "|2|127.0.0.1|123|",
            "|1|127.0.0.1|0|",
            "|1|127.0.0.1|65536|",
            "|1|127.0.0.1|123",
            "|1|127.0.0.1|123|extra|",
        ] {
            assert_eq!(parse_eprt(value), Err(EprtParseError::Syntax), "{value}");
        }
        assert_eq!(parse_eprt("|3|::1|123|"), Err(EprtParseError::UnsupportedProtocol));
    }
}
