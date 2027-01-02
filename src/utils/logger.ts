import { sliceGraphemePrefix } from "./grapheme.ts";

const LOG_LEVEL_PRIORITY = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
  trace: 4,
});
export type LogLevel = keyof typeof LOG_LEVEL_PRIORITY;

const DEV_CONSOLE_ENABLED = import.meta.env?.DEV === true;
const DEFAULT_LOG_LEVEL: LogLevel = DEV_CONSOLE_ENABLED ? "debug" : "error";

let activeLogLevel: LogLevel = DEFAULT_LOG_LEVEL;
let logSequence = 0;

function normalizeLogLevel(level: unknown): LogLevel {
  return typeof level === "string" && Object.hasOwn(LOG_LEVEL_PRIORITY, level)
    ? (level as LogLevel)
    : DEFAULT_LOG_LEVEL;
}

function shouldLog(level: LogLevel): boolean {
  return DEV_CONSOLE_ENABLED && LOG_LEVEL_PRIORITY[level] <= LOG_LEVEL_PRIORITY[activeLogLevel];
}

// 生产环境把 error/warn 转发到 tauri-plugin-log 的 Webview target，写入后端日志文件；
// info/debug 仍只在 DEV 输出。动态加载避免 node 单测与非 Tauri 环境解析失败。
let pluginLogModulePromise: Promise<typeof import("@tauri-apps/plugin-log") | null> | null = null;

function pluginLogModule() {
  if (!pluginLogModulePromise) {
    pluginLogModulePromise = import("@tauri-apps/plugin-log").catch(() => null);
  }
  return pluginLogModulePromise;
}

function shouldForwardToBackend(level: LogLevel): boolean {
  if (DEV_CONSOLE_ENABLED) return false;
  if (level !== "error" && level !== "warn") return false;
  if (typeof window === "undefined") return false;
  return LOG_LEVEL_PRIORITY[level] <= LOG_LEVEL_PRIORITY[activeLogLevel];
}

// 与 ScopedLogger.emit 使用相同的输出条件，关闭时调用方可跳过日志参数的序列化。
export function isLogLevelEnabled(level: LogLevel): boolean {
  return shouldLog(level) || shouldForwardToBackend(level);
}

function stringifyDetails(details: unknown[]): string {
  try {
    return JSON.stringify(details);
  } catch {
    return "[unserializable details]";
  }
}

function forwardToBackendLog(
  level: LogLevel,
  scope: string,
  message: string,
  entry: { details?: unknown[] },
): void {
  void pluginLogModule()
    .then((mod) => {
      const forward = level === "error" ? mod?.error : mod?.warn;
      if (typeof forward !== "function") return;
      const details = entry.details?.length ? ` ${stringifyDetails(entry.details)}` : "";
      return forward(`[${scope}] ${message}${details}`);
    })
    .catch(() => {});
}

function padTimestampPart(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocalTimestamp(date = new Date()) {
  const year = date.getFullYear();
  const month = padTimestampPart(date.getMonth() + 1);
  const day = padTimestampPart(date.getDate());
  const hours = padTimestampPart(date.getHours());
  const minutes = padTimestampPart(date.getMinutes());
  const seconds = padTimestampPart(date.getSeconds());

  return {
    date: `${year}-${month}-${day}`,
    time: `${hours}:${minutes}:${seconds}`,
  };
}

function summarizeString(value: string): string {
  if (value.length <= 160) return value;
  return `${sliceGraphemePrefix(value, 157)}...`;
}

function summarizeError(error: unknown) {
  const err = error as { name?: string; message?: string; code?: unknown; detail?: unknown } | null;
  return {
    name: err?.name || "Error",
    message: err?.message || String(error),
    code: err?.code,
    detail: err?.detail,
  };
}

function summarizeObject(value: object, depth: number, seen: WeakSet<object>): unknown {
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const items: unknown[] = value.slice(0, 5).map((item) => summarizeValue(item, depth + 1, seen));
    if (value.length > items.length) items.push(`...(${value.length - items.length} more)`);
    return items;
  }

  const entries = Object.entries(value);
  const summary: Record<string, unknown> = {};
  for (const [index, [key, entryValue]] of entries.entries()) {
    if (index >= 8) {
      summary.__truncated = `${entries.length - index} more keys`;
      break;
    }
    summary[key] = summarizeValue(entryValue, depth + 1, seen);
  }
  return summary;
}

