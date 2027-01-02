import { onScopeDispose } from "vue";
import { deleteConnection } from "../services/workspace.ts";
import {
  cancelBackendConnectionOpen,
  closeBackendSession,
  deleteSshHostKey,
  redetectBackendSerialBaud,
} from "../services/terminalSessions.ts";
import {
  formatConnectionError,
  isConnectionNotActiveError,
  localizeConnectionError,
} from "../services/ipc/errors.ts";
import { createWorkspaceConnectionOpener } from "./workspaceConnectionOpener.ts";
import { createLogger } from "../utils/logger.ts";
import { CONNECTION_EVENT } from "./connectionStateMachine.ts";
import { createSshConnectionFlow } from "./sshConnectionFlow.ts";
import { createConnectionProfileWriter } from "../services/connectionProfileWriter.ts";
import type { ConnectionProfileWriter } from "../services/connectionProfileWriter.ts";
import { capabilitiesCan } from "../utils/connectionCapabilities.ts";
import { isSerialProtocol, requiresHostKeyVerification } from "../utils/connectionProtocols.ts";
import {
  findReusableSerialSession,
  serialConnectionProfileKey,
} from "../utils/serialConnectionProfile.ts";
import { registerSessionControlBridge } from "../services/scripting/bridges.ts";
import { i18n } from "../i18n/index.ts";
import { createRuntimeId } from "../utils/runtimeIds.ts";
import type { ConnectionRuntime } from "./connectionRuntime.ts";
import type { WorkspaceSessionRegistry } from "./workspaceSessionRegistry.ts";
import type { HostKeyPromptController } from "./hostKeyPromptController.ts";
import type { PasswordSavePromptController } from "./passwordSavePromptController.ts";
import type { SshCredentialPromptController } from "./sshCredentialPromptController.ts";
import type { TerminalSizeSource } from "./terminalGeometry.ts";
import type {
  CatalogConnection,
  ConnectionListItem,
  ConnectionListItemPatch,
  OpenConnectionResponse,
  SessionInstance,
} from "./connectionTypes.ts";

const logger = createLogger("frontend.workspace.session_controller");

export type ConnectSessionOptions = {
  sessionId?: string;
  forceReconnect?: boolean;
  preserveActiveTab?: boolean;
  [key: string]: unknown;
};

type SerialRedetectResponse = {
  confirmed: boolean;
  baudRate: number | string;
  serialPort?: string;
};

export type WorkspaceSessionControllerDeps = {
  // 唯一会话成员与顺序数据源（Map 迭代顺序即标签顺序）。
  sessionInstances: Map<string, SessionInstance>;
  activeTerminalSize: TerminalSizeSource;
  activeConnection: { value: string };
  activeTab: { value: string };
  preferences: { readonly value: Record<string, unknown> };
  connectionRuntime: ConnectionRuntime;
  sessionRegistry: WorkspaceSessionRegistry;
  profileWriter?: ConnectionProfileWriter;
  catalog: {
    getConnection: (id: string) => CatalogConnection | null;
    patchCatalog: (id: string, patch: Partial<CatalogConnection>) => boolean;
    removeProfile: (id: string) => void;
    upsertExternal: (connection: Partial<ConnectionListItem> & { id: string }) => boolean;
    removeExternal: (id: string) => void;
  };
  prompts: {
    hostKey: HostKeyPromptController;
    passwordSave: PasswordSavePromptController;
    sshCredential: SshCredentialPromptController;
  };
  refreshConnectionList: () => Promise<void>;
  closeSessionRecording: (sessionId: string) => Promise<void>;
  forgetRuntimeMetricsSession: (connectionId: string, backendSessionId: string) => void;
  presentationGate: {
    wait: (sessionId: string) => Promise<unknown>;
    cancel: (sessionId: string) => boolean;
  };
};

