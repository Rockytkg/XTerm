<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ClipboardPaste, Keyboard, Maximize } from "@lucide/vue";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import AppTooltip from "./AppTooltip.vue";
import { modalStack } from "../composables/modalStack.js";
import { useRemoteDesktopPane } from "../composables/useRemoteDesktopPane";
import { useSessionInputFocus } from "../composables/useSessionInputFocus.js";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { createLogger } from "../utils/logger";
import { attachRemoteKeyRelease } from "../utils/remoteKeyRelease.js";
import { createWheelAccumulator } from "../utils/wheelAccumulator";

// noVNC 内部以 50px（WHEEL_STEP）为一步且每步直接清零余量，快速滚动丢量、反向
// 滚动余量互相抵消，表现为滚不动/抖动。这里在捕获阶段拦截垂直滚轮，归一化累积
// （见 utils/wheelAccumulator）后向 RFB canvas 派发合成脉冲，并阻止事件到达
// noVNC 自身的 wheel 监听以免重复。阈值一行 ≈ 一个滚轮刻度（3 line），
// 行高 19px 与 noVNC 的 WHEEL_LINE_HEIGHT 一致。
const NOVNC_WHEEL_STEP_PX = 50; // noVNC 的 WHEEL_STEP，保证每个合成脉冲恰好一步

const props = defineProps({
  activeConnection: { type: Object, default: null },
  connectionState: {
    type: Object,
    default: () => ({ status: "idle", phase: null, error: null }),
  },
  foreground: { type: Boolean, default: true },
  frontendSessionId: { type: String, default: "" },
  vncBridge: { type: Object, default: null },
});

const emit = defineEmits(["retryConnection"]);

const { t } = useI18n();
const workspace = useWorkspaceStore();
const logger = createLogger("frontend.terminal.vnc");

const desktopMount = ref(null);
const desktopName = ref("");
const rfbConnected = ref(false);
// 密码等凭证由用户在弹层里输入，绝不从后端凭证库读取（passthrough 模式下
// noVNC 自己应答服务器认证挑战）。
const credentialsPrompt = ref(null);
const credentialUsername = ref("");
const credentialUsernameInput = ref(null);
const credentialPasswordInput = ref(null);
const overlayCard = ref(null);
// RFB 实例侧的错误（securityfailure / 非干净断开），与后端 connectionState 互补。
const rfbError = ref("");

let rfb = null;
let rfbLoadPromise = null;
let pendingRfbCredentials = null;
let requestedCredentialTypes = ["password"];
let disposed = false;
let keyReleaseHandle = null;

const wheelAccumulator = createWheelAccumulator({
  send: (direction, event) => dispatchWheelPulse(event, direction),
  getPageHeightPx: () => desktopMount.value?.clientHeight || 600,
});

