<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { NoVncCredentials, NoVncRfb, NoVncRfbConstructor } from "@novnc/novnc";
import RemoteDesktopToolbar from "./RemoteDesktopToolbar.vue";
import RemoteDesktopOverlay from "./RemoteDesktopOverlay.vue";
import { useRemoteDesktopPane } from "../composables/useRemoteDesktopPane.ts";
import type {
  RemoteDesktopConnectionState,
  ScaleMode,
} from "../composables/useRemoteDesktopPane.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { createLogger } from "../utils/logger.ts";
import { attachRemoteKeyRelease } from "../utils/remoteKeyRelease.ts";
import { createWheelAccumulator } from "../utils/wheelAccumulator.ts";

// noVNC 内部以 50px（WHEEL_STEP）为一步且每步直接清零余量，快速滚动丢量、反向
// 滚动余量互相抵消；合成事件 isTrusted=false，会被共享 wheel handler 跳过以免递归。
const NOVNC_WHEEL_STEP_PX = 50;

interface VncConnectionProfile {
  host?: string;
  name?: string;
  port?: string | number;
  vncScaleMode?: ScaleMode;
  vncClipboardSync?: boolean;
  vncViewOnly?: boolean;
  vncQuality?: number | string;
  vncCompression?: number | string;
  vncResizeSession?: boolean;
  vncShared?: boolean;
}

interface VncBridge {
  url?: string;
  desktopName?: string | null;
}

interface KeyReleaseHandle {
  release: () => void;
  stop: () => void;
}

interface WheelAccumulatorHandle {
  feed: (event: WheelEvent) => void;
  reset: () => void;
}

const props = withDefaults(
  defineProps<{
    activeConnection?: unknown;
    connectionState?: RemoteDesktopConnectionState | null;
    foreground?: boolean;
    frontendSessionId?: string;
    vncBridge?: VncBridge | null;
  }>(),
  {
    activeConnection: () => ({}),
    connectionState: () => ({ status: "idle", phase: null, error: null }),
    foreground: true,
    frontendSessionId: "",
    vncBridge: null,
  },
);

const emit = defineEmits<{
  retryConnection: [options?: Record<string, unknown>];
}>();

const { t } = useI18n();
const workspace = useWorkspaceStore();
const logger = createLogger("frontend.terminal.vnc");

const desktopMount = ref<HTMLElement | null>(null);
const desktopName = ref("");
const rfbConnected = ref(false);
// 凭证只从会话内弹层读取，绝不从后端凭证库读取。
const credentialsPrompt = ref<{ types: string[] } | null>(null);
const credentialUsername = ref("");
const credentialUsernameInput = ref<HTMLInputElement | null>(null);
const credentialPasswordInput = ref<HTMLInputElement | null>(null);
// RFB 实例侧的错误与后端 connectionState 互补。
const rfbError = ref("");

let rfb: NoVncRfb | null = null;
let rfbLoadPromise: Promise<NoVncRfbConstructor> | null = null;
let pendingRfbCredentials: NoVncCredentials | null = null;
let requestedCredentialTypes: string[] = ["password"];
let disposed = false;
let keyRelease: KeyReleaseHandle | null = null;

const wheelOptions = {
  send: (direction: number, event: WheelEvent) => dispatchWheelPulse(event, direction),
  getPageHeightPx: () => desktopMount.value?.clientHeight || 600,
};
const createDesktopWheelAccumulator = createWheelAccumulator as unknown as (options: {
  send: (direction: number, event: WheelEvent) => unknown;
  getPageHeightPx: () => number;
}) => WheelAccumulatorHandle;
const wheelAccumulator = createDesktopWheelAccumulator(wheelOptions);

function dispatchWheelPulse(event: WheelEvent, direction: number): boolean {
  const canvas = desktopMount.value?.querySelector("canvas");
  if (!canvas) return false;
  canvas.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: direction * NOVNC_WHEEL_STEP_PX,
      deltaMode: 0,
      clientX: event.clientX,
      clientY: event.clientY,
      buttons: event.buttons,
      bubbles: true,
      cancelable: true,
    }),
  );
  return true;
}

