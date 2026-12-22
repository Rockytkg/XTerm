<script setup>
import { answerJump, listenForJumpPrompts } from "../services/jumpPrompts";
import { computed, ref, onBeforeUnmount, onMounted } from "vue";
import { useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import { getCurrentWindow } from "@tauri-apps/api/window";
import HostKeyDialog from "../components/HostKeyDialog.vue";
import PasswordSavePromptDialog from "../components/PasswordSavePromptDialog.vue";
import ScriptPromptDialog from "../components/ScriptPromptDialog.vue";
import ScriptRunPickerDialog from "../components/ScriptRunPickerDialog.vue";
import SshCredentialPromptDialog from "../components/SshCredentialPromptDialog.vue";
import { useI18n } from "vue-i18n";
import { useWorkspaceShellController } from "../composables/useWorkspaceShellController";
import { dismissContextMenu } from "../services/contextMenu";
import { openDevTools } from "../services/system";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { createAsyncListenerRegistry } from "../utils/asyncListeners";
import { blurActiveElement } from "../utils/focusGuards";
import { connectionCan } from "../utils/connectionCapabilities";
import { createShortcutRegistry } from "../utils/shortcutRegistry";
import { createLogger } from "../utils/logger";
import ShellPrimaryNav from "./shell/ShellPrimaryNav.vue";
import ShellStatusBar from "./shell/ShellStatusBar.vue";
import ShellTitlebar from "./shell/ShellTitlebar.vue";
import WorkspaceRouteFrame from "./shell/WorkspaceRouteFrame.vue";
import "../styles/shell-layout.scss";

const { t } = useI18n();
const logger = createLogger("frontend.shell.app");
const router = useRouter();
const workspace = useWorkspaceStore();
const {
  activeConnection,
  activeConnectionInfo,
  activeTab,
  hostKeyPrompt,
  lastSerialBaudEvent,
  openSessions: sessionTabs,
  passwordSavePrompt,
  preferences,
  sessionRecordings,
  sshCredentialPrompt,
} = storeToRefs(workspace);

function navigate(name) {
  router.push({ name });
}

const {
  handleWorkspaceSplitLayout,
  handleWorkspaceTabbarAction,
  navItems,
  onConnectionCreated,
  onConnectTo,
  rightSidebarMaxWidth,
  rightSidebarMinWidth,
  rightSidebarOpen,
  rightSidebarView,
  rightSidebarWidth,
  rightSidebarSearchToken,
  toggleActiveSessionRecording,
  tabbarSideButtons,
} = useWorkspaceShellController({
  activeConnection,
  activeConnectionInfo,
  activeTab,
  lastSerialBaudEvent,
  preferences,
  sessionRecordings,
  sessionTabs,
  connectTo: workspace.connectTo,
  reconnectSerialAutoBaud: workspace.reconnectSerialAutoBaud,
  refreshConnectionList: workspace.refreshConnectionList,
  selectTab: workspace.selectTab,
  toggleSessionRecording: workspace.toggleSessionRecording,
  navigate,
});

const globalShortcuts = createShortcutRegistry();
globalShortcuts.register({
  id: "open-devtools",
  shortcut: () => preferences.value.openDevToolsShortcut,
  run: () => {
    openDevTools().catch((error) => {
      logger.error("devtools.open.failed", error);
    });
  },
});
globalShortcuts.register({
  id: "serial-redetect-baud",
  shortcut: () => preferences.value.serialRedetectBaudShortcut,
  when: () =>
    connectionCan(activeConnectionInfo.value, "serialBaudDetection") &&
    activeConnectionInfo.value?.baudRate === "auto",
  run: () => handleWorkspaceTabbarAction("quick-redetect-baud"),
});
globalShortcuts.register({
  id: "session-recording",
  shortcut: () => preferences.value.sessionRecordingShortcut,
  when: () => !!activeConnectionInfo.value && activeTab.value === "shell",
  run: () => toggleActiveSessionRecording(),
});

const asyncListeners = createAsyncListenerRegistry();

function dismissTransientFocus() {
  // 失焦时菜单不能继续覆盖其他窗口；先关闭菜单，再清理普通焦点。
  dismissContextMenu();
  blurActiveElement({
    exclude: (element) => element.closest?.(".dialog-content, .terminal-workspace"),
  });
}

const jumpQueue = ref([]);
const jump = computed(() => jumpQueue.value[0]);
const activeKey = computed(() =>
  jump.value?.fingerprint ? jump.value : jump.value ? null : hostKeyPrompt.value,
);
const activeCredential = computed(() =>
  jump.value
    ? {
        connection: { ...jump.value, protocol: "ssh" },
        saveAllowed: false,
        reason: jump.value.missing ? "missing" : "rejected",
      }
    : sshCredentialPrompt.value,
);

const listeners = listenForJumpPrompts(
  (prompt) => jumpQueue.value.push(prompt),
  (token) => {
    jumpQueue.value = jumpQueue.value.filter((item) => item.token !== token);
  },
);
onBeforeUnmount(() => listeners.then((stop) => stop()));

// Capture the displayed request so a late submit cannot answer the next hop.
const responses = computed(() => {
  const request = jump.value;
  if (!request) {
    return {
      key: workspace.answerHostKeyPrompt,
      submit: workspace.answerSshCredentialPrompt,
      cancel: workspace.cancelSshCredentialPrompt,
    };
  }
  const send = (answer) => {
    if (jump.value === request) return answerJump(request.token, answer);
  };
  return {
    key: (mode) => send({ mode }),
    submit: (input) => send({ ...input, mode: input.authMethod }),
    cancel: () => send({ mode: "cancel" }),
  };
});

onMounted(() => {
  globalShortcuts.attach(document);
  asyncListeners.register(
    getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (!focused) dismissTransientFocus();
    }),
  );
});

