import { onScopeDispose } from "vue";
import {
  createConnection,
  deleteConnection,
  getConnection as getConnectionProfile,
  updateConnectionProfile,
} from "../services/workspace";
import {
  cancelBackendConnectionOpen,
  closeBackendSession,
  deleteSshHostKey,
  redetectBackendSerialBaud,
} from "../services/terminalSessions";
import { isConnectionNotActiveError } from "../services/ipc/errors";
import { formatConnectionError } from "./workspaceUtils";
import { createWorkspaceConnectionOpener } from "./workspaceConnectionOpener";
import { applyOpenResponseMetadata } from "./workspaceRuntimeSync";
import { createLogger } from "../utils/logger";
import { CONNECTION_EVENT } from "./connectionStateMachine";
import { createSshConnectionFlow } from "./sshConnectionFlow";
import { capabilitiesCan } from "../utils/connectionCapabilities";
import { mergeConnectionProfileOptions } from "../utils/connectionProfileOptions";
import { isSerialProtocol, requiresHostKeyVerification } from "../utils/connectionProtocols";
import {
  findReusableSerialSession,
  serialConnectionProfileKey,
} from "../utils/serialConnectionProfile";
import { registerSessionControlBridge } from "../services/scripting/bridges";
import { i18n } from "../i18n";

const logger = createLogger("frontend.workspace.session_controller");