const activeConnectionProfile = computed(
  () => (props.activeConnection ?? null) as VncConnectionProfile | null,
);
const scaleMode = computed<ScaleMode>(() => activeConnectionProfile.value?.vncScaleMode || "fit");
const clipboardSyncEnabled = computed(
  () => activeConnectionProfile.value?.vncClipboardSync !== false,
);

const {
  passwordInput,
  watchBridge,
  connectionStatus,
  endpointLabel,
  overlayKind,
  overlayTitle,
  overlayDescription,
  overlayNeedsPassword,
  handleOverlaySubmit,
  scaleModeLabel,
  scaleModeIcon,
  cycleScaleMode,
  toggleFullscreen,
  sendLocalClipboard,
  writeRemoteClipboard,
  sendCtrlAltDel,
  handleDesktopWheel,
  markUnexpectedDisconnect,
  focusDesktop,
} = useRemoteDesktopPane({
  protocol: "vnc",
  state: {
    connectionState: computed(() => props.connectionState),
    foreground: computed(() => props.foreground),
    frontendSessionId: computed(() => props.frontendSessionId),
    connectionInfo: activeConnectionProfile,
    connected: rfbConnected,
    sessionError: rfbError,
    credentialsPrompt,
  },
  scale: {
    mode: scaleMode,
    getCurrentMode: () => {
      if (!rfb) return "";
      return rfb.scaleViewport ? "fit" : rfb.clipViewport ? "clip" : "none";
    },
    onModeChange: (mode) => {
      if (rfb) applyScaleMode(rfb, mode);
    },
    fullscreenTarget: desktopMount,
  },
  clipboard: {
    canSendLocal: () =>
      Boolean(rfb) && rfbConnected.value && !rfb?.viewOnly && clipboardSyncEnabled.value,
    sendLocalText: (text) => {
      rfb?.clipboardPasteFrom(text);
    },
    canWriteRemote: () => clipboardSyncEnabled.value,
    writeRemoteText: (text) => writeText(text),
  },
  input: {
    getElement: () => desktopMount.value?.querySelector("canvas") || null,
    onRelease: () => keyRelease?.release(),
  },
  wheel: {
    accumulator: wheelAccumulator,
    isTrustedOnly: true,
    stopPropagation: true,
    canScroll: () => (rfb ? !rfb.viewOnly : false),
  },
  ctrlAltDel: {
    send: () => {
      rfb?.sendCtrlAltDel();
    },
    canSend: () => Boolean(rfb),
  },
  logger,
  onRetryConnection: (retryOptions) => emit("retryConnection", retryOptions),
  onCredentialsSubmit: submitCredentials,
});

const overlaySubmitLabel = computed(() =>
  overlayKind.value === "credentials" ? t("actions.connect") : t("actions.reconnect"),
);

// 浮层已聚焦其它输入框时不抢占，否则聚焦首个可用输入框。
watch(
  () => (overlayKind.value === "credentials" ? credentialsPrompt.value?.types : null),
  (types) => {
    if (!types) return;
    const doc = desktopMount.value?.ownerDocument;
    const active = doc?.activeElement;
    if (active && active !== doc.body && active.closest(".remote-desktop-overlay-card")) return;
    const input = credentialUsernameInput.value || credentialPasswordInput.value;
    input?.focus({ preventScroll: true });
    input?.select?.();
  },
  { immediate: true, flush: "post" },
);

async function loadRfbClass(): Promise<NoVncRfbConstructor> {
  if (!rfbLoadPromise) {
    rfbLoadPromise = import("@novnc/novnc").then((module) => module.default);
  }
  return rfbLoadPromise;
}

function applyScaleMode(instance: NoVncRfb, mode: ScaleMode): void {
  instance.scaleViewport = mode === "fit";
  instance.clipViewport = mode === "clip";
}