onBeforeUnmount(() => {
  globalShortcuts.dispose();
  asyncListeners.dispose();
});
</script>

<template>
  <div class="shell-root">
    <ShellTitlebar />

    <div class="shell-content-row">
      <ShellPrimaryNav :nav-items="navItems" />
      <WorkspaceRouteFrame
        :handle-workspace-split-layout="handleWorkspaceSplitLayout"
        :handle-workspace-tabbar-action="handleWorkspaceTabbarAction"
        :on-connection-created="onConnectionCreated"
        :on-connect-to="onConnectTo"
        :right-sidebar-max-width="rightSidebarMaxWidth"
        :right-sidebar-min-width="rightSidebarMinWidth"
        :right-sidebar-open="rightSidebarOpen"
        :right-sidebar-search-token="rightSidebarSearchToken"
        :right-sidebar-view="rightSidebarView"
        :right-sidebar-width="rightSidebarWidth"
        :tabbar-side-buttons="tabbarSideButtons"
      />
      <div
        class="shell-right-edge"
        aria-hidden="true"
      />
    </div>

    <ShellStatusBar />

    <HostKeyDialog
      v-if="activeKey"
      :key="activeKey.token"
      :prompt="activeKey"
      :title="
        jump
          ? t('connectionDialog.fields.jumpHop', jump) +
            ' · ' +
            t(jump.changed ? 'hostKeyPrompt.changed' : 'hostKeyPrompt.title')
          : t('hostKeyPrompt.title')
      "
      :description="t('hostKeyPrompt.description', { host: activeKey.host, port: activeKey.port })"
      :algorithm-label="t('hostKeyPrompt.algorithm')"
      :fingerprint-label="t('hostKeyPrompt.fingerprint')"
      :cancel-label="t('hostKeyPrompt.cancel')"
      :once-label="t('hostKeyPrompt.once')"
      :save-label="t('hostKeyPrompt.save')"
      v-on="{ answer: responses.key }"
    />

    <SshCredentialPromptDialog
      v-else-if="activeCredential"
      :key="jump?.token"
      :prompt="activeCredential"
      v-on="{ cancel: responses.cancel, submit: responses.submit }"
    />

    <!-- 保存凭证询问永远最后弹出：host-key / 凭证输入弹窗打开时让位，待其关闭后自动浮现。 -->
    <PasswordSavePromptDialog
      v-else-if="passwordSavePrompt"
      :prompt="passwordSavePrompt"
      @save="workspace.saveConnectionCredential"
      @keep-local="workspace.keepConnectionCredentialLocal"
    />

    <ScriptPromptDialog />
    <ScriptRunPickerDialog />
  </div>
</template>
