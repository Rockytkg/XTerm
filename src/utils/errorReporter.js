// Promise 可以拒绝任意对象。避免序列化整个 IPC 请求、组件实例或凭证。
function describe(reason) {
  try {
    const message =
      reason?.message ?? (typeof reason === "object" && reason ? reason.name : reason);
    return String(reason?.stack || message || "Unknown error")
      .slice(0, 4000)
      .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1***@")
      .replace(/((?:password|token|passphrase)\s*[:=]\s*)[^&\s]+/gi, "$1***");
  } catch {
    return "Unreadable error";
  }
}

function diagnosticContext(context) {
  const result = {};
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

export function createErrorReporter(log, show, now = Date.now) {
  const recent = new Map();
  let reporting = false;
  return (source, reason, context = {}, fatal = true) => {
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
      if (recent.size >= 64) recent.delete(recent.keys().next().value);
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