function applyLiveOptions(instance: NoVncRfb): void {
  const connection = activeConnectionProfile.value;
  instance.viewOnly = connection?.vncViewOnly === true;
  instance.qualityLevel = Number(connection?.vncQuality ?? 6);
  instance.compressionLevel = Number(connection?.vncCompression ?? 2);
  instance.resizeSession = connection?.vncResizeSession === true;
  applyScaleMode(instance, scaleMode.value);
}

function clearDesktopMount(): void {
  // RFB disconnect 不移除内部 canvas，重连前必须清理以免叠加多个画布。
  desktopMount.value?.replaceChildren();
}

function destroyRfb(): void {
  const instance = rfb;
  rfb = null;
  rfbConnected.value = false;
  wheelAccumulator.reset();
  credentialsPrompt.value = null;
  credentialUsername.value = "";
  passwordInput.value = "";
  if (instance) {
    try {
      instance.disconnect();
    } catch (error) {
      logger.warn("rfb.disconnect.failed", error);
    }
  }
  clearDesktopMount();
}

async function mountRfb(): Promise<void> {
  const url = props.vncBridge?.url || "";
  if (disposed || !url || !desktopMount.value || rfb) return;
  let RFB: NoVncRfbConstructor;
  try {
    RFB = await loadRfbClass();
  } catch (error) {
    logger.error("rfb.module_load.failed", error);
    rfbError.value = String(error);
    return;
  }
  // 模块加载期间可能已断线或换桥，重新校验后再建实例。
  if (disposed || rfb || connectionStatus.value !== "connected" || props.vncBridge?.url !== url) return;
  if (!desktopMount.value) return;
  clearDesktopMount();

  let instance: NoVncRfb;
  const credentials = pendingRfbCredentials || {};
  pendingRfbCredentials = null;
  try {
    instance = new RFB(desktopMount.value, url, {
      credentials,
      shared: activeConnectionProfile.value?.vncShared !== false,
    });
  } catch (error) {
    logger.error("rfb.create.failed", error);
    rfbError.value = String(error);
    return;
  }
  rfb = instance;
  desktopName.value = props.vncBridge?.desktopName || "";
  rfbError.value = "";
  applyLiveOptions(instance);

  instance.addEventListener("connect", () => {
    if (disposed || rfb !== instance) return;
    rfbConnected.value = true;
    // 透传模式下 RFB connect 才代表认证成功。
    workspace.notifyVncAuthenticated(props.frontendSessionId);
  });
  instance.addEventListener("desktopname", (event) => {
    if (disposed || rfb !== instance) return;
    desktopName.value = event.detail?.name || "";
  });
  instance.addEventListener("credentialsrequired", (event) => {
    if (disposed || rfb !== instance) return;
    requestedCredentialTypes = event.detail?.types || ["password"];
    credentialUsername.value = "";
    passwordInput.value = "";
    credentialsPrompt.value = { types: requestedCredentialTypes };
  });
  instance.addEventListener("securityfailure", (event) => {
    if (disposed || rfb !== instance) return;
    const reason = event.detail?.reason || t("connectionErrors.vnc_auth_failed");
    rfbError.value = "";
    const prompted = workspace.requestCredentialPrompt(
      props.frontendSessionId,
      { code: "vnc_auth_failed", detail: reason, args: { detail: reason } },
      {
        usernameRequired: requestedCredentialTypes.includes("username"),
        onAnswer: retryWithRfbCredentials,
      },
    );
    if (!prompted) rfbError.value = reason;
  });
  instance.addEventListener("clipboard", (event) => {
    if (disposed || rfb !== instance) return;
    const text = event.detail?.text;
    if (text) void writeRemoteClipboard(text);
  });
  instance.addEventListener("disconnect", (event) => {
    if (disposed || rfb !== instance) return;
    const wasConnected = rfbConnected.value;
    rfb = null;
    destroyRfb();
    markUnexpectedDisconnect(event.detail?.clean, wasConnected);
  });
}

