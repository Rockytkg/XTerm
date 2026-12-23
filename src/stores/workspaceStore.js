import { computed, onScopeDispose, ref, shallowReactive, watch } from "vue";
import { defineStore } from "pinia";
import { loadWorkspaceBootstrap, reorderConnectionProfiles } from "../services/workspace";
import { closeBackendSession } from "../services/terminalSessions";
import { isConnectionNotActiveError } from "../services/ipc/errors";
import { useAppPreferences } from "../composables/useAppPreferences";
import { createConnectionRuntime } from "./connectionRuntime";
import { createHostKeyPromptController } from "./hostKeyPromptController";
import { createPasswordSavePromptController } from "./passwordSavePromptController";
import { createSshCredentialPromptController } from "./sshCredentialPromptController";
import { createWorkspaceRecordingController } from "./workspaceRecordingController";
import { createWorkspaceRuntimeMetricsController } from "./workspaceRuntimeMetricsController";
import { createWorkspaceSessionRegistry } from "./workspaceSessionRegistry";
import { startWorkspaceEventListeners } from "./workspaceEvents";
import { createWorkspaceSessionController } from "./workspaceSessionController";
import { createTerminalPresentationGate } from "./terminalPresentationGate";
import { connectionRuntimeStatus as deriveConnectionRuntimeStatus } from "./connectionStateMachine";

import { createWorkspaceProxyModule } from "./workspaceProxyModule";
import { createWorkspaceFileServiceModule } from "./workspaceFileServiceModule";
import { createWorkspaceConnectionCatalog } from "./workspaceConnectionCatalog";
import { createWorkspaceExternalSessionController } from "./workspaceExternalSessions";
import { createLogger } from "../utils/logger";
import { createRuntimeId } from "../utils/runtimeIds";
import { normalizeOrder, sameOrder } from "../utils/listOrder";
import { i18n } from "../i18n";
import { showToast } from "../composables/useToasts";

const logger = createLogger("frontend.workspace.store");

function notifyInitStepFailed(name, error) {
  // 初始化失败此前只写日志，用户看到的是半初始化界面；这里补一条 toast。
  showToast({
    id: `workspace-init-${name}`,
    type: "error",
    title: i18n.global.t("notifications.workspaceInitFailed"),
    message: `${name}: ${error?.message || String(error)}`,
    duration: 6000,
  });
}

