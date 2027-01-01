//! 共享出站 HTTP 客户端。`reqwest::Client` 持有 TLS 后端与连接池，全局只建一次复用；
//! 各请求的超时在 request builder 上单独设置。

use std::sync::OnceLock;

static SHARED_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// 返回带应用 user-agent 的进程级 HTTP 客户端。构建错误也一并缓存，
/// 让所有调用方得到一致结果，不反复初始化 TLS 后端。
pub(crate) fn shared_client() -> Result<&'static reqwest::Client, String> {
    SHARED_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(format!("xterm/{}", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    #[test]
    fn shared_client_initializes_tls_without_a_network_request() {
        super::shared_client().unwrap();
    }
}