function retryWithRfbCredentials(input: { username?: string; password: string }): void {
  pendingRfbCredentials = { username: input.username, password: input.password };
  rfbError.value = "";
  emit("retryConnection", { vncPassword: input.password });
}

function submitCredentials(): void {
  if (!rfb || !credentialsPrompt.value) return;
  const types = credentialsPrompt.value.types;
  const credentials: NoVncCredentials = {};
  if (types.includes("username")) credentials.username = credentialUsername.value;
  if (types.includes("password")) credentials.password = passwordInput.value;
  credentialsPrompt.value = null;
  passwordInput.value = "";
  try {
    rfb.sendCredentials(credentials);
    focusDesktop();
  } catch (error) {
    logger.warn("rfb.send_credentials.failed", error);
    rfbError.value = String(error);
  }
}

watchBridge(
  () => props.vncBridge?.url,
  mountRfb,
  destroyRfb,
);

watch(
  () => [
    activeConnectionProfile.value?.vncViewOnly,
    activeConnectionProfile.value?.vncQuality,
    activeConnectionProfile.value?.vncCompression,
    activeConnectionProfile.value?.vncResizeSession,
  ],
  () => {
    if (rfb) applyLiveOptions(rfb);
  },
);

onMounted(mountRfb);

onMounted(() => {
  if (desktopMount.value) {
    keyRelease = attachRemoteKeyRelease(desktopMount.value, () =>
      desktopMount.value?.querySelector("canvas"),
    );
  }
});

onBeforeUnmount(() => {
  disposed = true;
  pendingRfbCredentials = null;
  keyRelease?.stop();
  keyRelease = null;
  destroyRfb();
});
</script>

<template>
  <article class="remote-desktop-workspace flex flex-1 flex-col overflow-hidden">
    <RemoteDesktopToolbar
      v-show="rfbConnected"
      :title="desktopName || endpointLabel"
      :scale-mode-label="scaleModeLabel"
      :scale-mode-icon="scaleModeIcon"
      :ctrl-alt-del-label="t('vncDesktop.ctrlAltDel')"
      :send-clipboard-label="t('vncDesktop.sendClipboard')"
      :scale-mode-tooltip="t('vncDesktop.scaleMode', { mode: scaleModeLabel })"
      :fullscreen-label="t('vncDesktop.fullscreen')"
      :show-clipboard="clipboardSyncEnabled"
      @ctrl-alt-del="sendCtrlAltDel"
      @send-clipboard="sendLocalClipboard"
      @cycle-scale-mode="cycleScaleMode"
      @toggle-fullscreen="toggleFullscreen"
    />

    <section class="remote-desktop-surface min-h-0 flex-1 overflow-hidden">
      <div
        ref="desktopMount"
        class="remote-desktop-mount ui-fill-block ui-fill-inline"
        data-session-input
        @wheel.capture="handleDesktopWheel"
      />

      <RemoteDesktopOverlay
        v-if="overlayKind"
        :title="overlayTitle"
        :description="overlayDescription"
        :pending="overlayKind === 'connecting'"
        :submit-label="overlaySubmitLabel"
        @submit="handleOverlaySubmit"
      >
        <input
          v-if="overlayKind === 'credentials' && credentialsPrompt?.types.includes('username')"
          ref="credentialUsernameInput"
          v-model="credentialUsername"
          class="ui-input ui-fill-inline"
          :placeholder="t('connectionDialog.fields.user')"
          autocomplete="off"
        >
        <input
          v-if="overlayNeedsPassword"
          ref="credentialPasswordInput"
          v-model="passwordInput"
          type="password"
          class="ui-input ui-fill-inline"
          :placeholder="t('connectionDialog.fields.password')"
          autocomplete="off"
        >
      </RemoteDesktopOverlay>
    </section>
  </article>
</template>

<style lang="scss" scoped>
.remote-desktop-mount {
  position: absolute;
  inset: 0;

  // 全屏下 noVNC 内联隐藏光标可能导致光标不绘制，恢复系统箭头。
  &:fullscreen :deep(canvas) {
    cursor: default !important;
  }
}
</style>
