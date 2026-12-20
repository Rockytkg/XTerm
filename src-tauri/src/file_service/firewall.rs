use super::{
    models::{DEFAULT_FTP_PASSIVE_END, DEFAULT_FTP_PASSIVE_START},
    FileServiceProtocol,
};
use crate::{
    elevated::{self, BindSpec, BoundSocket, ServiceRule},
    firewall::{remove_service_ports_rule, FirewallProtocol},
};
use std::net::{SocketAddr, TcpListener};

impl FileServiceProtocol {
    // 放行和清理从同一份端口定义构造规则。
    pub(super) fn rule(self, port: u16) -> ServiceRule {
        let (prefix, action, protocol) = match self {
            Self::Tftp => ("XTerm TFTP", "tftp.firewall.allow", FirewallProtocol::Udp),
            Self::Ftp => ("XTerm FTP", "ftp.firewall.allow", FirewallProtocol::Tcp),
            Self::Sftp => ("XTerm SFTP", "sftp.firewall.allow", FirewallProtocol::Tcp),
        };
        let mut ports = vec![port];
        if self == Self::Ftp {
            ports.extend(DEFAULT_FTP_PASSIVE_START..=DEFAULT_FTP_PASSIVE_END);
        }
        ServiceRule {
            prefix,
            action,
            protocol,
            ports,
        }
    }

    pub(super) async fn remove_rule(self, port: u16) -> Result<(), String> {
        let rule = self.rule(port);
        let action = match self {
            Self::Tftp => "tftp.firewall.remove",
            Self::Ftp => "ftp.firewall.remove",
            Self::Sftp => "sftp.firewall.remove",
        };
        remove_service_ports_rule(rule.prefix, action, rule.ports, rule.protocol)
            .await
            .map_err(|error| error.user_message)
    }

    pub(super) async fn rollback(self, port: u16, error: String) -> String {
        match self.remove_rule(port).await {
            Ok(()) => error,
            Err(cleanup) => format!("{error}. Firewall cleanup failed: {cleanup}"),
        }
    }

    pub(super) async fn bind_tcp(self, address: SocketAddr) -> Result<TcpListener, String> {
        let sockets = elevated::bind_service_sockets(
            self.rule(address.port()),
            vec![BindSpec::tcp(address)],
            None,
        )
        .await?;
        match sockets.into_iter().next() {
            Some(BoundSocket::Tcp(socket)) => Ok(socket),
            _ => Err(self
                .rollback(
                    address.port(),
                    format!("The {self} listener was not created."),
                )
                .await),
        }
    }
}
