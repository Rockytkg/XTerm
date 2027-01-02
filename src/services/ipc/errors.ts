/**
 * 统一的 IPC 错误契约解析。
 *
 * Tauri 命令的失败可能以 JSON 字符串（内嵌在 Error.message 或直接作为拒绝值）
 * 或已结构化的对象到达：兼容 TerminalApiError（errorCode/message/recoverable）
 * 与 ConnectionError（code/detail/retryable）两种键名，以及裸字符串错误。统一归一为
 * ConnectionErrorInfo，其中 code 恒为小写，可直接拼接 `connectionErrors.${code}` 本地化键。
 */

export interface ConnectionErrorInfo {
  title: string;
  message: string;
  detail: string;
  code: string;
  recoverable: boolean;
  args?: Record<string, unknown>;
  [key: string]: unknown;
}

const CONNECTION_ERROR_FALLBACK: ConnectionErrorInfo = {
  title: "",
  message: "",
  detail: "",
  code: "unknown",
  recoverable: false,
};

// 同一 Error/对象可能被 format 与 isNotActive 多次查询，缓存避免重复 JSON.parse。
const objectParseCache = new WeakMap<object, ConnectionErrorInfo>();

function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorFromObject(value: unknown): ConnectionErrorInfo | null {
  if (!isRecord(value)) return null;
  const code = nonEmptyString(value.code) || nonEmptyString(value.errorCode);
  const message = nonEmptyString(value.message);
  const detail = nonEmptyString(value.detail) || message;
  if (!code && !message && !detail) return null;
  const args = isRecord(value.args) ? value.args : undefined;
  return {
    title: nonEmptyString(value.title),
    message,
    detail,
    code: (code || "unknown").toLowerCase(),
    recoverable: Boolean(value.recoverable ?? value.retryable),
    ...(args ? { args } : {}),
  };
}

function parseConnectionError(error: unknown): ConnectionErrorInfo {
  if (!error) return { ...CONNECTION_ERROR_FALLBACK };

  if (typeof error === "object") {
    const cached = objectParseCache.get(error);
    if (cached) return cached;
    const record = error as Record<string, unknown>;
    const rawMessage = typeof record.message === "string" ? record.message : "";
    const formatted = errorFromObject(tryParseJson(rawMessage)) ??
      errorFromObject(tryParseJson(record.error)) ??
      errorFromObject(isRecord(record.error) ? record.error : null) ??
      errorFromObject(record) ?? {
        ...CONNECTION_ERROR_FALLBACK,
        message: rawMessage || String(error),
        detail: rawMessage || String(error),
      };
    objectParseCache.set(error, formatted);
    return formatted;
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

export function formatConnectionError(error: unknown): ConnectionErrorInfo {
  return parseConnectionError(error);
}

/**
 * 后端会话/连接已不在活跃状态——属于预期内的关闭竞态，调用方应静默容错。
 */
export function isConnectionNotActiveError(error: unknown): boolean {
  return parseConnectionError(error).code === "connection_not_active";
}

export type ConnectionErrorTranslate = (key: string, args?: Record<string, unknown>) => string;
export type ConnectionErrorTe = (key: string) => boolean;

/**
 * 将错误本地化为连接错误提示文案：命中 `connectionErrors.${code}` 词条时按词条渲染，
 * 否则回退原始 detail。默认 unknown 词条同样参与 `te` 查找（与连接状态角标一致）；
 * 传 `localizeUnknown: false` 时跳过 unknown 词条，供会话控制等需保留原始诊断信息的场景使用。
 */
export function localizeConnectionError(
  t: ConnectionErrorTranslate,
  te: ConnectionErrorTe,
  error: unknown,
  options?: { localizeUnknown?: boolean },
): string {
  if (!error) return "";
  const formatted = formatConnectionError(error);
  const code = formatted.code || "unknown";
  const key = `connectionErrors.${code}`;
  if ((options?.localizeUnknown !== false || code !== "unknown") && te(key)) {
    return t(key, formatted.args ?? {});
  }
  if (options?.localizeUnknown === false) {
    return formatted.detail || formatted.message || String(error);
  }
  return formatted.detail || t("connectionErrors.unknown");
}