function dispatchWheelPulse(event, direction) {
  const canvas = desktopMount.value?.querySelector("canvas");
  if (!canvas) return false;
  // noVNC 没有公开的滚轮输入 API（只有 sendKey/clipboardPasteFrom 等），
  // 只能向 canvas 派发合成 WheelEvent；deltaY 取 ±WHEEL_STEP 使其恰好触发一次
  // RFB 滚轮步进。isTrusted=false 的合成事件会被 handleDesktopWheel 跳过，不会递归。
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

function handleDesktopWheel(event) {
  if (!event.isTrusted || props.foreground === false) return;
  if (!rfb || !rfbConnected.value || rfb.viewOnly) return;
  // 横向滚动仍交给 noVNC 自己处理。
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  event.stopPropagation();
  wheelAccumulator.feed(event);
}

const scaleMode = computed(() => props.activeConnection?.vncScaleMode || "fit");
const clipboardSyncEnabled = computed(() => props.activeConnection?.vncClipboardSync !== false);

// 浮层、缩放、全屏、剪贴板等协议无关壳层逻辑收敛于共享 composable；
// passwordInput 仅服务 passthrough 模式的会话内凭证请求。
const {
  passwordInput,
  connectionStatus,
  watchBridge,
  endpointLabel,
  overlayKind,
  overlayTitle,
  overlayDescription,
  overlayNeedsPassword,
  handleOverlaySubmit,
  scaleModeLabel,
  scaleModeIcon,
  cycleScaleMode: cycleScaleModeBase,
  toggleFullscreen: toggleFullscreenBase,
  sendLocalClipboard: sendLocalClipboardBase,
} = useRemoteDesktopPane({
  protocol: "vnc",
  props,
  emit,
  logger,
  connected: rfbConnected,
  sessionError: rfbError,
  credentialsPrompt,
  scaleMode,
  getCurrentScaleMode: () => {
    if (!rfb) return "";
    return rfb.scaleViewport ? "fit" : rfb.clipViewport ? "clip" : "none";
  },
  onScaleModeChange: (mode) => {
    if (rfb) applyScaleMode(rfb, mode);
  },
  fullscreenTarget: desktopMount,
  canSendClipboard: () =>
    Boolean(rfb) && rfbConnected.value && !rfb.viewOnly && clipboardSyncEnabled.value,
  sendClipboardText: (text) => rfb?.clipboardPasteFrom(text),
  onCredentialsSubmit: submitCredentials,
});

const focusDesktop = useSessionInputFocus({
  getElement: () => desktopMount.value?.querySelector("canvas") || desktopMount.value,
  focusElement: () => rfb?.focus({ preventScroll: true }),
  isForeground: () => props.foreground !== false,
  isBlocked: () => Boolean(overlayKind.value),
  isConnected: () => rfbConnected.value,
  onWindowBlur: () => releaseRemoteInputs({ synthesizeKeys: false }),
  sessionId: () => props.frontendSessionId,
});

function releaseRemoteInputs(options) {
  keyReleaseHandle?.releaseInputs(options);
}

// 切标签、切 SFTP、弹窗或凭证浮层打开时清掉远端可能按住的键与鼠标键，并松开画布焦点。
watch(
  [() => props.foreground !== false, () => modalStack.active.value, overlayKind],
  ([foreground, modal, overlay]) => {
    if (foreground && modal === null && !overlay) return;
    releaseRemoteInputs();
    const mount = desktopMount.value;
    const canvas = mount?.querySelector("canvas");
    if (canvas && mount.ownerDocument?.activeElement === canvas) rfb?.blur();
  },
);

watch(overlayKind, (kind, previousKind) => {
  if (kind || !previousKind) return;
  nextTick(() => focusDesktop({ recover: false }));
});

watch(
  () => (overlayKind.value === "credentials" ? credentialsPrompt.value?.types?.join(",") : null),
  async (promptKey) => {
    if (!promptKey) return;
    await nextTick();
    if (overlayKind.value !== "credentials") return;
    const doc = desktopMount.value?.ownerDocument;
    const active = doc?.activeElement;
    if (active && active !== doc.body && overlayCard.value?.contains(active)) return;
    // 用户名为空或未被要求时不能跳到密码框，否则用户输入的用户名会填进密码。
    const input = credentialUsernameInput.value || credentialPasswordInput.value;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select?.();
  },
  { immediate: true, flush: "post" },
);

function refocusDesktopSoon() {
  nextTick(() => focusDesktop({ recover: false }));
}

function handleCycleScaleMode() {
  cycleScaleModeBase();
  refocusDesktopSoon();
}

function handleToggleFullscreen() {
  toggleFullscreenBase();
  refocusDesktopSoon();
}

async function sendLocalClipboard() {
  await sendLocalClipboardBase();
  if (props.foreground !== false && !overlayKind.value) refocusDesktopSoon();
}

async function loadRfbClass() {
  if (!rfbLoadPromise) {
    rfbLoadPromise = import("@novnc/novnc").then((module) => module.default);
  }
  return rfbLoadPromise;
}

function applyScaleMode(instance, mode) {
  instance.scaleViewport = mode === "fit";
  instance.clipViewport = mode === "clip";
}

function applyLiveOptions(instance) {
  const connection = props.activeConnection || {};
  instance.viewOnly = connection.vncViewOnly === true;
  instance.qualityLevel = Number(connection.vncQuality ?? 6);
  instance.compressionLevel = Number(connection.vncCompression ?? 2);
  instance.resizeSession = connection.vncResizeSession === true;
  applyScaleMode(instance, scaleMode.value);
}

function clearDesktopMount() {
  // RFB 只在构造时向 target 追加 screen/canvas，disconnect 不会移除；
  // 不清理会在重连时叠加多个画布。
  const mount = desktopMount.value;
  if (mount) mount.replaceChildren();
}

function destroyRfb() {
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

async function mountRfb() {
  const url = props.vncBridge?.url || "";
  if (disposed || !url || !desktopMount.value || rfb) return;
  let RFB;
  try {
    RFB = await loadRfbClass();
  } catch (error) {
    logger.error("rfb.module_load.failed", error);
    rfbError.value = String(error);
    return;
  }
  // 等待模块期间状态可能已经变化（断线/重连），重新校验再建实例。
  if (disposed || rfb || connectionStatus.value !== "connected" || props.vncBridge?.url !== url)
    return;
  if (!desktopMount.value) return;
  clearDesktopMount();

  let instance;
  const credentials = pendingRfbCredentials || {};
  pendingRfbCredentials = null;
  try {
    instance = new RFB(desktopMount.value, url, {
      credentials,
      shared: props.activeConnection?.vncShared !== false,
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
    // 透传模式下 RFB connect 才代表认证成功；回报 store 触发"保存密码"询问
    // （store 内部会校验确为透传会话，终止模式在 open 时已询问过）。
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
    if (props.activeConnection?.vncClipboardSync === false) return;
    const text = event.detail?.text;
    if (!text) return;
    writeText(text).catch((error) => logger.warn("clipboard.write.failed", error));
  });
  instance.addEventListener("disconnect", (event) => {
    if (disposed || rfb !== instance) return;
    const wasConnected = rfbConnected.value;
    rfb = null;
    destroyRfb();
    // 后端桥在 TCP 断开时会同步把 connectionState 置为 closed；这里只补充
    // WebSocket 自身异常断开（后端仍认为 connected）的情况。
    if (!event.detail?.clean && wasConnected && connectionStatus.value === "connected") {
      rfbError.value = t("vncDesktop.disconnectedUnexpectedly");
    }
  });
}

function retryWithRfbCredentials(input) {
  pendingRfbCredentials = { username: input.username, password: input.password };
  rfbError.value = "";
  emit("retryConnection", { vncPassword: input.password });
}

function submitCredentials() {
  if (!rfb || !credentialsPrompt.value) return;
  const types = credentialsPrompt.value.types;
  const credentials = {};
  if (types.includes("username")) credentials.username = credentialUsername.value;
  if (types.includes("password")) credentials.password = passwordInput.value;
  credentialsPrompt.value = null;
  passwordInput.value = "";
  try {
    rfb.sendCredentials(credentials);
    if (!overlayKind.value) refocusDesktopSoon();
  } catch (error) {
    logger.warn("rfb.send_credentials.failed", error);
    rfbError.value = String(error);
  }
}

function sendCtrlAltDel() {
  if (!rfb || !rfbConnected.value || props.foreground === false) return;
  rfb.sendCtrlAltDel();
  refocusDesktopSoon();
}

watchBridge(() => props.vncBridge?.url, mountRfb, destroyRfb);

watch(
  () => [
    props.activeConnection?.vncViewOnly,
    props.activeConnection?.vncQuality,
    props.activeConnection?.vncCompression,
    props.activeConnection?.vncResizeSession,
  ],
  () => {
    if (rfb) applyLiveOptions(rfb);
  },
);

onMounted(mountRfb);

onMounted(() => {
  if (!desktopMount.value) return;
  keyReleaseHandle = attachRemoteKeyRelease({
    container: desktopMount.value,
    getCanvas: () => desktopMount.value?.querySelector("canvas"),
  });
});

onBeforeUnmount(() => {
  disposed = true;
  pendingRfbCredentials = null;
  keyReleaseHandle?.releaseInputs();
  keyReleaseHandle?.detach();
  keyReleaseHandle = null;
  destroyRfb();
});
</script>

<template>
  <article class="vnc-workspace flex flex-1 flex-col overflow-hidden">
    <div
      v-show="rfbConnected"
      class="vnc-toolbar"
    >
      <AppTooltip
        overflow-only
        :content="desktopName || endpointLabel || ''"
        side="top"
      >
        <span
          class="vnc-toolbar-title"
        >{{
          desktopName || endpointLabel
        }}</span>
      </AppTooltip>
      <div class="vnc-toolbar-actions">
        <AppTooltip
          :content="t('vncDesktop.ctrlAltDel')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('vncDesktop.ctrlAltDel')"
            @click="sendCtrlAltDel"
          >
            <Keyboard
              :size="15"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          v-if="clipboardSyncEnabled"
          :content="t('vncDesktop.sendClipboard')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('vncDesktop.sendClipboard')"
            @click="sendLocalClipboard"
          >
            <ClipboardPaste
              :size="15"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('vncDesktop.scaleMode', { mode: scaleModeLabel })"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('vncDesktop.scaleMode', { mode: scaleModeLabel })"
            @click="handleCycleScaleMode"
          >
            <component
              :is="scaleModeIcon"
              :size="15"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('vncDesktop.fullscreen')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('vncDesktop.fullscreen')"
            @click="handleToggleFullscreen"
          >
            <Maximize
              :size="15"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
      </div>
    </div>

    <section class="vnc-surface min-h-0 flex-1 overflow-hidden">
      <div
        ref="desktopMount"
        class="vnc-desktop-mount ui-fill-block ui-fill-inline"
        data-session-input="vnc"
        :data-frontend-session-id="props.frontendSessionId"
        @wheel.capture="handleDesktopWheel"
      />

      <div
        v-if="overlayKind"
        class="vnc-overlay"
      >
        <form
          ref="overlayCard"
          class="vnc-overlay-card"
          role="dialog"
          :aria-label="overlayTitle"
          @submit.prevent="handleOverlaySubmit"
        >
          <span
            v-if="overlayKind === 'connecting'"
            class="vnc-spinner"
          />
          <h3 class="vnc-overlay-title">
            {{ overlayTitle }}
          </h3>
          <p
            v-if="overlayDescription"
            class="vnc-overlay-desc"
          >
            {{ overlayDescription }}
          </p>
          <input
            v-if="overlayKind === 'credentials' && credentialsPrompt.types.includes('username')"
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
          <button
            v-if="overlayKind !== 'connecting'"
            type="submit"
            class="ui-button-primary"
          >
            {{ overlayKind === "credentials" ? t("actions.connect") : t("actions.reconnect") }}
          </button>
        </form>
      </div>
    </section>
  </article>
</template>

<style lang="scss" scoped>
.vnc-workspace {
  position: relative;
  background: var(--bg-primary, #111);
}

.vnc-surface {
  position: relative;
}

.vnc-desktop-mount {
  position: absolute;
  inset: 0;

  // noVNC 用内联 data-URL/none 接管光标；全屏下自定义光标可能不再绘制，
  // 恢复系统箭头，退出全屏后仍由 noVNC 显示远端光标形状。
  &:fullscreen :deep(canvas) {
    cursor: default !important;
  }
}

.vnc-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-secondary, transparent);
  flex-shrink: 0;
}

.vnc-toolbar-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.vnc-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.vnc-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in oklch, var(--bg-primary, #111) 72%, transparent);
  z-index: 10;
}

.vnc-overlay-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(340px, 80%);
  padding: 20px;
  border: 1px solid var(--border-light);
  border-radius: 10px;
  background: var(--bg-secondary, #1c1c1c);
  box-shadow: 0 8px 28px rgb(0 0 0 / 35%);
}

.vnc-overlay-title {
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
  text-align: center;
}

.vnc-overlay-desc {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--text-tertiary);
  text-align: center;
  word-break: break-all;
}

.vnc-spinner {
  align-self: center;
  width: 22px;
  height: 22px;
  border: 2px solid var(--border-light);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: motion-spin var(--motion-duration-spin) linear infinite;
}
</style>
