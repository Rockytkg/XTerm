import { invoke } from "@tauri-apps/api/core";
import { createLogger, isLogLevelEnabled, summarizeValue } from "../../utils/logger.ts";
import type { LogLevel } from "../../utils/logger.ts";
import { createRuntimeId } from "../../utils/runtimeIds.ts";

export type { LogLevel } from "../../utils/logger.ts";

export interface IpcLogger {
  withContext(context?: Record<string, unknown>): IpcLogger;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
}

export interface IpcRequestOptions<TPayload = Record<string, any>, TResult = any> {
  scope?: string | IpcLogger;
  level?: LogLevel;
  successLevel?: LogLevel;
  failureLevel?: LogLevel;
  action?: string;
  requestId?: string;
  context?: Record<string, unknown>;
  // 泛型默认值保持既有免标注回调可访问属性，调用方也可显式收窄。
  summarizePayload?: (payload: TPayload) => unknown;
  summarizeResult?: (result: TResult) => unknown;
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

type InvokePayload = Parameters<typeof invoke>[1];

function buildRequestLogger(opts: IpcRequestOptions, command: string): IpcLogger {
  return resolveLogger(opts.scope || inferScope(command)).withContext({
    requestId: opts.requestId || createRuntimeId(),
    command,
    ...opts.context,
  });
}

export async function invokeIpc<T = unknown>(
  command: string,
  payload?: object | undefined,
  options?: IpcRequestOptions,
): Promise<T> {
  const opts = options ?? {};
  const action = opts.action || command;
  const startLevel = opts.level || inferStartLevel(command);
  const successLevel = opts.successLevel || startLevel;
  const failureLevel = opts.failureLevel || "error";
  const startEnabled = isLogLevelEnabled(startLevel);
  const successEnabled = isLogLevelEnabled(successLevel);
  const start = performance.now();
  let logger: IpcLogger | null = null;

  if (startEnabled) {
    logger = buildRequestLogger(opts, command);
    logger[startLevel]("request.start", {
      action,
      payload: resolveSummary(payload, opts.summarizePayload),
    });
  }

  try {
    const result =
      payload === undefined
        ? await invoke(command)
        : await invoke(command, payload as InvokePayload);
    if (successEnabled) {
      logger ??= buildRequestLogger(opts, command);
      logger[successLevel]("request.success", {
        action,
        durationMs: Math.round(performance.now() - start),
        result: resolveSummary(result, opts.summarizeResult),
      });
    }
    return result as T;
  } catch (error) {
    if (isLogLevelEnabled(failureLevel)) {
      logger ??= buildRequestLogger(opts, command);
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
