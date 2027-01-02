import { closeBackendSession, openBackendConnection } from "../services/terminalSessions.ts";
import { createLogger } from "../utils/logger.ts";
import { formatConnectionError } from "../services/ipc/errors.ts";
import { CONNECTION_EVENT } from "./connectionStateMachine.ts";
import type { ConnectionEvent } from "./connectionStateMachine.ts";
import { resolveTerminalGeometry } from "./terminalGeometry.ts";
import type { TerminalSizeSource } from "./terminalGeometry.ts";
import type { ConnectionRuntime } from "./connectionRuntime.ts";
import type { CatalogConnection, OpenConnectionResponse } from "./connectionTypes.ts";

const logger = createLogger("frontend.workspace.connection_opener");

export type BackgroundOpenOptions = {
  sessionId?: string;
  openRequestId?: string;
  attemptToken?: number | null;
  sshCredential?: Record<string, unknown>;
  vncPassword?: string;
  rdpPassword?: string;
};

type OpenAttemptContext = {
  attemptToken: number | null;
  sessionId: string;
};

export function createWorkspaceConnectionOpener({
  activeTerminalSize,
  connectionRuntime,
  dispatchConnectionEvent,
  finishConnectionAttempt,
  getConnection,
  onSessionOpened,
  onOpenError,
  onOpenResponse,
  preferences,
}: {
  activeTerminalSize: TerminalSizeSource;
  connectionRuntime: Pick<ConnectionRuntime, "isCurrent" | "finish">;
  dispatchConnectionEvent: (frontendSessionId: string, event: ConnectionEvent) => unknown;
  finishConnectionAttempt: (frontendSessionId: string, attemptToken: number | null) => boolean;
  getConnection: (id: string) => CatalogConnection | null;
  onSessionOpened: (
    connectionId: string,
    response: OpenConnectionResponse,
    context: OpenAttemptContext,
  ) => void;
  onOpenError: (connectionId: string, error: unknown, context: OpenAttemptContext) => boolean;
  onOpenResponse: (
    connectionId: string,
    response: OpenConnectionResponse,
    context: OpenAttemptContext,
  ) => void;
  preferences: { readonly value: Record<string, unknown> };
}) {
  async function openConnectionInBackground(
    connectionId: string,
    options: BackgroundOpenOptions = {},
  ): Promise<void> {
    const frontendSessionId = options.sessionId || connectionId;
    const openRequestId = options.openRequestId || frontendSessionId;
    const attemptToken = options.attemptToken ?? null;
    const requestLogger = logger.withContext({
      connectionId,
      frontendSessionId,
      openRequestId,
      module: "workspace.connection_opener",
    });
    const connection = getConnection?.(connectionId);
    // 连接级配置优先，未设置时回退到全局偏好。
    const preferredTerminalType =
      typeof preferences.value.terminalType === "string" ? preferences.value.terminalType : "";
    const terminalType = connection?.terminalType || preferredTerminalType || undefined;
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
      const response = (await openBackendConnection(connectionId, {
        openRequestId,
        terminalType,
        encoding,
        realtimeEncodingDetection,
        sshCredential: options.sshCredential,
        vncPassword: options.vncPassword,
        rdpPassword: options.rdpPassword,
        ...resolveTerminalGeometry(activeTerminalSize),
      })) as OpenConnectionResponse | null;
      if (!connectionRuntime.isCurrent(frontendSessionId, attemptToken)) {
        requestLogger.warn("connection.open.completed.stale");
        if (response?.sessionId) {
          closeBackendSession(response.sessionId).catch((error: unknown) => {
            requestLogger.error("connection.open.stale_session_close_failed", error);
          });
        }
        return;
      }
      if (response?.status === "connected" && response?.sessionId) {
        onSessionOpened(connectionId, response, { attemptToken, sessionId: frontendSessionId });
      }
      onOpenResponse?.(connectionId, response ?? {}, {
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
        finishConnectionAttempt(frontendSessionId, attemptToken);
        connectionRuntime.finish(frontendSessionId, attemptToken);
      }
    }
  }

  return {
    openConnectionInBackground,
  };
}
