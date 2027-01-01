import { invokeIpc } from "./ipc/core";
import { createLogger } from "../utils/logger";

const terminalLogger = createLogger("frontend.terminal.service");

function invokeTerminal(command, payload = {}, options = {}) {
  return invokeIpc(command, payload, {
    level: "info",
    successLevel: "debug",
    ...options,
    scope: terminalLogger,
  });
}

export function deleteSshHostKey(request) {
  return invokeTerminal("ssh_host_key_delete", { request }, { successLevel: "info" });
}

export function openBackendConnection(connectionId, options = {}) {
  const request = { connectionId, ...options };
  return invokeTerminal(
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

export function authenticateBackendConnection(connectionId, options = {}) {
  const request = { connectionId, ...options };
  return invokeTerminal(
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

export function cancelBackendConnectionOpen(connectionId, options = {}) {
  return invokeTerminal(
    "terminal_connection_open_cancel",
    { request: { connectionId, openRequestId: options.openRequestId } },
    {
      summarizePayload: () => ({ connectionId, openRequestId: options.openRequestId }),
    },
  );
}

export function closeBackendSession(sessionId) {
  return invokeTerminal(
    "terminal_session_close",
    { request: { sessionId } },
    {
      summarizePayload: () => ({ sessionId }),
    },
  );
}

export function setBackendEncodingDetection(request) {
  return invokeTerminal(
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

export function redetectBackendSerialBaud(sessionId) {
  return invokeTerminal(
    "terminal_serial_redetect_baud",
    { request: { sessionId } },
    {
      summarizePayload: () => ({ sessionId }),
    },
  );
}

export function startSshRuntimeMetrics(connectionId, sessionId) {
  const request = { connectionId, sessionId };
  return invokeTerminal(
    "terminal_metrics_start",
    { request },
    {
      summarizePayload: () => request,
    },
  );
}

export function stopSshRuntimeMetrics(connectionId, sessionId) {
  const request = { connectionId, sessionId };
  return invokeTerminal(
    "terminal_metrics_stop",
    { request },
    {
      failureLevel: "warn",
      summarizePayload: () => request,
    },
  );
}

export function setBackendRuntimeMetricsEnabled(request) {
  return invokeTerminal(
    "terminal_session_set_metrics_enabled",
    { request },
    {
      summarizePayload: () => ({ sessionId: request?.sessionId, enabled: request?.enabled }),
    },
  );
}
