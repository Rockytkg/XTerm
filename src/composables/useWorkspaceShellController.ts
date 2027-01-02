import { computed, ref, watch } from "vue";
import type { Component, Ref } from "vue";
import { useI18n } from "vue-i18n";
import {
  Activity,
  FileCode,
  FileText,
  HardDrive,
  Info,
  RadioTower,
  Shield,
  RefreshCw,
  Search,
  SquareTerminal,
} from "@lucide/vue";
import { useToasts } from "./useToasts.ts";
import { useWorkspaceSidebar } from "./useWorkspaceSidebar.ts";
import { useWorkspaceUiStore } from "../stores/workspaceUiStore.ts";
import { createLogger } from "../utils/logger.ts";
import { connectionCan } from "../utils/connectionCapabilities.ts";
import type { ConnectionCapability } from "../utils/connectionCapabilities.ts";
import { formatConnectionError } from "../services/ipc/errors.ts";
import { openScriptRunPicker } from "../services/scripting/scriptRunPicker.ts";
import { focusSessionInputSurface } from "../services/sessionFocusCoordinator.ts";

interface ReadonlyValue<T> {
  readonly value: T;
}

interface ActiveSessionSummary {
  id?: string | null;
  connectionId?: string | null;
  baudRate?: string | null;
  capabilities?: Record<string, boolean | undefined> | null;
}

export interface WorkspaceShellPreferences extends Record<string, unknown> {
  proxyToolbarEnabled?: boolean;
  fileServiceToolbarEnabled?: boolean;
  openDevToolsShortcut?: string;
  serialRedetectBaudShortcut?: string;
  sessionRecordingShortcut?: string;
}

interface SessionRecordingSummary {
  active?: boolean;
  path?: string;
}

interface SerialRedetectOutcome {
  confirmed: boolean;
  baudRate: number | string;
}

interface WorkspaceShellControllerOptions {
  activeConnection: ReadonlyValue<string>;
  activeConnectionInfo: ReadonlyValue<ActiveSessionSummary | null>;
  activeTab: ReadonlyValue<string>;
  preferences: ReadonlyValue<WorkspaceShellPreferences>;
  sessionRecordings: ReadonlyValue<ReadonlyMap<string, SessionRecordingSummary>>;
  sessionTabs: ReadonlyValue<readonly unknown[]>;
  connectTo: (id: string, options?: { preserveActiveTab?: boolean }) => unknown;
  reconnectSerialAutoBaud: (connectionId: string) => Promise<boolean | SerialRedetectOutcome>;
  refreshConnectionList: () => unknown | Promise<unknown>;
  selectTab: (tabId: string) => void;
  toggleSessionRecording: (sessionId: string) => Promise<boolean>;
  navigate: (name: string) => void;
}

interface SidebarPanel {
  id: string;
  view: string;
  icon: Component;
  labelKey: string;
  capability?: ConnectionCapability;
  preference?: string;
  requiresSession?: boolean;
}

const SIDEBAR_PANELS: SidebarPanel[] = [
  {
    id: "panel-session",
    view: "session",
    icon: Info,
    labelKey: "sidebar.views.session",
    requiresSession: true,
  },
  {
    id: "panel-performance",
    view: "performance",
    icon: Activity,
    labelKey: "sidebar.views.performance",
    capability: "metrics",
    requiresSession: true,
  },
  {
    id: "panel-proxy",
    view: "proxy",
    icon: Shield,
    labelKey: "sidebar.views.proxy",
    preference: "proxyToolbarEnabled",
  },
  {
    id: "panel-file-service",
    view: "file-service",
    icon: RadioTower,
    labelKey: "sidebar.views.fileService",
    preference: "fileServiceToolbarEnabled",
  },
];

const PANEL_VIEW_BY_ACTION: Record<string, string> = Object.fromEntries(
  SIDEBAR_PANELS.map((panel) => [panel.id, panel.view]),
);
const logger = createLogger("frontend.workspace.shell");

