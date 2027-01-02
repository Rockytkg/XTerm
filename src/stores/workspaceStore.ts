import { computed, onScopeDispose, ref, shallowReactive, watch } from "vue";
import { defineStore } from "pinia";
import { loadWorkspaceBootstrap, reorderConnectionProfiles } from "../services/workspace.ts";
import { closeBackendSession } from "../services/terminalSessions.ts";
import { isConnectionNotActiveError } from "../services/ipc/errors.ts";
import { useAppPreferences } from "../composables/useAppPreferences.ts";
import { createConnectionRuntime } from "./connectionRuntime.ts";
import { createHostKeyPromptController } from "./hostKeyPromptController.ts";
import { createPasswordSavePromptController } from "./passwordSavePromptController.ts";
import { createSshCredentialPromptController } from "./sshCredentialPromptController.ts";
import { createWorkspaceRecordingController } from "./workspaceRecordingController.ts";
import { createWorkspaceRuntimeMetricsController } from "./workspaceRuntimeMetricsController.ts";
import { createWorkspaceSessionRegistry } from "./workspaceSessionRegistry.ts";
import { startWorkspaceEventListeners } from "./workspaceEvents.ts";
import { createWorkspaceSessionController } from "./workspaceSessionController.ts";
import { createTerminalPresentationGate } from "./terminalPresentationGate.ts";
import { connectionRuntimeStatus as deriveConnectionRuntimeStatus } from "./connectionStateMachine.ts";
import { createConnectionProfileWriter } from "../services/connectionProfileWriter.ts";
import { createWorkspaceProxyModule } from "./workspaceProxyModule.ts";
import { createWorkspaceFileServiceModule } from "./workspaceFileServiceModule.ts";
import { createWorkspaceConnectionCatalog } from "./workspaceConnectionCatalog.ts";
import { createWorkspaceExternalSessionController } from "./workspaceExternalSessions.ts";
import { createLogger } from "../utils/logger.ts";
import { errorMessage } from "../utils/errorReporter.ts";
import { normalizeOrder, sameOrder } from "../utils/listOrder.ts";
import { i18n } from "../i18n/index.ts";
import { showToast } from "../composables/useToasts.ts";
import type {
  ConnectionCapabilities,
  ProjectedSession,
  RdpBridge,
  SessionChannelLease,
  SessionFinalOutput,
  SessionInstance,
} from "./connectionTypes.ts";
import type { ConnectionListItemPatch } from "./connectionTypes.ts";
import type { CatalogConnection } from "./connectionTypes.ts";

const logger = createLogger("frontend.workspace.store");