export const useWorkspaceStore = defineStore("workspace", () => {
  const {
    connections,
    getConnection,
    patchRecord: patchConnection,
    profileConnections: connectionProfiles,
    removeExternal: removeExternalConnection,
    removeProfile,
    reorderProfiles,
    setProfiles,
    upsertExternal,
  } = createWorkspaceConnectionCatalog();
  const activeConnection = ref("");
  const activeTab = ref("shell");
  const activeSessions = ref(new Set());
  const sessionInstances = shallowReactive(new Map());
  const lastSerialBaudEvent = ref(null);
  const activeTerminalSize = ref({ cols: 0, rows: 0 });
  const connectionRuntime = createConnectionRuntime();
  const hostKeyPromptController = createHostKeyPromptController();
  const { hostKeyPrompt } = hostKeyPromptController;
  const sshCredentialPromptController = createSshCredentialPromptController({
    getConnection,
  });
  const { sshCredentialPrompt } = sshCredentialPromptController;
  const passwordSavePromptController = createPasswordSavePromptController({
    getConnection,
  });
  const { passwordSavePrompt } = passwordSavePromptController;
  const { preferences, isDark, resolvedTheme, resetPreferences, toggleTheme } = useAppPreferences();
  const sessionRegistry = createWorkspaceSessionRegistry({
    onRetireBackendSession: (backendSessionId) => {
      closeBackendSession(backendSessionId).catch((error) => {
        // 已断开/已终结的后端会话属于预期失败，按错误码静默容错。
        if (isConnectionNotActiveError(error)) return;
        logger.warn("session.retire.close_failed", {
          backendSessionId,
          error: error?.message || String(error),
        });
      });
    },
  });
  const terminalPresentationGate = createTerminalPresentationGate();
  const proxyConfig = ref({ bindIp: "0.0.0.0", port: 3128, running: false });
  const proxyStats = ref({
    bindIp: "0.0.0.0",
    port: 3128,
    running: false,
    uploadBytesTotal: 0,
    downloadBytesTotal: 0,
    uploadBytesPerSec: 0,
    downloadBytesPerSec: 0,
  });
  const fileServiceConfig = ref({
    protocol: "tftp",
    bindIp: "0.0.0.0",
    port: 69,
    sharedDir: "",
    username: "admin",
    // 口令不明文持有：只记录后端是否已配置（新快照契约的 passwordSet）。
    passwordSet: false,
    running: false,
  });
  const fileServiceTransfers = ref([]);

  const {
    hydrateProxy,
    startObserving: observeProxy,
    startProxyServer,
    stopProxyServer,
    updateProxyServerBindIp,
    updateProxyServerPort,
  } = createWorkspaceProxyModule({ proxyConfig, proxyStats });
  const {
    clearFileTransfers,
    hydrateFileService,
    startObserving: observeFileService,
    startFileServiceServer,
    stopFileServiceServer,
    updateFileServiceBindIp,
    updateFileServiceSharedDir,
    updateFileServiceUsername,
    updateFileServicePassword,
  } = createWorkspaceFileServiceModule({ fileServiceConfig, fileServiceTransfers });
  let initializationPromise = null;
  let disposed = false;
  const runtimeDisposers = [];

  async function hydrateWorkspace() {
    logger.info("hydrate.start");
    try {
      const data = await loadWorkspaceBootstrap();
      setProfiles(data.connections);
      activeSessions.value = new Set();
      sessionInstances.clear();
      activeConnection.value = "";
      logger.info("hydrate.success", {
        connectionCount: connections.value.length,
        activeSessionCount: activeSessions.value.size,
        activeConnectionId: activeConnection.value || null,
      });
    } catch (error) {
      logger.error("hydrate.failed", error);
      notifyInitStepFailed("hydrate_workspace", error);
    }
  }

  async function refreshConnectionList() {
    logger.debug("connections.refresh.start", {
      previousCount: connections.value.length,
    });
    try {
      const data = await loadWorkspaceBootstrap();
      setProfiles(data.connections);
      logger.info("connections.refresh.success", {
        connectionCount: connections.value.length,
      });
    } catch (error) {
      logger.error("connections.refresh.failed", error);
    }
  }

  async function reorderConnections(order) {
    const change = reorderProfiles(order);
    if (!change) return false;
    const { previous, next } = change;
    logger.info("connections.reorder.requested", { previousOrder: previous, nextOrder: next });
    try {
      await reorderConnectionProfiles(next);
      return true;
    } catch (error) {
      // 仅回滚顺序，保留请求期间修改的连接内容。
      reorderProfiles(previous);
      logger.error("connections.reorder.failed", error);
      throw error;
    }
  }

  // Set 的迭代顺序即标签顺序，重连已有会话不会改变位置。
  function reorderSessionTabs(order) {
    const current = [...activeSessions.value];
    const next = normalizeOrder(order, current);
    if (!sameOrder(current, next)) activeSessions.value = new Set(next);
  }

  const workspaceEvents = startWorkspaceEventListeners({
    dispatchConnectionEvent: sessionRegistry.dispatchConnectionEvent,
    hostKeyPromptController,
    onBackendSessionEnded: (frontendSessionId, backendSessionId) => {
      const session = getSessionInstance(frontendSessionId);
      if (session?.sessionId === backendSessionId) {
        clearSessionInstanceTerminalSession(frontendSessionId);
      }
      handleBackendSessionEnded(frontendSessionId);
    },
    sessionRegistry,
  });

  async function runInitStep(name, operation) {
    try {
      return await operation();
    } catch (error) {
      logger.error(`init.${name}.failed`, error);
      notifyInitStepFailed(name, error);
      return null;
    }
  }

  async function initializeWorkspace() {
    logger.info("init.start");

    // Observe before hydrating. Config events advance each module's revision,
    // preventing a slower bootstrap response from overwriting newer state.
    const observationResults = await Promise.all([
      runInitStep("events", () => workspaceEvents.start()),
      runInitStep("proxy_events", observeProxy),
      runInitStep("file_service_events", observeFileService),
    ]);
    const observationDisposers = observationResults.filter(
      (dispose) => typeof dispose === "function",
    );
    if (disposed) {
      observationDisposers.forEach((dispose) => dispose());
    } else {
      runtimeDisposers.push(...observationDisposers);
    }

    await Promise.all([
      runInitStep("hydrate_workspace", hydrateWorkspace),
      runInitStep("hydrate_proxy", hydrateProxy),
      runInitStep("hydrate_file_service", hydrateFileService),
    ]);
    await runInitStep("deeplinks", () => externalSessions.startDeepLinks());
    logger.info("init.complete");
  }

  function init() {
    if (!initializationPromise) {
      initializationPromise = initializeWorkspace();
    }
    return initializationPromise;
  }

  onScopeDispose(() => {
    disposed = true;
    terminalPresentationGate.dispose();
    workspaceEvents.stop();
    externalSessions.stopDeepLinks();
    while (runtimeDisposers.length > 0) runtimeDisposers.pop()?.();
  });

  function createSessionInstance(connectionId, options = {}) {
    if (!connectionId) return null;
    const id = options.id || options.sessionId || `terminal-${createRuntimeId()}`;
    const existing = sessionInstances.get(id);
    if (existing) return existing;
    const next = {
      id,
      connectionId,
      createdAt: Date.now(),
      sessionId: options.terminalSessionId || options.sessionId || "",
      terminalKey: options.terminalKey || id,
    };
    sessionInstances.set(id, next);
    return next;
  }

  function createPendingSessionInstance(connectionId, options = {}) {
    const id = options.id || `terminal-${createRuntimeId()}`;
    return createSessionInstance(connectionId, {
      id,
      terminalSessionId: "",
      terminalKey: id,
    });
  }

  function bindSessionInstanceToTerminalSession(frontendSessionId, terminalSessionId) {
    if (!frontendSessionId || !terminalSessionId) return null;
    const existing = sessionInstances.get(frontendSessionId);
    if (!existing) return null;
    const next = {
      ...existing,
      sessionId: terminalSessionId,
      terminalKey: existing.terminalKey || existing.id,
    };
    sessionInstances.set(frontendSessionId, next);
    return next;
  }

  function clearSessionInstanceTerminalSession(sessionId) {
    if (!sessionId || !sessionInstances.has(sessionId)) return null;
    const existing = sessionInstances.get(sessionId);
    const next = { ...existing, sessionId: "" };
    sessionInstances.set(sessionId, next);
    return next;
  }

  function removeSessionInstance(sessionId) {
    sessionInstances.delete(sessionId);
  }

  function getSessionInstance(sessionId) {
    return sessionInstances.get(sessionId) || null;
  }

  function findSessionInstancesByConnectionId(connectionId) {
    return [...sessionInstances.values()].filter(
      (session) => session.connectionId === connectionId,
    );
  }

  function projectSession(id) {
    const session = sessionInstances.get(id);
    if (!session) return null;
    const connection = getConnection(session.connectionId);
    if (!connection) return null;
    return {
      ...connection,
      id,
      sessionId: session.sessionId,
      connectionId: session.connectionId,
      terminalKey: session.terminalKey,
      // 保留访问器，只有实际读取字段的组件才订阅对应的运行状态。
      get connectionState() {
        return sessionRegistry.getConnectionState(id);
      },
      get capabilities() {
        return sessionRegistry.getCapabilities(id);
      },
      get status() {
        return deriveConnectionRuntimeStatus(sessionRegistry.getConnectionState(id).status);
      },
    };
  }

  const openSessions = computed(() =>
    Array.from(activeSessions.value, projectSession).filter(Boolean),
  );

  const activeConnectionInfo = computed(() => {
    const id = activeConnection.value;
    return activeSessions.value.has(id) ? projectSession(id) : null;
  });

  const activeRuntimeMetrics = computed(() =>
    activeConnection.value ? sessionRegistry.getRuntimeMetrics(activeConnection.value) : null,
  );

  const activeRemoteWorkingDirectory = computed(() =>
    sessionRegistry.getWorkingDirectoryByConnection(activeConnection.value),
  );

  const activeConnectionState = computed(() =>
    activeConnection.value
      ? sessionRegistry.getConnectionState(activeConnection.value)
      : sessionRegistry.getConnectionState(""),
  );

  const { forgetRuntimeMetricsSession } = createWorkspaceRuntimeMetricsController({
    activeConnection,
    activeConnectionInfo,
    getActiveSession: () => activeConnectionInfo.value?.sessionId || "",
    getActiveBackendChannel: () =>
      activeConnection.value
        ? sessionRegistry.getActiveSessionChannelId(activeConnection.value)
        : null,
    getConnectionProtocol: (sessionId) =>
      getConnection(sessionInstances.get(sessionId)?.connectionId)?.protocol,
  });

  const { recordTerminalChunk, sessionRecordings, toggleSessionRecording, closeSessionRecording } =
    createWorkspaceRecordingController();

  const sessionController = createWorkspaceSessionController({
    activeTerminalSize,
    activeConnection,
    activeSessions,
    activeTab,
    connectionRuntime,
    getConnection,
    getSessionInstance,
    createSessionInstance,
    createPendingSessionInstance,
    bindSessionInstanceToTerminalSession,
    clearSessionInstanceTerminalSession,
    findSessionInstancesByConnectionId,
    removeSessionInstance,
    hostKeyPromptController,
    passwordSavePromptController,
    sshCredentialPromptController,
    lastSerialBaudEvent,
    preferences: computed(() => preferences),
    patchConnection,
    refreshConnectionList,
    removeExternalConnection,
    removeProfile,
    sessionRegistry,
    upsertExternalConnection: upsertExternal,
    dispatchConnectionEvent: sessionRegistry.dispatchConnectionEvent,
    closeSessionRecording,
    forgetRuntimeMetricsSession,
    waitForTerminalPresentation: terminalPresentationGate.wait,
    cancelTerminalPresentationWait: terminalPresentationGate.cancel,
  });
  const {
    addConnection,
    answerHostKeyPrompt,
    answerSshCredentialPrompt,
    cancelSshCredentialPrompt,
    closeSession,
    connectTo,
    handleBackendSessionEnded,
    keepConnectionCredentialLocal,
    notifyVncAuthenticated,
    reconnectSerialAutoBaud,
    reconnectSession,
    removeConnection,
    requestCredentialPrompt,
    saveConnectionCredential,
    selectConnection,
    toggleActiveSessionHighlight,
    updateConnection,
  } = sessionController;

  const externalSessions = createWorkspaceExternalSessionController({
    connectTo,
    upsertExternalConnection: upsertExternal,
  });

  watch(activeConnection, (next, previous) => {
    if (next === previous) return;
    logger.info("active_connection.changed", {
      previousConnectionId: previous || null,
      nextConnectionId: next || null,
    });
  });

  watch(activeTab, (next, previous) => {
    if (next === previous) return;
    logger.debug("active_tab.changed", {
      previousTab: previous,
      nextTab: next,
    });
  });

  function selectTab(tabId) {
    logger.info("tab.select", {
      previousTab: activeTab.value,
      nextTab: tabId,
    });
    activeTab.value = tabId;
  }

  return {
    activeTerminalSize,
    activeConnection,
    activeConnectionInfo,
    activeConnectionState,
    activeRuntimeMetrics,
    activeRemoteWorkingDirectory,
    activeTab,
    addConnection,
    closeSession,
    connectTo,
    connectionProfiles,
    connections,
    hostKeyPrompt,
    init,
    isDark,
    lastSerialBaudEvent,
    openSessions,
    preferences,
    resolvedTheme,
    proxyConfig,
    proxyStats,
    fileServiceConfig,
    fileServiceTransfers,
    recordTerminalChunk,
    reconnectSerialAutoBaud,
    reconnectSession,
    reorderConnections,
    refreshConnectionList,
    removeConnection,
    requestCredentialPrompt,
    resetPreferences,
    reorderSessionTabs,
    selectConnection,
    selectTab,
    sessionRegistry,
    markTerminalPresentationReady: terminalPresentationGate.ready,
    sessionRecordings,
    sshCredentialPrompt,
    passwordSavePrompt,
    toggleActiveSessionHighlight,
    toggleSessionRecording,
    toggleTheme,
    updateConnection,
    startProxyServer,
    stopProxyServer,
    updateProxyServerBindIp,
    updateProxyServerPort,
    clearFileTransfers,
    startFileServiceServer,
    stopFileServiceServer,
    updateFileServiceBindIp,
    updateFileServiceSharedDir,
    updateFileServiceUsername,
    updateFileServicePassword,
    answerHostKeyPrompt,
    answerSshCredentialPrompt,
    cancelSshCredentialPrompt,
    keepConnectionCredentialLocal,
    notifyVncAuthenticated,
    saveConnectionCredential,
  };
});
