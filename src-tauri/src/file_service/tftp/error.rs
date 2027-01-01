use std::{io, path::Path};

/// 终止 TFTP 传输的错误。变体决定 `serve_session` 如何向对端报告失败，
/// 因此直接携带 RFC 1350 错误码，无需事后按错误字符串前缀匹配。
#[derive(Debug)]
pub(super) enum TransferError {
    /// 对端发来 ERROR 报文。按 RFC 1350 绝不以 ERROR 回应 ERROR，因此不回发报文。
    Peer(String),
    /// 服务端在传输中途关闭，并非对端过错；不回发报文。
    Shutdown,
    /// 对端失联且重传次数耗尽；此时回发 ERROR 也无人接收，故不再发送。
    Timeout(String),
    /// 其它失败：向对端发送携带此错误码的 ERROR 报文。
    Send(u16, String),
}

impl TransferError {
    pub(super) fn undefined(message: impl Into<String>) -> Self {
        Self::Send(0, message.into())
    }

    pub(super) fn not_found(message: impl Into<String>) -> Self {
        Self::Send(1, message.into())
    }

    pub(super) fn access_violation(message: impl Into<String>) -> Self {
        Self::Send(2, message.into())
    }

    pub(super) fn illegal(message: impl Into<String>) -> Self {
        Self::Send(4, message.into())
    }
}

impl std::fmt::Display for TransferError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Peer(message) | Self::Timeout(message) | Self::Send(_, message) => {
                formatter.write_str(message)
            }
            Self::Shutdown => formatter.write_str("TFTP server is shutting down"),
        }
    }
}

/// 将传输文件操作的 IO 错误映射为对应的 RFC 1350 错误码。
/// 通过 `raw_os_error` 判断磁盘已满（ENOSPC），避免 Windows 与 Unix 错误文案不同导致误判。
pub(super) fn io_transfer_error(action: &str, path: &Path, error: io::Error) -> TransferError {
    const ENOSPC: i32 = if cfg!(windows) { 112 } else { 28 };
    if error.raw_os_error() == Some(ENOSPC) {
        TransferError::Send(
            3,
            format!("disk full during {action} of '{}': {error}", path.display()),
        )
    } else {
        TransferError::undefined(format!("failed to {action} '{}': {error}", path.display()))
    }
}