function notifyInitStepFailed(name: string, error: unknown) {
  // 初始化失败此前只写日志，用户看到的是半初始化界面；这里补一条 toast。
  showToast({
    id: `workspace-init-${name}`,
    type: "error",
    title: i18n.global.t("notifications.workspaceInitFailed"),
    message: `${name}: ${errorMessage(error)}`,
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
  // 唯一会话成员与顺序数据源：Map key 是前端会话 id，迭代顺序即标签顺序。
  const sessionInstances = shallowReactive(new Map<string, SessionInstance>());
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
      closeBackendSession(backendSessionId).catch((error: unknown) => {
        // 已断开/已终结的后端会话属于预期失败，按错误码静默容错。
        if (isConnectionNotActiveError(error)) return;
        logger.warn("session.retire.close_failed", {
          backendSessionId,
          error: errorMessage(error),
        });
      });
    },
  });
  const terminalPresentationGate = createTerminalPresentationGate();
  const {
    proxyConfig,
    proxyStats,
    hydrateProxy,
    startObserving: observeProxy,
    ...proxyActions
  } = createWorkspaceProxyModule();
  const {
    fileServiceConfig,
    fileServiceTransfers,
    hydrateFileService,
    startObserving: observeFileService,
    ...fileServiceActions
  } = createWorkspaceFileServiceModule();
  let initializationPromise: Promise<void> | null = null;
  let disposed = false;
  const runtimeDisposers: Array<() => void> = [];

  async function hydrateWorkspace() {
    logger.info("hydrate.start");
    try {
      const data = await loadWorkspaceBootstrap();
      setProfiles(data.connections);
      sessionInstances.clear();
      activeConnection.value = "";
      logger.info("hydrate.success", {
        connectionCount: connections.value.length,
        activeSessionCount: sessionInstances.size,
        activeConnectionId: activeConnection.value || null,
      });
    } catch (error) {
      logger.error("hydrate.failed", error);
      notifyInitStepFailed("hydrate_workspace", error);
    }
  }

  async function refreshConnectionList(): Promise<void> {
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

  async function reorderConnections(order: string[]): Promise<boolean> {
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

  // Map 的迭代顺序即标签顺序，重连已有会话不会改变位置。
  function reorderSessionTabs(order: string[]) {
    const current = [...sessionInstances.keys()];
    const next = normalizeOrder(order, current) as string[];
    if (!sameOrder(current, next)) {
      const ordered = new Map<string, SessionInstance>();
      for (const key of next) {
        const item = sessionInstances.get(key);
        if (item) ordered.set(key, item);
      }
      sessionInstances.clear();
      for (const [key, value] of ordered) sessionInstances.set(key, value);
    }
  }

  const profileWriter = createConnectionProfileWriter({
    refreshList: refreshConnectionList,
    patchCatalog: (id, patch: ConnectionListItemPatch) => patchConnection(id, patch),
  });

  const projectionCache = new Map<
    string,
    { session: SessionInstance; connection: CatalogConnection; projected: ProjectedSession }
  >();
  let lastOpenSessions: ProjectedSession[] = [];

  function projectSession(id: string): ProjectedSession | null {
    const session = sessionInstances.get(id);
    if (!session) return null;
    const connection = getConnection(session.connectionId);
    if (!connection) return null;
    const cached = projectionCache.get(id);
    if (cached && cached.session === session && cached.connection === connection) {
      return cached.projected;
    }
    const projected: ProjectedSession = {
      ...connection,
      id,
      get sessionId() {
        return sessionRegistry.getBackendSessionId(id);
      },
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
    projectionCache.set(id, { session, connection, projected });
    return projected;
  }

  const openSessions = computed(() => {
    const list: ProjectedSession[] = [];
    for (const session of sessionInstances.values()) {
      const projected = projectSession(session.id);
      if (projected) list.push(projected);
    }
    for (const key of projectionCache.keys()) {
      if (!sessionInstances.has(key)) projectionCache.delete(key);
    }
    if (
      list.length === lastOpenSessions.length &&
      list.every((item, index) => item === lastOpenSessions[index])
    ) {
      return lastOpenSessions;
    }
    lastOpenSessions = list;
    return list;
  });

  const activeConnectionInfo = computed(() => {
    const id = activeConnection.value;
    return sessionInstances.has(id) ? projectSession(id) : null;
  });

  const { forgetRuntimeMetricsSession } = createWorkspaceRuntimeMetricsController({
    activeConnection,
    activeConnectionInfo,
    getActiveSession: () => activeConnectionInfo.value?.sessionId || "",
    getActiveBackendChannel: () =>
      activeConnection.value
        ? sessionRegistry.getActiveSessionChannelId(activeConnection.value)
        : null,
  });

  const { recordTerminalChunk, sessionRecordings, toggleSessionRecording, closeSessionRecording } =
    createWorkspaceRecordingController();

  const sessionController = createWorkspaceSessionController({
    sessionInstances,
    activeTerminalSize,
    activeConnection,
    activeTab,
    preferences: computed(() => preferences as Record<string, unknown>),
    connectionRuntime,
    sessionRegistry,
    profileWriter,
    catalog: {
      getConnection,
      patchCatalog: patchConnection,
      removeProfile,
      upsertExternal,
      removeExternal: removeExternalConnection,
    },
    prompts: {
      hostKey: hostKeyPromptController,
      passwordSave: passwordSavePromptController,
      sshCredential: sshCredentialPromptController,
    },
    refreshConnectionList,
    closeSessionRecording,
    forgetRuntimeMetricsSession,
    presentationGate: terminalPresentationGate,
  });
  // 展开只搬运 sessionController 自有属性（含 ref 本体），Pinia 仍按原方式解包 ref。
  const { connectTo, ...sessionActions } = sessionController;

  const externalSessions = createWorkspaceExternalSessionController({
    connectTo,
    upsertExternalConnection: upsertExternal,
  });

  const workspaceEvents = startWorkspaceEventListeners({
    dispatchConnectionEvent: sessionRegistry.dispatchConnectionEvent,
    hostKeyPromptController,
    onBackendSessionEnded: (frontendSessionId: string) => {
      sessionController.handleBackendSessionEnded(frontendSessionId);
    },
    sessionRegistry,
  });

  async function runInitStep<T>(name: string, operation: () => Promise<T>): Promise<T | null> {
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

    // 先订阅再拉取初始数据：配置事件会推进各模块的 revision，
    // 防止较慢返回的 bootstrap 响应覆盖更新的状态。
    const observationResults = await Promise.all([
      runInitStep("events", () => workspaceEvents.start()),
      runInitStep("proxy_events", observeProxy),
      runInitStep("file_service_events", observeFileService),
    ]);
    const observationDisposers = observationResults.filter(
      (dispose): dispose is () => void => typeof dispose === "function",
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

  // 会话运行期字段统一经下方 action/getter 访问，不向外暴露裸 registry。
  function setSessionChannel(lease: SessionChannelLease, active: boolean) {
    sessionRegistry.setActiveSessionChannel(lease, active);
  }

  function consumeSessionFinalOutput(
    frontendSessionId: string | undefined,
    backendSessionId?: string,
  ): SessionFinalOutput | null {
    if (!frontendSessionId) return null;
    return sessionRegistry.takeFinalOutput(frontendSessionId, backendSessionId);
  }

  function setSessionRdpBridge(frontendSessionId: string, bridge: RdpBridge | null) {
    sessionRegistry.setSessionRdpBridge(frontendSessionId, bridge);
  }

  function updateSessionCapability(
    frontendSessionId: string,
    patch: Partial<ConnectionCapabilities>,
  ) {
    if (!frontendSessionId) return;
    sessionRegistry.setConnectionCapabilities(frontendSessionId, {
      ...sessionRegistry.getCapabilities(frontendSessionId),
      ...patch,
    });
  }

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

  function selectTab(tabId: string) {
    logger.info("tab.select", {
      previousTab: activeTab.value,
      nextTab: tabId,
    });
    activeTab.value = tabId;
  }

  return {
    ...proxyActions,
    ...fileServiceActions,
    ...sessionActions,
    activeTerminalSize,
    activeConnection,
    activeConnectionInfo,
    activeConnectionState,
    activeRuntimeMetrics,
    activeRemoteWorkingDirectory,
    activeTab,
    connectTo,
    connectionProfiles,
    connections,
    consumeSessionFinalOutput,
    getSessionRdpBridge: sessionRegistry.getRdpBridge,
    getSessionVncBridge: sessionRegistry.getVncBridge,
    getSessionActiveChannelId: sessionRegistry.getActiveSessionChannelId,
    hostKeyPrompt,
    init,
    isDark,
    openSessions,
    preferences,
    resolvedTheme,
    proxyConfig,
    proxyStats,
    fileServiceConfig,
    fileServiceTransfers,
    recordTerminalChunk,
    reorderConnections,
    refreshConnectionList,
    resetPreferences,
    reorderSessionTabs,
    selectTab,
    setSessionChannel,
    setSessionRdpBridge,
    updateSessionCapability,
    markTerminalPresentationReady: terminalPresentationGate.ready,
    sessionRecordings,
    sshCredentialPrompt,
    passwordSavePrompt,
    toggleSessionRecording,
    toggleTheme,
  };
});
