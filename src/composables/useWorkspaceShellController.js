import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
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
import { useToasts } from "./useToasts";
import { useWorkspaceSidebar } from "./useWorkspaceSidebar";
import { useWorkspaceUiStore } from "../stores/workspaceUiStore";
import { createLogger } from "../utils/logger";
import { connectionCan } from "../utils/connectionCapabilities";
import { openScriptRunPicker } from "../services/scripting/scriptRunPicker";
import { focusTerminal } from "../services/scripting/bridges";

const SIDEBAR_PANELS = [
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
const PANEL_VIEW_BY_ACTION = Object.fromEntries(
  SIDEBAR_PANELS.map((panel) => [panel.id, panel.view]),
);
const logger = createLogger("frontend.workspace.shell");

export function useWorkspaceShellController({
  activeConnection,
  activeConnectionInfo,
  activeTab,
  lastSerialBaudEvent,
  preferences,
  sessionRecordings,
  sessionTabs,
  connectTo,
  reconnectSerialAutoBaud,
  refreshConnectionList,
  selectTab,
  toggleSessionRecording,
  navigate,
}) {
  const { t } = useI18n();
  const { showToast, updateToast } = useToasts();
  const workspaceUi = useWorkspaceUiStore();
  const { terminalSearchOpenToken } = storeToRefs(workspaceUi);
  const isShellTab = computed(() => activeTab.value === "shell");
  const {
    handleWorkspaceSplitLayout,
    rightSidebarOpen,
    rightSidebarView,
    rightSidebarWidth,
    toggleRightSidebarView,
  } = useWorkspaceSidebar({ isShellTab, sessionTabs });

  const pendingSerialRedetect = ref(null);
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

  watch(
    () => lastSerialBaudEvent.value,
    (event) => {
      const pending = pendingSerialRedetect.value;
      if (!pending || !event || pending.connectionId !== event.connectionId) return;

      if (event.error) {
        updateToast(pending.toastId, {
          type: "error",
          title: t("notifications.serialBaudFailed"),
          message: event.error,
        });
      } else if (event.confirmed) {
        updateToast(pending.toastId, {
          type: "success",
          title: t("notifications.serialBaudSucceeded"),
          message: "",
        });
      } else {
        updateToast(pending.toastId, {
          type: "warning",
          title: t("notifications.serialBaudUnconfirmed"),
          message: t("notifications.serialBaudUnconfirmedDesc", { baud: event.baudRate }),
        });
      }
      pendingSerialRedetect.value = null;
    },
  );

  function onConnectTo(id) {
    logger.info("connection.open.requested", { connectionId: id });
    connectTo(id, { preserveActiveTab: activeTab.value === "sftp" });
    navigate("workspace");
  }

  async function onConnectionCreated({ id }) {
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
    workspaceUi.requestTerminalSearch();
  }

  function restoreTerminalFocus(sessionId) {
    // 只有原来的会话仍是当前 shell 时才恢复焦点；异步动作期间用户可能已经
    // 切换标签，此时不能把焦点从新会话抢回旧终端。
    if (!sessionId || activeConnection.value !== sessionId || activeTab.value !== "shell") {
      return false;
    }
    return focusTerminal(sessionId);
  }

  function redetectActiveSerialBaud() {
    // 已有待确认的检测：再次触发会覆盖 pending 记录，使旧 loading toast 悬挂到兜底超时。
    if (pendingSerialRedetect.value) return;
    const sessionId = activeConnectionInfo.value?.id || activeConnection.value;
    const connectionId = activeConnectionInfo.value?.connectionId || activeConnection.value;
    const started = reconnectSerialAutoBaud(connectionId);
    if (!started) {
      showToast({ type: "error", title: t("notifications.serialBaudUnavailable") });
      return;
    }

    const toastId = showToast({
      type: "loading",
      title: t("notifications.serialBaudDetecting"),
      message: t("notifications.serialBaudDetectingDesc"),
    });
    pendingSerialRedetect.value = { connectionId, toastId };

    // 状态栏按钮会抢走焦点；通知渲染和 pending 状态更新完成后，焦点最终交还
    // 给点击时捕获的终端，避免异步检测期间切换会话后误聚焦另一个终端。
    restoreTerminalFocus(sessionId);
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

  const quickActions = {
    "quick-search": openTerminalSearch,
    "quick-run-script": openScriptRunPicker,
    "quick-recording": toggleActiveSessionRecording,
    "quick-redetect-baud": redetectActiveSerialBaud,
  };

  function handleWorkspaceTabbarAction(actionId) {
    if (!isShellTab.value) return;
    if (PANEL_VIEW_BY_ACTION[actionId]) {
      toggleRightSidebarView(PANEL_VIEW_BY_ACTION[actionId]);
      return;
    }
    quickActions[actionId]?.();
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
    rightSidebarSearchToken: terminalSearchOpenToken,
    tabbarSideButtons,
    toggleActiveSessionRecording,
  };
}
