// UI 提示只取可读 message，不拼接堆栈或完整对象。
export function errorMessage(error: unknown, fallback = ""): string {
  if (error !== null && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (message) return String(message);
  }
  if (error instanceof Error && error.name) return error.name;
  if (typeof error === "string" && error) return error;
  return fallback || String(error ?? "");
}

// Promise 可以拒绝任意对象。避免序列化整个 IPC 请求、组件实例或凭证。
function describe(reason: unknown): string {
  try {
    const record = reason as
      { message?: unknown; name?: unknown; stack?: string } | null | undefined;
    const message =
      record?.message ?? (typeof reason === "object" && reason ? record?.name : reason);
    return String(record?.stack || message || "Unknown error")
      .slice(0, 4000)
      .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1***@")
      .replace(/((?:password|token|passphrase)\s*[:=]\s*)[^&\s]+/gi, "$1***");
  } catch {
    return "Unreadable error";
  }
}

function diagnosticContext(
  context?: Record<string, unknown> | null,
): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const key of ["component", "route", "info", "file", "line", "column"]) {
    try {
      const value = context?.[key];
      if (typeof value === "string") result[key] = describe(value).slice(0, 256);
      if (typeof value === "number") result[key] = value;
    } catch {
      // 单个属性读取失败时保留其他定位信息。
    }
  }
  return result;
}

export function createErrorReporter(
  log: (source: string, fields: Record<string, unknown>) => void,
  show: (message: string) => void,
  now: () => number = Date.now,
) {
  const recent = new Map<string, { time: number; count: number }>();
  let reporting = false;
  return (
    source: string,
    reason: unknown,
    context: Record<string, unknown> = {},
    fatal = true,
  ): void => {
    if (reporting) return;
    reporting = true;
    try {
      const detail = describe(reason);
      const fields = diagnosticContext(context);
      const key = JSON.stringify([source, fatal, fields, detail]);
      const time = now();
      const previous = recent.get(key);
      if (previous && time >= previous.time && time - previous.time < 2000) {
        previous.count++;
        return;
      }
      recent.delete(key);
      const oldestKey = recent.keys().next().value;
      if (recent.size >= 64 && oldestKey !== undefined) recent.delete(oldestKey);
      recent.set(key, { time, count: 0 });
      const [message, ...frames] = detail.split("\n", 7);
      try {
        log(source, { ...fields, message, frames, suppressed: previous?.count ?? 0 });
      } catch {
        // 日志不可用时仍要提供重新加载入口。
      }
      if (fatal) show([source, ...Object.values(fields).filter(Boolean), detail].join("\n"));
    } catch {
      // 兜底自身不能再触发全局 error。
    } finally {
      reporting = false;
    }
  };
}
