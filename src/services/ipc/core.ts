import { invoke } from "@tauri-apps/api/core";
import { createLogger, isLogLevelEnabled, summarizeValue } from "../../utils/logger.ts";
import { createRuntimeId } from "../../utils/runtimeIds.ts";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";

export interface IpcLogger {
  withContext(context?: Record<string, unknown>): IpcLogger;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
}

export interface IpcRequestOptions {
  scope?: string | IpcLogger;
  level?: LogLevel;
  successLevel?: LogLevel;
  failureLevel?: LogLevel;
  action?: string;
  requestId?: string;
  context?: Record<string, unknown>;
  // 摘要回调只用于日志序列化，结果与入参均为任意可克隆值。
  summarizePayload?: (payload: any) => unknown;
  summarizeResult?: (result: any) => unknown;
}

const ipcLogger = createLogger("frontend.ipc");

function inferScope(command: string): string {
  if (command.startsWith("terminal_highlight_")) return "frontend.highlight.ipc";
  if (command.startsWith("terminal_")) return "frontend.terminal.ipc";
  if (command.startsWith("sftp_") || command.startsWith("preview_")) return "frontend.sftp.ipc";
  if (command.startsWith("connection_") || command === "workspace_bootstrap") {
    return "frontend.workspace.ipc";
  }
  if (command.startsWith("credentials_")) return "frontend.credentials.ipc";
  if (command.startsWith("preferences_") || command === "setting_set") {
    return "frontend.preferences.ipc";
  }
  if (command.includes("proxy")) return "frontend.proxy.ipc";
  if (command.startsWith("path_settings_")) return "frontend.paths.ipc";
  if (command.startsWith("session_recording_")) return "frontend.recording.ipc";
  if (command.startsWith("log_")) return "frontend.logging.ipc";
  return "frontend.ipc";
}

function inferStartLevel(command: string): LogLevel {
  if (command.includes("list") || command.includes("get") || command.includes("bootstrap")) {
    return "debug";
  }
  return "info";
}

function resolveLogger(scope?: string | IpcLogger): IpcLogger {
  return typeof scope === "string" ? createLogger(scope) : (scope ?? ipcLogger);
}

function resolveSummary(value: unknown, summary?: (value: any) => unknown): unknown {
  return typeof summary === "function" ? summary(value) : summarizeValue(value, 0, undefined);
}

export async function invokeIpc<T = unknown>(
  command: string,
  payload?: Record<string, unknown> | undefined,
  options?: IpcRequestOptions,
): Promise<T> {
  const opts = options ?? {};
  const requestId = opts.requestId || createRuntimeId();
  const logger = resolveLogger(opts.scope || inferScope(command)).withContext({
    requestId,
    command,
    ...(opts.context || {}),
  });
  const action = opts.action || command;
  const startLevel = opts.level || inferStartLevel(command);
  const successLevel = opts.successLevel || startLevel;
  const failureLevel = opts.failureLevel || "error";
  const start = performance.now();

  // 级别关闭时 emit 会原样丢弃，提前判断以跳过 resolveSummary 的序列化开销。
  if (isLogLevelEnabled(startLevel)) {
    logger[startLevel]("request.start", {
      action,
      payload: resolveSummary(payload, opts.summarizePayload),
    });
  }

  try {
    const result = payload === undefined ? await invoke(command) : await invoke(command, payload);
    if (isLogLevelEnabled(successLevel)) {
      logger[successLevel]("request.success", {
        action,
        durationMs: Math.round(performance.now() - start),
        result: resolveSummary(result, opts.summarizeResult),
      });
    }
    return result as T;
  } catch (error) {
    if (isLogLevelEnabled(failureLevel)) {
      logger[failureLevel]("request.failed", {
        action,
        durationMs: Math.round(performance.now() - start),
        error,
        payload: resolveSummary(payload, opts.summarizePayload),
      });
    }
    throw error;
  }
}