export function summarizeValue(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  if (value instanceof Error) return summarizeError(value);
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return summarizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (depth >= 2) {
    if (Array.isArray(value)) return `[Array(${value.length})]`;
    return "[Object]";
  }
  // 惰性创建 WeakSet，仅在需要检测循环引用时分配
  const cycleGuard = seen || new WeakSet();
  return summarizeObject(value as object, depth, cycleGuard);
}

interface LogEntry {
  [key: string]: unknown;
  seq: number;
  date: string;
  time: string;
  level: LogLevel;
  details?: unknown[];
}

function makeEntry(
  scope: string,
  level: LogLevel,
  context: Record<string, unknown>,
  args: unknown[],
): { entry: LogEntry; message: string } {
  const timestamp = formatLocalTimestamp();
  const [firstArg, ...restArgs] = args;
  const hasStringMessage = typeof firstArg === "string";
  const message = hasStringMessage ? firstArg : "event";
  const details = (hasStringMessage ? restArgs : args).map((value) => summarizeValue(value));

  const entry: LogEntry = {
    seq: ++logSequence,
    date: timestamp.date,
    time: timestamp.time,
    level,
    scope,
    ...context,
  };

  if (details.length > 0) {
    entry.details = details;
  }

  return { entry, message };
}

function consoleMethod(level: LogLevel): (...args: unknown[]) => void {
  if (level === "trace") return console.debug.bind(console);
  return (console[level] || console.log).bind(console);
}

class ScopedLogger {
  scope: string;
  context: Record<string, unknown>;

  constructor(scope: string, context: Record<string, unknown> = {}) {
    this.scope = scope;
    this.context = context;
  }

  child(scopeOrContext: string | Record<string, unknown>, context: Record<string, unknown> = {}) {
    if (typeof scopeOrContext === "string") {
      return new ScopedLogger(`${this.scope}.${scopeOrContext}`, {
        ...this.context,
        ...context,
      });
    }
    return new ScopedLogger(this.scope, {
      ...this.context,
      ...(scopeOrContext || {}),
    });
  }

  withContext(context: Record<string, unknown> = {}) {
    return new ScopedLogger(this.scope, { ...this.context, ...context });
  }

  emit(level: LogLevel, ...args: unknown[]) {
    const consoleEnabled = shouldLog(level);
    if (!consoleEnabled && !shouldForwardToBackend(level)) return;
    const { entry, message } = makeEntry(this.scope, level, this.context, args);
    if (!consoleEnabled) {
      forwardToBackendLog(level, this.scope, message, entry);
      return;
    }
    const prefix = `[${entry.date}][${entry.time}][${level.toUpperCase()}] [${this.scope}]`;
    consoleMethod(level)(`${prefix} ${message}`, entry);
  }

  error(...args: unknown[]) {
    this.emit("error", ...args);
  }
  warn(...args: unknown[]) {
    this.emit("warn", ...args);
  }
  info(...args: unknown[]) {
    this.emit("info", ...args);
  }
  debug(...args: unknown[]) {
    this.emit("debug", ...args);
  }
  trace(...args: unknown[]) {
    this.emit("trace", ...args);
  }
}

export function createLogger(scope: string, context: Record<string, unknown> = {}): ScopedLogger {
  return new ScopedLogger(scope, context);
}

export function setGlobalLogLevel(level: unknown): LogLevel {
  activeLogLevel = normalizeLogLevel(level);
  return activeLogLevel;
}
