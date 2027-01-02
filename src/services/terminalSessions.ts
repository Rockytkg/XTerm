import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const terminalLogger = createLogger("frontend.terminal.service");

const runTerminalRequest = createServiceRunner({
  logger: terminalLogger,
  module: "terminalSessions",
  defaults: { level: "info", successLevel: "debug" },
});

export function deleteSshHostKey(request: Record<string, unknown>): Promise<unknown> {
  return runTerminalRequest("ssh_host_key_delete", { request }, { successLevel: "info" });
}

export function openBackendConnection(
  connectionId: string,
  options: Record<string, any> = {},
): Promise<Record<string, any>> {
  const request: Record<string, any> = { connectionId, ...options };
  return runTerminalRequest(
    "terminal_connection_open",
    { request },
    {
      summarizePayload: () => ({
        connectionId,
        openRequestId: request.openRequestId,
        trustHostKey: request.trustHostKey,
        acceptHostKeyOnce: request.acceptHostKeyOnce,
        terminalType: request.terminalType,
        cols: request.cols,
        rows: request.rows,
        sshCredential: request.sshCredential
          ? { authMethod: request.sshCredential.authMethod }
          : undefined,
      }),
    },
  );
}

export function authenticateBackendConnection(
  connectionId: string,
  options: Record<string, any> = {},
): Promise<Record<string, any>> {
  const request: Record<string, any> = { connectionId, ...options };
  return runTerminalRequest(
    "terminal_connection_authenticate",
    { request },
    {
      summarizePayload: () => ({
        connectionId,
        openRequestId: request.openRequestId,
        trustHostKey: request.trustHostKey,
        acceptHostKeyOnce: request.acceptHostKeyOnce,
        cols: request.cols,
        rows: request.rows,
        sshCredential: request.sshCredential
          ? { authMethod: request.sshCredential.authMethod }
          : undefined,
      }),
    },
  );
}

export function cancelBackendConnectionOpen(
  connectionId: string,
  options: { openRequestId?: string } = {},
): Promise<unknown> {
  return runTerminalRequest(
    "terminal_connection_open_cancel",
    { request: { connectionId, openRequestId: options.openRequestId } },
    {
      summarizePayload: () => ({ connectionId, openRequestId: options.openRequestId }),
    },
  );
}

export function closeBackendSession(sessionId: string): Promise<unknown> {
  return runTerminalRequest(
    "terminal_session_close",
    { request: { sessionId } },
    {
      summarizePayload: () => ({ sessionId }),
    },
  );
}

export function setBackendEncodingDetection(request: Record<string, any>): Promise<unknown> {
  return runTerminalRequest(
    "terminal_session_set_encoding_detection",
    { request },
    {
      summarizePayload: () => ({
        sessionId: request?.sessionId,
        channelId: request?.channelId,
        enabled: request?.enabled,
        encoding: request?.encoding,
      }),
    },
  );
}

export function redetectBackendSerialBaud(sessionId: string): Promise<Record<string, any>> {
  return runTerminalRequest(
    "terminal_serial_redetect_baud",
    { request: { sessionId } },
    {
      summarizePayload: () => ({ sessionId }),
    },
  );
}

export function startSshRuntimeMetrics(connectionId: string, sessionId: string): Promise<unknown> {
  const request = { connectionId, sessionId };
  return runTerminalRequest(
    "terminal_metrics_start",
    { request },
    {
      summarizePayload: () => request,
    },
  );
}

export function stopSshRuntimeMetrics(connectionId: string, sessionId: string): Promise<unknown> {
  const request = { connectionId, sessionId };
  return runTerminalRequest(
    "terminal_metrics_stop",
    { request },
    {
      failureLevel: "warn",
      summarizePayload: () => request,
    },
  );
}

export function setBackendRuntimeMetricsEnabled(request: Record<string, any>): Promise<unknown> {
  return runTerminalRequest(
    "terminal_session_set_metrics_enabled",
    { request },
    {
      summarizePayload: () => ({ sessionId: request?.sessionId, enabled: request?.enabled }),
    },
  );
}