export function createWorkspaceSessionController(deps: WorkspaceSessionControllerDeps) {
  const {
    sessionInstances,
    activeTerminalSize,
    activeConnection,
    activeTab,
    preferences,
    connectionRuntime,
    sessionRegistry,
    catalog,
    prompts,
    refreshConnectionList,
    closeSessionRecording,
    forgetRuntimeMetricsSession,
    presentationGate,
  } = deps;

  const closingSessions = new Map<string, Promise<boolean>>();
  const serialRedetectTasks = new Map<string, Promise<SerialRedetectResponse>>();
  const profileWriter =
    deps.profileWriter ??
    createConnectionProfileWriter({
      refreshList: refreshConnectionList,
      patchCatalog: (id, patch) => catalog.patchCatalog(id, patch),
    });

  const getSessionInstance = (sessionId: string) => sessionInstances.get(sessionId) ?? null;
  const findSessionsForConnection = (connectionId: string) =>
    [...sessionInstances.values()].filter((session) => session.connectionId === connectionId);
  const serialProfileKeys = {
    get: (sessionId: string | number) => sessionRegistry.getSerialProfileKey(String(sessionId)),
  };

  const sshFlow = createSshConnectionFlow({
    activeTerminalSize,
    connectionRuntime,
    dispatchConnectionEvent: sessionRegistry.dispatchConnectionEvent,
    finishConnectionAttempt: sessionRegistry.finishSessionAttempt,
    getConnection: catalog.getConnection,
    getSessionInstance,
    hostKeyPromptController: prompts.hostKey,
    isExpectedCloseError: isConnectionNotActiveError,
    passwordSavePromptController: prompts.passwordSave,
    profileWriter,
    refreshConnectionList,
    reconnectSession,
    onAuthenticatedResponse: openFrontendSession,
    requestClose: cancelBackendConnectionOpen,
    sshCredentialPromptController: prompts.sshCredential,
  });

  const { openConnectionInBackground } = createWorkspaceConnectionOpener({
    activeTerminalSize,
    connectionRuntime,
    dispatchConnectionEvent: sessionRegistry.dispatchConnectionEvent,
    finishConnectionAttempt: sessionRegistry.finishSessionAttempt,
    getConnection: catalog.getConnection,
    onSessionOpened: openFrontendSession,
    onOpenError: (connectionId, error, context) =>
      sshFlow.handleOpenError(connectionId, error, context),
    onOpenResponse: (connectionId, response, context) =>
      sshFlow.handleOpenResponse(connectionId, response, context),
    preferences,
  });

  function firstOpenSessionId(): string {
    const first = sessionInstances.keys().next().value;
    return first ?? "";
  }

  function connectionIdForSession(sessionId: string): string {
    return sessionInstances.get(sessionId)?.connectionId || "";
  }

  function openFrontendSession(
    connectionId: string,
    response: OpenConnectionResponse | null | undefined,
    {
      sessionId: frontendSessionId,
      attemptToken,
    }: { sessionId?: string; attemptToken?: number | null },
  ) {
    const backendSessionId = response?.sessionId;
    if (!backendSessionId || !frontendSessionId) return;
    const connection = catalog.getConnection(connectionId);
    const session = sessionInstances.get(frontendSessionId);
    if (
      !connection ||
      !session ||
      session.connectionId !== connectionId ||
      !connectionRuntime.isCurrent(frontendSessionId, attemptToken) ||
      !sessionRegistry.bindBackendSession(frontendSessionId, backendSessionId, attemptToken ?? null)
    ) {
      closeBackendSession(backendSessionId).catch((error: unknown) => {
        logger.error("Failed to close an unbound backend session", error);
      });
      return;
    }
    // 绑定时会重放先于 IPC 响应到达的事件，短连接可能已经结束。
    if (sessionRegistry.getBackendSessionId(frontendSessionId) !== backendSessionId) return;
    // 后端会话 id 的唯一权威字段在 registry（bindBackendSession 已原子写入），实例与投影直接读取它。
    sessionRegistry.applyOpenResponse(frontendSessionId, response);
    // 标签在发起连接时已选中，异步完成不能抢回用户后来切换的焦点。
    logger.info("session.frontend.opened", {
      connectionId,
      sessionId: session.id,
      connectionName: connection.name,
      protocol: connection.protocol,
    });
  }

  function prepareFrontendSession(
    connectionId: string,
    options: ConnectSessionOptions = {},
  ): { created: boolean; session: SessionInstance } | null {
    const connection = catalog.getConnection(connectionId);
    if (!connection) return null;
    const existingSessionId = options.sessionId || "";
    const existing = existingSessionId ? sessionInstances.get(existingSessionId) : undefined;
    let session = existing;
    if (!session) {
      const id = `terminal-${createRuntimeId()}`;
      session = {
        id,
        connectionId,
        createdAt: Date.now(),
        terminalKey: id,
      };
      // 插入 Map 即加入会话成员；重连已有会话不重新插入，保持标签位置。
      sessionInstances.set(id, session);
    }
    activeConnection.value = session.id;
    activeTab.value = options.preserveActiveTab ? activeTab.value : "shell";
    logger.info("session.frontend.pending_opened", {
      connectionId,
      sessionId: session.id,
      connectionName: connection.name,
      protocol: connection.protocol,
    });
    return { created: !existing, session };
  }

  async function updateConnection(
    id: string,
    patch: ConnectionListItemPatch,
  ): Promise<boolean | void> {
    const current = catalog.getConnection(id);
    if (current?.external) {
      // 外部（deep-link）连接没有持久化 profile，直接更新内存目录，
      // 让界面反映会话级覆盖项（编码、终端类型、退格键等）。
      catalog.upsertExternal({ ...current, ...patch });
      logger.info("connection.update.external_applied", {
        connectionId: id,
        patchKeys: Object.keys(patch || {}),
      });
      return;
    }
    if (!current) {
      logger.warn("connection.update.missing", {
        connectionId: id,
      });
      return;
    }
    return profileWriter.updateConnectionOptions(id, patch);
  }

  async function removeConnection(id: string): Promise<void> {
    const connection = catalog.getConnection(id);
    if (connection?.external) {
      logger.warn("connection.remove.external_redirected_to_close", {
        connectionId: id,
      });
      await Promise.all(findSessionsForConnection(id).map((session) => closeSession(session.id)));
      catalog.removeExternal(id);
      return;
    }
    logger.warn("connection.remove.requested", {
      connectionId: id,
      protocol: connection?.protocol,
      host: connection?.host,
    });
    if (requiresHostKeyVerification(connection?.protocol)) {
      await deleteSshHostKey({
        connectionId: id,
      });
    }
    await Promise.all(findSessionsForConnection(id).map((session) => closeSession(session.id)));
    await deleteConnection(id);
    catalog.removeProfile(id);
    if (connectionIdForSession(activeConnection.value) === id) {
      activeConnection.value = firstOpenSessionId();
    }
    logger.info("connection.remove.completed", {
      connectionId: id,
      remainingActiveSessions: sessionInstances.size,
    });
  }

  function closeSession(id: string): Promise<boolean> {
    if (!id) return Promise.resolve(false);
    presentationGate.cancel(id);
    const pending = closingSessions.get(id);
    if (pending) return pending;
    const closingConnectionId = connectionIdForSession(id) || id;

    const closePromise = (async () => {
      const connectionId = closingConnectionId;
      const terminalSessionId = sessionRegistry.getBackendSessionId(id);
      const openRequestId = sessionRegistry.getOpenRequestId(id);
      connectionRuntime.cancel(id);
      // 本条路径随后会显式 closeBackendSession / cancelBackendConnectionOpen，
      // 跳过 retire 回调里的自动释放，避免重复关闭同一会话。
      sessionRegistry.unbindBackendSession(id, { releaseBackend: false });
      logger.info("session.close.requested", {
        connectionId,
        sessionId: id,
        terminalSessionId: terminalSessionId || null,
      });
      sshFlow.clearConnection(connectionId, id);
      forgetRuntimeMetricsSession(connectionId, terminalSessionId);
      await closeSessionRecording(id).catch((error: unknown) => {
        logger.error("Failed to close session recording", error);
      });
      sessionRegistry.dispatchConnectionEvent(id, {
        type: CONNECTION_EVENT.CLOSE_REQUESTED,
      });

      try {
        const closeRequest = terminalSessionId
          ? closeBackendSession(terminalSessionId)
          : openRequestId
            ? cancelBackendConnectionOpen(connectionId, { openRequestId })
            : Promise.resolve();
        await closeRequest.catch((error: unknown) => {
          if (isConnectionNotActiveError(error)) {
            logger.debug("session.close.connection_already_inactive", {
              connectionId,
              sessionId: terminalSessionId || null,
            });
            return;
          }
          logger.error("Failed to close backend connection", error);
        });
      } finally {
        sessionRegistry.clearConnectionRuntime(id);
        // 从 Map 删除同时移除实例与标签成员关系，无需同步第二个集合。
        sessionInstances.delete(id);
        if (activeConnection.value === id) {
          activeConnection.value = firstOpenSessionId();
        }
        logger.info("session.close.completed", {
          connectionId: id,
          profileConnectionId: connectionId,
          sessionId: terminalSessionId || null,
          remainingActiveSessions: sessionInstances.size,
        });
      }
      return true;
    })().finally(() => {
      closingSessions.delete(id);
      connectionRuntime.closeComplete(id);
    });

    closingSessions.set(id, closePromise);
    return closePromise;
  }

  // VNC 透传模式的 RFB 认证在前端完成（open 返回 connected 不代表认证成功）；
  // VNC 面板在 RFB connect 事件后回报，这里确认为透传会话才触发保存询问。
  function notifyVncAuthenticated(sessionId: string): boolean {
    if (!sessionRegistry.getVncBridge(sessionId)?.authPassthrough) return false;
    const connectionId = connectionIdForSession(sessionId);
    if (!connectionId) return false;
    return sshFlow.promoteProvenCredential(connectionId, sessionId);
  }

  function handleBackendSessionEnded(frontendSessionId: string): boolean {
    // 后端会话已终结但本次打开仍停在 opening（典型场景：host-key 等待期间
    // 对端断开/超时）。沿用 closeSession 的清理口径收尾，否则 opening 残留会让
    // 迟到的 authenticate 响应通过 isCurrent 校验，host-key 弹窗与待发送的
    // 明文凭证也会一直滞留。
    if (!connectionRuntime.isPending(frontendSessionId)) return false;
    const attemptToken = sessionRegistry.getAttemptToken(frontendSessionId);
    const connectionId =
      connectionIdForSession(frontendSessionId) ||
      sessionRegistry.getConnectionId(frontendSessionId);
    sshFlow.clearConnection(connectionId, frontendSessionId);
    sessionRegistry.finishSessionAttempt(frontendSessionId, attemptToken);
    connectionRuntime.finish(frontendSessionId, attemptToken);
    return true;
  }

  function selectConnection(sessionId: string): void {
    if (sessionInstances.has(sessionId)) {
      logger.info("connection.select", {
        sessionId,
      });
      activeConnection.value = sessionId;
    } else {
      logger.debug("connection.select.ignored", {
        sessionId,
        reason: "inactive_session",
      });
    }
  }

  function connectTo(connectionId: string, options: ConnectSessionOptions = {}): boolean {
    const connection = catalog.getConnection(connectionId);
    if (!connection) {
      logger.warn("connection.open.missing", { connectionId });
      return false;
    }
    const isSerial = isSerialProtocol(connection.protocol);
    const serialSessions = isSerial ? findSessionsForConnection(connectionId) : [];
    const currentSerialProfile = isSerial ? String(serialConnectionProfileKey(connection)) : "";
    const reusableSerialSession: SessionInstance | null =
      isSerial && !options.forceReconnect
        ? (findReusableSerialSession(
            serialSessions,
            serialProfileKeys,
            connection,
          ) as SessionInstance | null)
        : null;
    if (isSerial && !options.forceReconnect) {
      if (reusableSerialSession) {
        if (
          sessionRegistry.getBackendSessionId(reusableSerialSession.id) ||
          connectionRuntime.isPending(reusableSerialSession.id)
        ) {
          logger.info("connection.open.reused", {
            connectionId,
            sessionId: reusableSerialSession.id,
          });
          activeConnection.value = reusableSerialSession.id;
          activeTab.value = options.preserveActiveTab ? activeTab.value : "shell";
          return true;
        }
        logger.info("connection.open.retry_failed_serial", {
          connectionId,
          sessionId: reusableSerialSession.id,
        });
        return connectTo(connectionId, {
          ...options,
          forceReconnect: true,
          sessionId: reusableSerialSession.id,
        });
      }
      if (serialSessions.length > 0) {
        const staleSession = serialSessions[0];
        logger.info("connection.open.serial_profile_changed", {
          connectionId,
          sessionId: staleSession?.id || null,
        });
        if (staleSession) {
          return connectTo(connectionId, {
            ...options,
            forceReconnect: true,
            sessionId: staleSession.id,
          });
        }
      }
    }

    const prepared = prepareFrontendSession(connectionId, options);
    if (!prepared) {
      return false;
    }
    const frontendSessionId = prepared.session.id;
    const attemptToken = connectionRuntime.begin(frontendSessionId);
    if (attemptToken == null) {
      logger.warn("connection.open.refused", {
        connectionId,
        sessionId: frontendSessionId,
        reason: "close_in_progress",
      });
      if (prepared.created) {
        sessionInstances.delete(frontendSessionId);
      }
      return false;
    }
    if (isSerial) sessionRegistry.setSerialProfileKey(frontendSessionId, currentSerialProfile);
    const previousRequest = sessionRegistry.getOpenRequestId(frontendSessionId);
    if (previousRequest) {
      prompts.hostKey.cancelPromptForConnection(connectionId, frontendSessionId);
      cancelBackendConnectionOpen(connectionId, { openRequestId: previousRequest }).catch(
        (error: unknown) => {
          logger.warn("connection.open.cancel_failed", error);
        },
      );
    }
    const backendOpenRequestId = `${frontendSessionId}:${attemptToken}`;
    sessionRegistry.beginSessionAttempt(
      frontendSessionId,
      connectionId,
      attemptToken,
      backendOpenRequestId,
    );
    logger.info("connection.open.dispatched", {
      connectionId,
      sessionId: frontendSessionId,
    });
    const openOptions = sshFlow.prepareOpenOptions(connectionId, {
      ...options,
      attemptToken,
      openRequestId: backendOpenRequestId,
      sessionId: frontendSessionId,
    });
    void presentationGate.wait(frontendSessionId).then((presentation) => {
      if (presentation === "cancelled" || presentation === "superseded") return;
      if (!connectionRuntime.isCurrent(frontendSessionId, attemptToken)) return;
      logger.debug("connection.open.presentation_ready", {
        connectionId,
        sessionId: frontendSessionId,
        presentation: presentation || "unavailable",
      });
      void openConnectionInBackground(connectionId, openOptions);
    });
    return true;
  }

  function reconnectSession(sessionId: string, options: ConnectSessionOptions = {}): boolean {
    const connectionId = connectionIdForSession(sessionId);
    if (!connectionId) {
      logger.warn("connection.reconnect.missing_session", { sessionId });
      return false;
    }
    logger.info("connection.reconnect.requested", { connectionId, sessionId });
    return connectTo(connectionId, {
      ...options,
      forceReconnect: true,
      preserveActiveTab: true,
      sessionId,
    });
  }

  // 返回 Promise：无法发起时 resolve false，发起后 resolve 后端检测结果或 reject 错误，
  // 调用方据此收尾 toast/pending，不再依赖全局事件镜像。
  async function reconnectSerialAutoBaud(
    connectionId: string = connectionIdForSession(activeConnection.value),
    { requireAuto = true }: { requireAuto?: boolean } = {},
  ): Promise<SerialRedetectResponse | false> {
    const connection = catalog.getConnection(connectionId);
    const firstSession = connectionId ? findSessionsForConnection(connectionId)[0] : undefined;
    if (
      !connection ||
      !capabilitiesCan(
        sessionRegistry.getCapabilities(firstSession?.id || ""),
        "serialBaudDetection",
      )
    )
      return false;
    if (requireAuto && connection.baudRate !== "auto") return false;
    if (!firstSession) return false;
    const sessionId = firstSession.id;
    const terminalSessionId = sessionRegistry.getBackendSessionId(sessionId);
    if (!sessionId || !terminalSessionId || connectionRuntime.isPending(sessionId)) return false;
    activeConnection.value = sessionId;
    activeTab.value = "shell";
    return redetectSerialAutoBaud(sessionId);
  }

  function recordSerialRedetectFailure(sessionId: string, error: unknown): void {
    const details = formatConnectionError(error);
    sessionRegistry.dispatchConnectionEvent(sessionId, {
      type: CONNECTION_EVENT.SERIAL_REDETECT_FAILED,
      payload: { errorMessage: details.detail || details.message || String(error) },
    });
  }

  async function redetectSerialAutoBaud(sessionId: string): Promise<SerialRedetectResponse> {
    const terminalSessionId = sessionRegistry.getBackendSessionId(sessionId);
    if (!terminalSessionId) throw new Error(i18n.global.t("scripts.errors.sessionUnavailable"));
    const existing = serialRedetectTasks.get(terminalSessionId);
    if (existing) return existing;

    const connectionId = connectionIdForSession(sessionId);
    const isCurrent = () => sessionRegistry.getBackendSessionId(sessionId) === terminalSessionId;
    const task = (async () => {
      logger.info("serial_auto_baud.redetect.requested", {
        connectionId,
        sessionId,
      });
      sessionRegistry.dispatchConnectionEvent(sessionId, {
        type: CONNECTION_EVENT.SERIAL_REDETECT_REQUESTED,
      });
      let response: SerialRedetectResponse;
      try {
        response = (await redetectBackendSerialBaud(terminalSessionId)) as SerialRedetectResponse;
      } catch (error) {
        if (isCurrent()) recordSerialRedetectFailure(sessionId, error);
        throw error;
      }
      if (!isCurrent()) throw new Error(i18n.global.t("scripts.errors.sessionUnavailable"));
      sessionRegistry.dispatchConnectionEvent(sessionId, {
        type: CONNECTION_EVENT.SERIAL_REDETECT_SUCCEEDED,
        payload: response,
      });
      return response;
    })();
    serialRedetectTasks.set(terminalSessionId, task);
    try {
      return await task;
    } finally {
      serialRedetectTasks.delete(terminalSessionId);
    }
  }

  // 脚本会话控制桥（xterm.redetectBaudRate）：
  // 注册时机与记录桥一致，store setup 同步注册，作用域销毁（HMR/测试重建）时注销。
  function requireScriptTargetSession(frontendSessionId: string): SessionInstance {
    const session = sessionInstances.get(frontendSessionId);
    if (!session || !sessionRegistry.getBackendSessionId(frontendSessionId)) {
      throw new Error(i18n.global.t("scripts.errors.sessionUnavailable"));
    }
    return session;
  }

  // IPC 错误优先按 connectionErrors 错误码本地化；非结构化错误回退原始信息。
  function localizeSessionControlError(error: unknown): Error {
    const { t, te } = i18n.global;
    return new Error(
      localizeConnectionError(
        (key, args) => t(key, args as Record<string, unknown>),
        (key) => te(key),
        error,
        {
          localizeUnknown: false,
        },
      ),
    );
  }

  async function scriptRedetectBaudRate(frontendSessionId: string) {
    const session = requireScriptTargetSession(frontendSessionId);
    const capabilities = sessionRegistry.getCapabilities(frontendSessionId);
    if (!capabilitiesCan(capabilities, "serialBaudDetection")) {
      throw new Error(
        i18n.global.t("scripts.errors.capabilityUnavailable", {
          capability: "serialBaudDetection",
        }),
      );
    }
    if (!isSerialProtocol(catalog.getConnection(session.connectionId)?.protocol)) {
      throw new Error(i18n.global.t("scripts.errors.redetectBaudRateSerialOnly"));
    }
    const result = await redetectSerialAutoBaud(frontendSessionId).catch((error: unknown) => {
      throw localizeSessionControlError(error);
    });
    // 只透传可结构化克隆的字段给脚本沙箱。
    return {
      serialPort: result?.serialPort || "",
      baudRate: Number(result?.baudRate) || 0,
      confirmed: result?.confirmed === true,
    };
  }

  const disposeSessionControlBridge = registerSessionControlBridge({
    redetectBaudRate: scriptRedetectBaudRate,
  });
  onScopeDispose(disposeSessionControlBridge);

  return {
    answerHostKeyPrompt: sshFlow.answerHostKeyPrompt,
    answerSshCredentialPrompt: sshFlow.answerCredentialPrompt,
    cancelSshCredentialPrompt: sshFlow.cancelCredentialPrompt,
    closeSession,
    connectTo,
    handleBackendSessionEnded,
    keepConnectionCredentialLocal: sshFlow.keepConnectionCredentialLocal,
    notifyVncAuthenticated,
    reconnectSerialAutoBaud,
    reconnectSession,
    removeConnection,
    requestCredentialPrompt: sshFlow.requestCredentialPrompt,
    saveConnectionCredential: sshFlow.saveConnectionCredential,
    selectConnection,
    updateConnection,
  };
}
