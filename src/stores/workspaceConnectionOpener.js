import { closeBackendSession, openBackendConnection } from "../services/terminalSessions";
import { createLogger } from "../utils/logger";
import { formatConnectionError } from "../services/ipc/errors";
import { CONNECTION_EVENT } from "./connectionStateMachine";
import { resolveTerminalGeometry } from "./terminalGeometry";

const logger = createLogger("frontend.workspace.connection_opener");

export function createWorkspaceConnectionOpener({
  activeTerminalSize,
  connectionRuntime,
  dispatchConnectionEvent,
  getConnection,
  onSessionOpened,
  onOpenError,
  onOpenResponse,
  preferences,
  sessionRegistry,
}) {
  async function openConnectionInBackground(connectionId, options = {}) {
    const frontendSessionId = options.sessionId || connectionId;
    const openRequestId = options.openRequestId || frontendSessionId;
    const attemptToken = options.attemptToken;
    const requestLogger = logger.withContext({
      connectionId,
      frontendSessionId,
      openRequestId,
      module: "workspace.connection_opener",
    });
    const connection = getConnection?.(connectionId);
    // 连接级配置优先，未设置时回退到全局偏好。
    const terminalType = connection?.terminalType || preferences.value.terminalType;
    // 空字符串转为 undefined，使后端收到 None 而非 Some("")。
    const encoding = connection?.encoding || undefined;
    // encoding 为 undefined/空串（自动编码）时默认开启实时编码检测，指定具体编码时关闭。
    const realtimeEncodingDetection = connection?.realtimeEncodingDetection ?? !encoding;
    let keepOpenForAuthentication = false;

    requestLogger.info("connection.open.dispatch", {
      terminalType,
      encoding: encoding || null,
      realtimeEncodingDetection,
    });
    try {
      const response = await openBackendConnection(connectionId, {
        openRequestId,
        terminalType,
        encoding,
        realtimeEncodingDetection,
        sshCredential: options.sshCredential,
        vncPassword: options.vncPassword,
        rdpPassword: options.rdpPassword,
        ...resolveTerminalGeometry(activeTerminalSize),
      });
      if (!connectionRuntime.isCurrent(frontendSessionId, attemptToken)) {
        requestLogger.warn("connection.open.completed.stale");
        if (response?.sessionId) {
          closeBackendSession(response.sessionId).catch((error) => {
            requestLogger.error("connection.open.stale_session_close_failed", error);
          });
        }
        return;
      }
      if (response?.status === "connected" && response?.sessionId) {
        onSessionOpened(connectionId, response, { attemptToken, sessionId: frontendSessionId });
      }
      onOpenResponse?.(connectionId, response, {
        attemptToken,
        sessionId: options.sessionId || "",
      });
      keepOpenForAuthentication = response?.awaiting === "hostKeyChallenge";
      requestLogger.info("connection.open.completed");
    } catch (error) {
      requestLogger.error("connection.open.failed", error);
      if (
        onOpenError?.(connectionId, error, {
          attemptToken,
          sessionId: options.sessionId || "",
        })
      )
        return;
      if (connectionRuntime.isCurrent(frontendSessionId, attemptToken)) {
        if (frontendSessionId) {
          dispatchConnectionEvent(frontendSessionId, {
            type: CONNECTION_EVENT.OPEN_FAILED,
            payload: { error: formatConnectionError(error) },
          });
        }
      } else {
        requestLogger.warn("connection.open.failed.stale");
      }
    } finally {
      if (!keepOpenForAuthentication) {
        sessionRegistry.finishSessionAttempt(frontendSessionId, attemptToken);
        connectionRuntime.finish(frontendSessionId, attemptToken);
      }
    }
  }

  return {
    openConnectionInBackground,
  };
}
