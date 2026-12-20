use crate::firewall::{remove_service_ports_rule, FirewallCommandError, FirewallProtocol};

pub(crate) const TFTP_RULE_PREFIX: &str = "XTerm TFTP";
pub(crate) const FTP_RULE_PREFIX: &str = "XTerm FTP";

pub(crate) async fn remove_tftp_port_rule(port: u16) -> Result<(), FirewallCommandError> {
    crate::firewall::remove_service_port_rule(
        TFTP_RULE_PREFIX,
        "tftp.firewall.remove",
        port,
        FirewallProtocol::Udp,
    )
    .await
}

pub(crate) fn ftp_ports(
    control_port: u16,
    passive_ports: std::ops::RangeInclusive<u16>,
) -> Vec<u16> {
    std::iter::once(control_port).chain(passive_ports).collect()
}

pub(crate) async fn remove_ftp_ports(
    control_port: u16,
    passive_ports: std::ops::RangeInclusive<u16>,
) -> Result<(), String> {
    let ports = ftp_ports(control_port, passive_ports);
    remove_service_ports_rule(
        FTP_RULE_PREFIX,
        "ftp.firewall.remove",
        ports,
        FirewallProtocol::Tcp,
    )
    .await
    .map_err(|error| error.user_message)
}