export function useWorkspaceShellController({
  activeConnection,
  activeConnectionInfo,
  activeTab,
  preferences,
  sessionRecordings,
  sessionTabs,
  connectTo,
  reconnectSerialAutoBaud,
  refreshConnectionList,
  selectTab,
  toggleSessionRecording,
  navigate,
}: WorkspaceShellControllerOptions) {
  const { t } = useI18n();
  const { showToast, updateToast } = useToasts();
  const workspaceUi = useWorkspaceUiStore();
  const isShellTab = computed(() => activeTab.value === "shell");
  const {
    handleWorkspaceSplitLayout: sidebarSplitLayout,
    rightSidebarOpen,
    rightSidebarView: sidebarView,
    rightSidebarWidth,
    toggleRightSidebarView,
  } = useWorkspaceSidebar({ isShellTab, sessionTabs });
  const rightSidebarView = sidebarView as Ref<string | null>;
  const handleWorkspaceSplitLayout = (layout: number[]) => sidebarSplitLayout(layout);

  const pendingSerialRedetect = ref<{ connectionId: string; toastId: string } | null>(null);
  const navItems = computed(() => [
    { id: "shell", icon: SquareTerminal, labelKey: "nav.terminal" },
    ...(connectionCan(activeConnectionInfo.value, "sftp")
      ? [{ id: "sftp", icon: HardDrive, labelKey: "nav.sftp" }]
      : []),
  ]);

  const tabbarSideButtons = computed(() => {
    if (!isShellTab.value) return [];

    const hasSession = sessionTabs.value.length > 0;
    const connection = activeConnectionInfo.value;
    const hasActiveConnection = !!connection;
    const canRedetectBaud =
      connectionCan(connection, "serialBaudDetection") && connection?.baudRate === "auto";
    const panelButtons = SIDEBAR_PANELS.filter(
      (panel) =>
        (!panel.capability || connectionCan(connection, panel.capability)) &&
        (!panel.preference || preferences.value[panel.preference] !== false),
    ).map((panel) => ({
      id: panel.id,
      icon: panel.icon,
      label: t(panel.labelKey),
      active: rightSidebarOpen.value && rightSidebarView.value === panel.view,
      disabled: Boolean(panel.requiresSession && !hasSession),
    }));
    return [
      ...panelButtons,
      {
        id: "quick-search",
        icon: Search,
        label: t("sidebar.actions.search"),
        active: false,
        disabled: !hasActiveConnection,
      },
      {
        id: "quick-run-script",
        icon: FileCode,
        label: t("scripts.runScript"),
        active: false,
        disabled: !hasActiveConnection,
      },
      {
        id: "quick-recording",
        icon: FileText,
        label: sessionRecordings.value.get(activeConnection.value)?.active
          ? t("overview.session.stopRecording")
          : t("overview.session.startRecording"),
        active: !!sessionRecordings.value.get(activeConnection.value)?.active,
        disabled: !hasActiveConnection,
      },
      ...(canRedetectBaud
        ? [
            {
              id: "quick-redetect-baud",
              icon: RefreshCw,
              label: t("overview.session.redetectBaud"),
              active: false,
              disabled: false,
            },
          ]
        : []),
    ];
  });

  watch(
    () => activeConnectionInfo.value?.capabilities,
    () => {
      if (!connectionCan(activeConnectionInfo.value, "sftp") && activeTab.value === "sftp") {
        selectTab("shell");
      }
      if (
        !connectionCan(activeConnectionInfo.value, "metrics") &&
        rightSidebarView.value === "performance"
      ) {
        rightSidebarView.value = "session";
      }
    },
  );

  function onConnectTo(id: string) {
    logger.info("connection.open.requested", { connectionId: id });
    connectTo(id, { preserveActiveTab: activeTab.value === "sftp" });
    navigate("workspace");
  }

  async function onConnectionCreated({ id }: { id: string }) {
    logger.info("connection.created", { connectionId: id });
    try {
      await refreshConnectionList();
      if (!connectTo(id)) {
        showToast({ type: "error", title: t("notifications.connectionSaveFailed") });
        return;
      }
      showToast({ type: "success", title: t("notifications.connectionSaved") });
      navigate("workspace");
    } catch (error) {
      logger.error("connection.create.failed", error);
      showToast({
        type: "error",
        title: t("notifications.connectionSaveFailed"),
        message: String(error),
      });
    }
  }

  function openTerminalSearch() {
    if (!activeConnectionInfo.value || activeTab.value !== "shell") return;
    workspaceUi.requestTerminalSearch(activeConnection.value);
  }

  function restoreTerminalFocus(sessionId: string) {
    // 只有原来的会话仍是当前 shell 时才恢复焦点；异步动作期间用户可能已经
    // 切换标签，此时不能把焦点从新会话抢回旧终端。
    if (!sessionId || activeConnection.value !== sessionId || activeTab.value !== "shell") {
      return false;
    }
    return focusSessionInputSurface(sessionId);
  }

  async function redetectActiveSerialBaud() {
    // 首个 await 前同步占位，阻止并发重入覆盖 loading toast；结果直接由 Promise 收敛。
    if (pendingSerialRedetect.value) return;
    const sessionId = activeConnectionInfo.value?.id || activeConnection.value;
    const connectionId = activeConnectionInfo.value?.connectionId || activeConnection.value;
    const toastId = showToast({
      type: "loading",
      title: t("notifications.serialBaudDetecting"),
      message: t("notifications.serialBaudDetectingDesc"),
    });
    pendingSerialRedetect.value = { connectionId, toastId };

    try {
      const result = await reconnectSerialAutoBaud(connectionId);
      if (typeof result !== "object" || !result) {
        updateToast(toastId, {
          type: "error",
          title: t("notifications.serialBaudUnavailable"),
          message: "",
        });
      } else if (result.confirmed) {
        updateToast(toastId, {
          type: "success",
          title: t("notifications.serialBaudSucceeded"),
          message: "",
        });
      } else {
        updateToast(toastId, {
          type: "warning",
          title: t("notifications.serialBaudUnconfirmed"),
          message: t("notifications.serialBaudUnconfirmedDesc", { baud: result.baudRate }),
        });
      }
    } catch (error) {
      const details = formatConnectionError(error);
      updateToast(toastId, {
        type: "error",
        title: t("notifications.serialBaudFailed"),
        message: details.detail || details.message || String(error),
      });
    } finally {
      pendingSerialRedetect.value = null;
      // 触发按钮已用 @mousedown.prevent 避免抢焦点；动作结束后统一交还焦点，避免中途切换会话被抢回。
      restoreTerminalFocus(sessionId);
    }
  }

  async function toggleActiveSessionRecording() {
    if (!isShellTab.value) return;
    const sessionId = activeConnection.value;
    if (!sessionId) return;

    const wasRecording = !!sessionRecordings.value.get(sessionId)?.active;
    logger.info("recording.toggle", { connectionId: sessionId, active: wasRecording });
    try {
      const changed = await toggleSessionRecording(sessionId);
      if (!changed) return;
      const state = sessionRecordings.value.get(sessionId);
      showToast({
        type: "success",
        title: wasRecording
          ? t("notifications.sessionRecordingStopped")
          : t("notifications.sessionRecordingStarted"),
        message: wasRecording ? "" : state?.path || "",
      });
    } catch (error) {
      logger.error("recording.toggle.failed", error);
      showToast({
        type: "error",
        title: t("notifications.sessionRecordingFailed"),
        message: String(error),
      });
    } finally {
      // 启动录制可能打开原生保存对话框；必须等整个异步动作结束后再恢复，
      // 否则焦点会在文件选择器关闭时重新落回工具栏按钮。
      restoreTerminalFocus(sessionId);
    }
  }

  const quickActions: Record<string, () => void | Promise<void>> = {
    "quick-search": openTerminalSearch,
    "quick-run-script": openScriptRunPicker,
    "quick-recording": toggleActiveSessionRecording,
    "quick-redetect-baud": redetectActiveSerialBaud,
  };

  function handleWorkspaceTabbarAction(actionId: string) {
    if (!isShellTab.value) return;
    if (PANEL_VIEW_BY_ACTION[actionId]) {
      toggleRightSidebarView(PANEL_VIEW_BY_ACTION[actionId]);
      return;
    }
    return quickActions[actionId]?.();
  }

  return {
    handleWorkspaceSplitLayout,
    handleWorkspaceTabbarAction,
    navItems,
    onConnectionCreated,
    onConnectTo,
    rightSidebarOpen,
    rightSidebarView,
    rightSidebarWidth,
    tabbarSideButtons,
    toggleActiveSessionRecording,
  };
}
