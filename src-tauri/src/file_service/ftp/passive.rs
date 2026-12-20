use async_trait::async_trait;
use libunftp::options::Binder;
use std::{
    io,
    net::{IpAddr, SocketAddr},
    ops::RangeInclusive,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
use tokio::net::TcpSocket;
// 每个控制会话获得独立 Binder，共享轮转游标。只在客户端请求 PASV/EPSV
// 时占用端口，轮询一遍后向协议层返回失败，绝不越过已放行的端口范围。
#[derive(Clone, Debug, Default)]
pub(super) struct PassiveBinder(Arc<AtomicUsize>);

#[async_trait]
impl Binder for PassiveBinder {
    async fn bind(&mut self, ip: IpAddr, ports: RangeInclusive<u16>) -> io::Result<TcpSocket> {
        if ports.is_empty() || *ports.start() == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid FTP passive range",
            ));
        }
        let first = usize::from(*ports.start());
        let count = usize::from(*ports.end()) - first + 1;
        let offset = self.0.fetch_add(1, Ordering::Relaxed) % count;
        let mut denied = None;
        for index in 0..count {
            let port = (first + (offset + index) % count) as u16;
            let socket = if ip.is_ipv4() {
                TcpSocket::new_v4()?
            } else {
                TcpSocket::new_v6()?
            };
            // Windows 的 SO_REUSEADDR 允许多个监听器绑定同一端口。
            #[cfg(unix)]
            socket.set_reuseaddr(true)?;
            match socket.bind(SocketAddr::new(ip, port)) {
                Ok(()) => return Ok(socket),
                Err(error) if error.kind() == io::ErrorKind::AddrInUse => continue,
                // Windows 保留端口可能返回 WSAEACCES，范围内其他端口仍可用。
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    denied = Some(error)
                }
                Err(error) => return Err(error),
            }
        }
        Err(denied.unwrap_or_else(|| {
            io::Error::new(io::ErrorKind::AddrInUse, "FTP passive ports exhausted")
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use tokio::net::TcpListener;
    #[tokio::test]
    async fn passive_bind_skips_occupied_port_and_rejects_zero() {
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut binder = PassiveBinder::default();
        let busy = TcpListener::bind((ip, 0)).await.unwrap();
        let port = busy.local_addr().unwrap().port();
        let end = port.saturating_add(32);
        if end == port {
            return;
        }
        let socket = binder.bind(ip, port..=end).await.unwrap();
        assert!((port + 1..=end).contains(&socket.local_addr().unwrap().port()));
        let invalid = binder.bind(ip, 0..=1).await.unwrap_err();
        assert_eq!(invalid.kind(), io::ErrorKind::InvalidInput);
    }
}
