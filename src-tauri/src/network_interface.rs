use std::net::IpAddr;

use if_addrs::get_if_addrs;
use serde::Serialize;

pub(crate) const DEFAULT_WILDCARD_BIND_IP: &str = "0.0.0.0";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkInterface {
    pub name: String,
    pub ip: String,
    pub is_loopback: bool,
}

pub(crate) fn resolve_network_interfaces() -> Result<Vec<NetworkInterface>, String> {
    let mut addresses =
        std::collections::BTreeMap::<IpAddr, std::collections::BTreeSet<String>>::new();
    for interface in get_if_addrs().map_err(|error| format!("failed to enumerate NICs: {error}"))? {
        let ip = interface.ip();
        // SocketAddr built from IpAddr cannot carry a link-local scope ID.
        if ip.is_unspecified()
            || ip.is_multicast()
            || matches!(ip, IpAddr::V6(v6) if v6.is_unicast_link_local())
        {
            continue;
        }
        addresses.entry(ip).or_default().insert(interface.name);
    }
    Ok(addresses
        .into_iter()
        .map(|(ip, names)| NetworkInterface {
            name: names.into_iter().collect::<Vec<_>>().join(", "),
            ip: ip.to_string(),
            is_loopback: ip.is_loopback(),
        })
        .collect())
}

// A saved address can temporarily disappear. Only bind() can establish availability.
pub(crate) fn validate_bind_ip(bind_ip: &str) -> Result<IpAddr, String> {
    bind_ip
        .parse::<IpAddr>()
        .map_err(|_| format!("invalid bind IP address '{bind_ip}'"))
}

pub(crate) fn effective_bind_ip(value: &str) -> String {
    let Ok(ip) = value.trim().parse::<IpAddr>() else {
        return DEFAULT_WILDCARD_BIND_IP.into();
    };
    let ip = ip.to_canonical();
    if ip.is_unspecified() || ip.is_loopback() {
        return ip.to_string();
    }
    if ip.is_multicast()
        || matches!(ip, IpAddr::V6(v6) if v6.is_unicast_link_local())
        || get_if_addrs().is_ok_and(|list| !list.iter().any(|nic| nic.ip() == ip))
    {
        return DEFAULT_WILDCARD_BIND_IP.into();
    }
    ip.to_string()
}

pub(crate) fn load_bind_ip(
    store: &impl crate::storage::repository::SettingsRepository,
    key: &str,
) -> String {
    let Ok(Some(saved)) = store.setting_value(key) else {
        return DEFAULT_WILDCARD_BIND_IP.into();
    };
    let address = effective_bind_ip(&saved);
    if address != saved {
        if let Err(error) = store.set_setting(key, &address) {
            log::warn!(target: "network_interface", "Failed to repair {key}: {error}");
        }
    }
    address
}