export function createWorkspaceSessionController({
  activeTerminalSize,
  activeConnection,
  activeSessions,
  activeTab,
  connectionRuntime,
  closeSessionRecording,
  dispatchConnectionEvent,
  createSessionInstance,
  createPendingSessionInstance,
  bindSessionInstanceToTerminalSession,
  clearSessionInstanceTerminalSession,
  findSessionInstancesByConnectionId,
  getConnection,
  getSessionInstance,
  hostKeyPromptController,
  passwordSavePromptController,
  sshCredentialPromptController,
  lastSerialBaudEvent,
  patchConnection,
  preferences,
  refreshConnectionList,
  addSessionToTabOrder,
  removeSessionFromTabOrder,
  removeExternalConnection,
  removeSessionInstance,
  removeProfile,
  sessionRegistry,
  upsertExternalConnection,
  forgetRuntimeMetricsSession,
  waitForTerminalPresentation,
  cancelTerminalPresentationWait,
}) {
  const closingSessions = new Map();
  // Parameters actually used to open each live serial session. Profiles are
  // mutable, so comparing only the connection id can otherwise reuse a stale
  // device handle after the user edits the saved serial settings.
  const serialSessionProfiles = new Map();
  const connectionUpdateQueues = new Map();
  const optimisticConnectionPatches = new Map();
  const serialRedetectTasks = new Map();
  const sshFlow = createSshConnectionFlow({
    activeTerminalSize,
    connectionRuntime,
    dispatchConnectionEvent,
    finishConnectionAttempt: sessionRegistry.finishSessionAttempt,
    getConnection,
    getSessionInstance,
    hostKeyPromptController,
    isExpectedCloseError,
    passwordSavePromptController,
    refreshConnectionList,
    reconnectSession,
    onAuthenticatedResponse: (connectionId, response, context = {}) => {
      const frontendSessionId = context.sessionId || connectionId;
      if (!connectionRuntime.isCurrent(frontendSessionId, context.attemptToken)) {
        if (response?.sessionId) {
          closeBackendSession(response.sessionId).catch((error) => {
            logger.error("Failed to close stale authenticated SSH session", error);
          });
        }
        return;
      }
      const sessionId = response?.sessionId
        ? openFrontendSession(connectionId, response.sessionId, {
            response,
            attemptToken: context.attemptToken,
            sessionId: context.sessionId,
          })
        : "";
      if (!sessionId) return;
      applyOpenResponseMetadata({
        dispatchConnectionEvent,
        response,
        sessionId,
        sessionRegistry,
      });
    },
    requestClose: cancelBackendConnectionOpen,
    sshCredentialPromptController,
  });

  const { openConnectionInBackground } = createWorkspaceConnectionOpener({
    activeTerminalSize,
    connectionRuntime,
    dispatchConnectionEvent,
    getConnection,
    onSessionOpened: (connectionId, sessionId, context) =>
      openFrontendSession(connectionId, sessionId, context),
    onOpenError: (connectionId, error, context) =>
      sshFlow.handleOpenError(connectionId, error, context),
    onOpenResponse: (connectionId, response, context) =>
      sshFlow.handleOpenResponse(connectionId, response, context),
    preferences,
    sessionRegistry,
  });

  function firstOpenConnectionId() {
    return [...activeSessions.value].find((sessionId) => getSessionInstance(sessionId)) ?? "";
  }

  function connectionIdForSession(sessionId) {
    return getSessionInstance(sessionId)?.connectionId || "";
  }

  function openFrontendSession(connectionId, sessionId, options = {}) {
    const connection = getConnection(connectionId);
    if (!connection || !sessionId) return "";
    const pendingSessionId = options.sessionId || "";
    const session =
      pendingSessionId && getSessionInstance(pendingSessionId)
        ? getSessionInstance(pendingSessionId)
        : createSessionInstance(connectionId);
    if (!session) return "";
    if (!sessionRegistry.bindBackendSession(session.id, sessionId, options.attemptToken)) {
      clearSessionInstanceTerminalSession?.(session.id);
      closeBackendSession(sessionId).catch((error) => {
        logger.error("Failed to close an unbound backend session", error);
      });
      return "";
    }
    if (sessionRegistry.getBackendSessionId(session.id) === sessionId) {
      bindSessionInstanceToTerminalSession?.(session.id, sessionId);
    } else {
      // An early failed/closed event was replayed during binding.
      clearSessionInstanceTerminalSession?.(session.id);
    }
    activeSessions.value = new Set([...activeSessions.value, session.id]);
    addSessionToTabOrder?.(session.id);
    activeConnection.value = session.id;
    activeTab.value = options.preserveActiveTab ? activeTab.value : "shell";
    logger.info("session.frontend.opened", {
      connectionId,
      sessionId: session.id,
      connectionName: connection.name,
      protocol: connection.protocol,
    });
    return session.id;
  }

  function prepareFrontendSession(connectionId, options = {}) {
    const connection = getConnection(connectionId);
    if (!connection) return null;
    const existingSessionId = options.sessionId || "";
    const existing = existingSessionId ? getSessionInstance(existingSessionId) : null;
    const session = existing || createPendingSessionInstance?.(connectionId);
    if (!session) return null;
    activeSessions.value = new Set([...activeSessions.value, session.id]);
    addSessionToTabOrder?.(session.id);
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

  async function addConnection(profile) {
    logger.info("connection.create.requested", {
      connectionName: profile?.name,
      protocol: profile?.protocol,
    });
    const id = await createConnection(profile);
    await refreshConnectionList();
    logger.info("connection.create.completed", {
      connectionId: id,
      connectionName: profile?.name,
      protocol: profile?.protocol,
    });
    return connectTo(id);
  }

  async function updateConnection(id, patch) {
    const current = getConnection(id);
    if (current?.external) {
      // External (deep-link) connections have no persisted profile.
      // Update the in-memory catalog directly so the UI reflects
      // per-session overrides (encoding, terminal type, backspace, etc.).
      upsertExternalConnection?.({ ...current, ...patch });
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
    optimisticConnectionPatches.set(id, {
      ...(optimisticConnectionPatches.get(id) || {}),
      ...patch,
    });
    patchConnection?.(id, patch);
    logger.info("connection.update.requested", {
      connectionId: id,
      patchKeys: Object.keys(patch || {}),
    });
    const previous = connectionUpdateQueues.get(id) || Promise.resolve();
    const pending = previous
      .catch(() => {})
      .then(async () => {
        try {
          const profile = await getConnectionProfile(id);
          if (!profile) throw new Error(`Connection '${id}' not found`);
          await updateConnectionProfile(id, mergeConnectionProfileOptions(profile, patch));
          logger.info("connection.update.completed", {
            connectionId: id,
          });
        } catch (error) {
          await refreshConnectionList();
          if (connectionUpdateQueues.get(id) !== pending) {
            patchConnection?.(id, optimisticConnectionPatches.get(id));
          }
          throw error;
        }
      });
    connectionUpdateQueues.set(id, pending);
    pending.then(
      () => {
        if (connectionUpdateQueues.get(id) === pending) {
          connectionUpdateQueues.delete(id);
          optimisticConnectionPatches.delete(id);
        }
      },
      () => {
        if (connectionUpdateQueues.get(id) === pending) {
          connectionUpdateQueues.delete(id);
          optimisticConnectionPatches.delete(id);
        }
      },
    );
    return pending;
  }

  async function removeConnection(id) {
    const connection = getConnection(id);
    if (connection?.external) {
      logger.warn("connection.remove.external_redirected_to_close", {
        connectionId: id,
      });
      await Promise.all(
        findSessionInstancesByConnectionId?.(id).map((session) => closeSession(session.id)) || [],
      );
      removeExternalConnection?.(id);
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
    await Promise.all(
      findSessionInstancesByConnectionId?.(id).map((session) => closeSession(session.id)) || [],
    );
    await deleteConnection(id);
    removeProfile?.(id);
    if (connectionIdForSession(activeConnection.value) === id) {
      activeConnection.value = firstOpenConnectionId();
    }
    logger.info("connection.remove.completed", {
      connectionId: id,
      remainingActiveSessions: activeSessions.value.size,
    });
  }

  function isExpectedCloseError(error) {
    return isConnectionNotActiveError(error);
  }

  function closeSession(id) {
    if (!id) return Promise.resolve(false);
    cancelTerminalPresentationWait?.(id);
    const pending = closingSessions.get(id);
    if (pending) return pending;
    const closingConnectionId = connectionIdForSession(id) || id;

    const closePromise = (async () => {
      const connectionId = closingConnectionId;
      const session = getSessionInstance(id);
      const terminalSessionId = session?.sessionId || "";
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
      forgetRuntimeMetricsSession?.(connectionId, terminalSessionId);
      await closeSessionRecording?.(id).catch((error) => {
        logger.error("Failed to close session recording", error);
      });
      dispatchConnectionEvent(id, {
        type: CONNECTION_EVENT.CLOSE_REQUESTED,
      });

      try {
        const closeRequest = terminalSessionId
          ? closeBackendSession(terminalSessionId)
          : cancelBackendConnectionOpen(connectionId, {
              openRequestId: sessionRegistry.getOpenRequestId(id) || id,
            });
        await closeRequest.catch((error) => {
          if (isExpectedCloseError(error)) {
            logger.debug("session.close.connection_already_inactive", {
              connectionId,
              sessionId: terminalSessionId || null,
            });
            return;
          }
          logger.error("Failed to close backend connection", error);
        });
      } finally {
        serialSessionProfiles.delete(id);
        sessionRegistry.clearConnectionRuntime(id);
        activeSessions.value = new Set([...activeSessions.value].filter((s) => s !== id));
        removeSessionInstance?.(id);
        removeSessionFromTabOrder?.(id);
        if (activeConnection.value === id) {
          activeConnection.value = firstOpenConnectionId();
        }
        logger.info("session.close.completed", {
          connectionId: id,
          profileConnectionId: connectionId,
          sessionId: terminalSessionId || null,
          remainingActiveSessions: activeSessions.value.size,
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
  function notifyVncAuthenticated(sessionId) {
    if (!sessionRegistry.getVncBridge(sessionId)?.authPassthrough) return false;
    const connectionId = connectionIdForSession(sessionId);
    if (!connectionId) return false;
    return sshFlow.handleVncRfbAuthenticated(connectionId, sessionId);
  }

  function handleBackendSessionEnded(frontendSessionId) {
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

  function selectConnection(connectionId) {
    if (activeSessions.value.has(connectionId)) {
      logger.info("connection.select", {
        connectionId,
      });
      activeConnection.value = connectionId;
    } else {
      logger.debug("connection.select.ignored", {
        connectionId,
        reason: "inactive_session",
      });
    }
  }

  function connectTo(connectionId, options = {}) {
    const connection = getConnection(connectionId);
    if (!connection) {
      logger.warn("connection.open.missing", { connectionId });
      return false;
    }
    const isSerial = isSerialProtocol(connection?.protocol);
    const serialSessions = isSerial ? findSessionInstancesByConnectionId?.(connectionId) || [] : [];
    const currentSerialProfile = isSerial ? serialConnectionProfileKey(connection) : "";
    const reusableSerialSession =
      isSerial && !options.forceReconnect
        ? findReusableSerialSession(serialSessions, serialSessionProfiles, connection)
        : null;
    if (isSerial && !options.forceReconnect) {
      if (reusableSerialSession) {
        if (
          reusableSerialSession.sessionId ||
          connectionRuntime.isPending(reusableSerialSession.id)
        ) {
          logger.info("connection.open.reused", {
            connectionId,
            sessionId: reusableSerialSession.id,
          });
          activeSessions.value = new Set([...activeSessions.value, reusableSerialSession.id]);
          addSessionToTabOrder?.(reusableSerialSession.id);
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
        removeSessionInstance?.(frontendSessionId);
        activeSessions.value = new Set(
          [...activeSessions.value].filter((s) => s !== frontendSessionId),
        );
        removeSessionFromTabOrder?.(frontendSessionId);
      }
      return false;
    }
    if (isSerial) serialSessionProfiles.set(frontendSessionId, currentSerialProfile);
    const backendOpenRequestId = `${frontendSessionId}:${attemptToken}`;
    clearSessionInstanceTerminalSession?.(frontendSessionId);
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
    void Promise.resolve(waitForTerminalPresentation?.(frontendSessionId)).then((presentation) => {
      if (presentation === "cancelled" || presentation === "superseded") return;
      if (!connectionRuntime.isCurrent(frontendSessionId, attemptToken)) return;
      logger.debug("connection.open.presentation_ready", {
        connectionId,
        sessionId: frontendSessionId,
        presentation: presentation || "unavailable",
      });
      openConnectionInBackground(connectionId, openOptions);
    });
    return true;
  }

  function reconnectSession(sessionId, options = {}) {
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

  function reconnectSerialAutoBaud(
    connectionId = connectionIdForSession(activeConnection.value),
    { requireAuto = true } = {},
  ) {
    const connection = getConnection(connectionId);
    if (
      !connection ||
      !capabilitiesCan(
        sessionRegistry.getCapabilities(
          findSessionInstancesByConnectionId?.(connectionId)?.[0]?.id || "",
        ),
        "serialBaudDetection",
      )
    )
      return false;
    if (requireAuto && connection.baudRate !== "auto") return false;
    const session = findSessionInstancesByConnectionId?.(connectionId)?.[0] || null;
    const sessionId = session?.id || "";
    const terminalSessionId = session?.sessionId || "";
    if (!sessionId || !terminalSessionId || connectionRuntime.isPending(sessionId)) return false;
    activeSessions.value = new Set([...activeSessions.value, sessionId]);
    addSessionToTabOrder?.(sessionId);
    activeConnection.value = sessionId;
    activeTab.value = "shell";
    redetectSerialAutoBaud(sessionId).catch((error) => {
      logger.error("Failed to redetect serial auto baud session", error);
      recordSerialRedetectFailure(connectionId, sessionId, error);
    });
    return true;
  }

  function recordSerialRedetectFailure(connectionId, sessionId, error) {
    const details = formatConnectionError(error);
    const message = details.detail || details.message || String(error);
    dispatchConnectionEvent(sessionId, {
      type: CONNECTION_EVENT.SERIAL_REDETECT_FAILED,
      payload: { errorMessage: message },
    });
    lastSerialBaudEvent.value = {
      connectionId,
      sessionId,
      baudRate: 0,
      confirmed: false,
      serialPort: "",
      error: message,
    };
    return message;
  }

  async function redetectSerialAutoBaud(sessionId) {
    const existing = serialRedetectTasks.get(sessionId);
    if (existing) return existing;

    const task = (async () => {
      const connectionId = connectionIdForSession(sessionId);
      const terminalSessionId = getSessionInstance(sessionId)?.sessionId || "";
      if (!sessionId || !terminalSessionId) {
        throw new Error("Serial session is not active.");
      }
      logger.info("serial_auto_baud.redetect.requested", {
        connectionId,
        sessionId,
      });
      dispatchConnectionEvent(sessionId, {
        type: CONNECTION_EVENT.SERIAL_REDETECT_REQUESTED,
      });
      const response = await redetectBackendSerialBaud(terminalSessionId);
      dispatchConnectionEvent(sessionId, {
        type: CONNECTION_EVENT.SERIAL_REDETECT_SUCCEEDED,
        payload: response,
      });
      lastSerialBaudEvent.value = {
        connectionId,
        sessionId,
        baudRate: response?.baudRate || 0,
        confirmed: response?.confirmed === true,
        serialPort: response?.serialPort || "",
        error: "",
      };
      return response;
    })();
    serialRedetectTasks.set(sessionId, task);
    try {
      return await task;
    } finally {
      if (serialRedetectTasks.get(sessionId) === task) serialRedetectTasks.delete(sessionId);
    }
  }

  // ── 脚本会话控制桥（xterm.redetectBaudRate）──────────────────────────────
  // 注册时机与记录桥一致：store setup 同步注册，作用域销毁（HMR/测试重建）时注销。

  function requireScriptTargetSession(frontendSessionId) {
    const session = getSessionInstance(frontendSessionId);
    if (!session || !session.sessionId) {
      throw new Error(i18n.global.t("scripts.errors.sessionUnavailable"));
    }
    return session;
  }

  // IPC 错误优先按 connectionErrors 错误码本地化；非结构化错误回退原始信息。
  function localizeSessionControlError(error) {
    const formatted = formatConnectionError(error);
    const key = `connectionErrors.${formatted.code}`;
    if (formatted.code !== "unknown" && i18n.global.te(key)) {
      return new Error(i18n.global.t(key, formatted.args || {}));
    }
    return new Error(formatted.detail || formatted.message || String(error));
  }

  async function scriptRedetectBaudRate(frontendSessionId) {
    const session = requireScriptTargetSession(frontendSessionId);
    const capabilities = sessionRegistry.getCapabilities(frontendSessionId);
    if (!capabilitiesCan(capabilities, "serialBaudDetection")) {
      throw new Error(
        i18n.global.t("scripts.errors.capabilityUnavailable", {
          capability: "serialBaudDetection",
        }),
      );
    }
    if (!isSerialProtocol(getConnection(session.connectionId)?.protocol)) {
      throw new Error(i18n.global.t("scripts.errors.redetectBaudRateSerialOnly"));
    }
    const result = await redetectSerialAutoBaud(frontendSessionId, { requireAuto: false }).catch(
      (error) => {
        recordSerialRedetectFailure(session.connectionId, frontendSessionId, error);
        throw localizeSessionControlError(error);
      },
    );
    // 只透传可结构化克隆的字段给脚本沙箱。
    return {
      serialPort: result?.serialPort || "",
      baudRate: result?.baudRate || 0,
      confirmed: result?.confirmed === true,
    };
  }

  const disposeSessionControlBridge = registerSessionControlBridge({
    redetectBaudRate: scriptRedetectBaudRate,
  });
  onScopeDispose(disposeSessionControlBridge);

  function toggleActiveSessionHighlight(
    connectionId = connectionIdForSession(activeConnection.value),
  ) {
    const connection = getConnection(connectionId);
    if (!connection) {
      logger.warn("terminal_highlight.toggle.missing", {
        connectionId,
      });
      return false;
    }
    if (connection.external) {
      logger.warn("terminal_highlight.toggle.external_ignored", {
        connectionId,
      });
      return false;
    }
    const enabled = connection.terminalHighlightEnabled === false;
    logger.info("terminal_highlight.toggle.requested", {
      connectionId,
      enabled,
    });
    updateConnection(connectionId, { terminalHighlightEnabled: enabled }).catch((error) => {
      logger.error("Failed to update terminal highlight setting", error);
    });
    return true;
  }

  return {
    addConnection,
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
    toggleActiveSessionHighlight,
    updateConnection,
  };
}
