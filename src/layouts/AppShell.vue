<script setup lang="ts">
import { answerJump, listenForJumpPrompts } from "../services/jumpPrompts.ts";
import type { JumpPrompt } from "../services/jumpPrompts.ts";
import { computed, ref, onBeforeUnmount, onMounted } from "vue";
import type { Ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import HostKeyDialog from "../components/HostKeyDialog.vue";
import PasswordSavePromptDialog from "../components/PasswordSavePromptDialog.vue";
import ScriptPromptDialog from "../components/ScriptPromptDialog.vue";
import ScriptRunPickerDialog from "../components/ScriptRunPickerDialog.vue";
import SshCredentialPromptDialog from "../components/SshCredentialPromptDialog.vue";
import { useI18n } from "vue-i18n";
import { useWorkspaceShellController } from "../composables/useWorkspaceShellController.ts";
import type { WorkspaceShellPreferences } from "../composables/useWorkspaceShellController.ts";
import { provideWorkspaceShellContext } from "../composables/workspaceShellContext.ts";
import { openDevTools } from "../services/system.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { releaseTerminalFocus } from "../utils/focusGuards.ts";
import { connectionCan } from "../utils/connectionCapabilities.ts";
import { createShortcutRegistry, isAppShortcutAllowed } from "../utils/shortcutRegistry.ts";
import type { ShortcutEventLike } from "../utils/shortcutRegistry.ts";
import { createLogger } from "../utils/logger.ts";
import ShellPrimaryNav from "./shell/ShellPrimaryNav.vue";
import ShellStatusBar from "./shell/ShellStatusBar.vue";
import ShellTitlebar from "./shell/ShellTitlebar.vue";
import WorkspaceRouteFrame from "./shell/WorkspaceRouteFrame.vue";
import "../styles/shell-layout.scss";

interface HostKeyPromptData {
  token?: string | number;
  algorithm: string;
  fingerprint: string;
  host: string;
  port: string | number;
}


const { t } = useI18n();
const logger = createLogger("frontend.shell.app");
const route = useRoute();
const router = useRouter();
const workspace = useWorkspaceStore();
const {
  activeConnection,
  activeConnectionInfo,
  activeTab,
  hostKeyPrompt: workspaceHostKeyPrompt,
  openSessions: sessionTabs,
  passwordSavePrompt,
  preferences: rawPreferences,
  sessionRecordings,
  sshCredentialPrompt,
} = storeToRefs(workspace);
const preferences = rawPreferences as unknown as Ref<WorkspaceShellPreferences>;
const hostKeyPrompt = computed(
  () => workspaceHostKeyPrompt.value as unknown as HostKeyPromptData | null,
);

function navigate(name: string): void {
  void router.push({ name });
}

function onShellRootMousedown(event: MouseEvent): void {
  releaseTerminalFocus({
    defaultPrevented: event.defaultPrevented,
    button: event.button,
    target: event.target as Element | null,
    currentTarget: event.currentTarget as HTMLElement | null,
  });
}

const shellController = useWorkspaceShellController({
  activeConnection,
  activeConnectionInfo,
  activeTab,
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
provideWorkspaceShellContext(shellController);

const { handleWorkspaceTabbarAction, navItems, toggleActiveSessionRecording } = shellController;

const globalShortcuts = createShortcutRegistry();
globalShortcuts.register({
  id: "open-devtools",
  shortcut: () => preferences.value.openDevToolsShortcut ?? "",
  when: (event: ShortcutEventLike) =>
    isAppShortcutAllowed(event, { allowInModal: true, allowInEditable: false }),
  run: () => {
    openDevTools().catch((error) => {
      logger.error("devtools.open.failed", error);
    });
  },
});
globalShortcuts.register({
  id: "serial-redetect-baud",
  shortcut: () => preferences.value.serialRedetectBaudShortcut ?? "",
  when: (event: ShortcutEventLike) =>
    route.name === "workspace" &&
    activeTab.value === "shell" &&
    connectionCan(activeConnectionInfo.value, "serialBaudDetection") &&
    activeConnectionInfo.value?.baudRate === "auto" &&
    isAppShortcutAllowed(event),
  run: () => handleWorkspaceTabbarAction("quick-redetect-baud"),
});
globalShortcuts.register({
  id: "session-recording",
  shortcut: () => preferences.value.sessionRecordingShortcut ?? "",
  when: (event: ShortcutEventLike) =>
    route.name === "workspace" &&
    activeTab.value === "shell" &&
    !!activeConnectionInfo.value &&
    connectionCan(activeConnectionInfo.value, "shell") &&
    isAppShortcutAllowed(event),
  run: () => toggleActiveSessionRecording(),
});

const jumpQueue = ref<JumpPrompt[]>([]);
const jump = computed(() => jumpQueue.value[0]);
const activeKey = computed<HostKeyPromptData | null>(() => {
  const request = jump.value;
  if (request) return "fingerprint" in request ? request : null;
  return hostKeyPrompt.value;
});
const activeCredential = computed(() =>
  jump.value
    ? {
        connection: { ...jump.value, protocol: "ssh" },
        saveAllowed: false,
        reason: "missing" in jump.value && jump.value.missing ? "missing" : "rejected",
      }
    : (sshCredentialPrompt.value as Record<string, unknown> | null),
);

const listeners = listenForJumpPrompts(
  (prompt: JumpPrompt) => {
    jumpQueue.value.push(prompt);
  },
  (token: number) => {
    jumpQueue.value = jumpQueue.value.filter((item) => item.token !== token);
  },
);
onBeforeUnmount(() =>
  listeners.then(
    (stop: () => void) => stop(),
    () => {},
  ),
);

// 固定当前展示的请求，避免迟到的提交误答下一次跳转请求。
const responses = computed(() => {
  const request = jump.value;
  if (!request) {
    return {
      key: workspace.answerHostKeyPrompt,
      submit: workspace.answerSshCredentialPrompt,
      cancel: workspace.cancelSshCredentialPrompt,
    };
  }
  const send = (answer: Parameters<typeof answerJump>[1]) => {
    if (jump.value === request) return answerJump(request.token, answer);
  };
  return {
    key: (mode: "cancel" | "once" | "save") => send({ mode }),
    submit: (input: Parameters<typeof workspace.answerSshCredentialPrompt>[0]) =>
      send(
        input.authMethod === "key"
          ? { mode: "key", username: input.username ?? "", privateKey: input.privateKey ?? "", passphrase: input.passphrase ?? "" }
          : { mode: "password", username: input.username ?? "", password: input.password ?? "" },
      ),
    cancel: () => send({ mode: "cancel" }),
  };
});

const hostKeyTitle = computed(() => {
  const request = jump.value;
  if (!request || !("fingerprint" in request)) return undefined;
  return (
    t("connectionDialog.fields.jumpHop", {
      index: request.index,
      host: request.host,
      port: request.port,
    }) +
    " · " +
    t(request.changed ? "hostKeyPrompt.changed" : "hostKeyPrompt.title")
  );
});

onMounted(() => {
  globalShortcuts.attach(document);
});

onBeforeUnmount(() => {
  globalShortcuts.dispose();
});
</script>

<template>
  <div
    class="shell-root"
    @mousedown="onShellRootMousedown"
  >
    <ShellTitlebar />

    <div class="shell-content-row">
      <ShellPrimaryNav :nav-items="navItems" />
      <WorkspaceRouteFrame />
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
      :title="hostKeyTitle"
      @answer="responses.key"
    />

    <SshCredentialPromptDialog
      v-else-if="activeCredential"
      :key="jump?.token"
      :prompt="activeCredential"
      @cancel="responses.cancel"
      @submit="responses.submit"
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
