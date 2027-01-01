/**
 * 统一的 IPC 错误契约解析。
 *
 * Tauri 命令的失败可能以 JSON 字符串（内嵌在 Error.message 或直接作为拒绝值）
 * 或已结构化的对象到达：兼容 TerminalApiError（errorCode/message/recoverable）
 * 与 ConnectionError（code/detail/retryable）两种键名，以及裸字符串错误。统一归一为
 * `{ title, message, detail, code, recoverable, args }`，其中 code 恒为小写，
 * 可直接拼接 `connectionErrors.${code}` 本地化键。
 */

const CONNECTION_ERROR_FALLBACK = {
  title: "",
  message: "",
  detail: "",
  code: "unknown",
  recoverable: false,
};

function tryParseJson(str) {
  if (typeof str !== "string") return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function errorFromObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  const code = obj.code || obj.errorCode || "";
  const message = obj.message || "";
  const detail = obj.detail || message || "";
  if (!code && !message && !detail) return null;
  return {
    title: obj.title || "",
    message,
    detail,
    code: String(code || "unknown").toLowerCase(),
    recoverable: !!(obj.recoverable ?? obj.retryable),
    args: obj.args && typeof obj.args === "object" ? obj.args : undefined,
  };
}

export function formatConnectionError(error) {
  if (!error) return { ...CONNECTION_ERROR_FALLBACK };
  if (typeof error === "object") {
    return (
      errorFromObject(tryParseJson(error.message)) ??
      errorFromObject(tryParseJson(error.error)) ??
      errorFromObject(typeof error.error === "object" ? error.error : null) ??
      errorFromObject(error) ?? {
        ...CONNECTION_ERROR_FALLBACK,
        message: String(error.message || error),
        detail: String(error.message || error),
      }
    );
  }
  if (typeof error === "string") {
    return (
      errorFromObject(tryParseJson(error)) ?? {
        ...CONNECTION_ERROR_FALLBACK,
        message: error,
        detail: error,
      }
    );
  }
  return { ...CONNECTION_ERROR_FALLBACK, message: String(error), detail: String(error) };
}

/**
 * 后端会话/连接已不在活跃状态——属于预期内的关闭竞态，调用方应静默容错。
 */
export function isConnectionNotActiveError(error) {
  return formatConnectionError(error).code === "connection_not_active";
}
