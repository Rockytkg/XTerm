use serde::Serialize;
use thiserror::Error;

#[derive(Clone, Debug, Error, Serialize)]
#[error("{code}: {detail}")]
#[serde(rename_all = "camelCase")]
pub struct ConnectionError {
    pub(crate) code: &'static str,
    pub(crate) detail: String,
    pub(crate) retryable: bool,
    /// 前端用于本地化错误消息的结构化参数。与 `detail` 分开存放，
    /// 避免英文调试细节混入翻译后的用户可见文案。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) args: Option<serde_json::Value>,
}

impl ConnectionError {
    pub(crate) fn new(code: &'static str, detail: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            detail: detail.into(),
            retryable,
            args: None,
        }
    }

    pub(crate) fn with_args(
        code: &'static str,
        detail: impl Into<String>,
        args: impl Into<serde_json::Value>,
        retryable: bool,
    ) -> Self {
        Self {
            code,
            detail: detail.into(),
            retryable,
            args: Some(args.into()),
        }
    }

    pub(crate) fn invalid(detail: impl Into<String>) -> Self {
        Self::new("INVALID_REQUEST", detail, false)
    }

    pub(crate) fn unsupported(detail: impl Into<String>) -> Self {
        Self::new("UNSUPPORTED_OPERATION", detail, false)
    }

    pub(crate) fn validation(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(code, detail, false)
    }

    pub(crate) fn cancelled() -> Self {
        Self::new(
            "connection_open_cancelled",
            "connection open was cancelled",
            false,
        )
    }

    pub(crate) fn connection_not_active(detail: impl Into<String>) -> Self {
        Self::new("connection_not_active", detail, false)
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.code == "connection_open_cancelled"
    }

    pub(crate) fn serial_port_not_found(port_name: &str, detail: String) -> Self {
        Self::with_args(
            "serial_port_not_found",
            format!("port={port_name}; {detail}"),
            serde_json::json!({ "portName": port_name, "detail": detail }),
            true,
        )
    }

    pub(crate) fn serial_port_unavailable(port_name: &str, detail: String) -> Self {
        Self::with_args(
            "serial_port_unavailable",
            format!("port={port_name}; {detail}"),
            serde_json::json!({ "portName": port_name, "detail": detail }),
            true,
        )
    }

    pub(crate) fn internal(error: String) -> Self {
        Self::new("internal_error", error, true)
    }
}

impl From<String> for ConnectionError {
    fn from(value: String) -> Self {
        Self::internal(value)
    }
}

impl From<&str> for ConnectionError {
    fn from(value: &str) -> Self {
        Self::internal(value.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::ConnectionError;

    #[test]
    fn connection_error_serializes_unified_contract() {
        let invalid = serde_json::to_value(ConnectionError::invalid("bad input")).unwrap();
        assert_eq!(invalid["code"], "INVALID_REQUEST");
        assert_eq!(invalid["detail"], "bad input");
        assert_eq!(invalid["retryable"], false);
        assert!(invalid.get("args").is_none());

        let internal = serde_json::to_value(ConnectionError::from("boom")).unwrap();
        assert_eq!(internal["code"], "internal_error");
        assert_eq!(internal["detail"], "boom");
        assert_eq!(internal["retryable"], true);
    }
}
