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
import { scancodeForKeyEvent } from "../utils/rdpScancodeMap";
import { createDebounced, createRafThrottle, createLatestWriter } from "../utils/schedulers";
import { createWheelAccumulator } from "../utils/wheelAccumulator";
import {
  RDP_SERVER_MESSAGE,
  decodeServerMessage,
  encodeClipboardText,
  encodeKey,
  encodePointerButton,
  encodePointerMove,
  encodeResizeRequest,
  encodeWheel,
} from "../utils/rdpCodec";

const RESIZE_DEBOUNCE_MS = 300;

const props = defineProps({
  activeConnection: { type: Object, default: null },
  connectionState: {
    type: Object,
    default: () => ({ status: "idle", phase: null, error: null }),
  },
  foreground: { type: Boolean, default: true },
  frontendSessionId: { type: String, default: "" },
  rdpBridge: { type: Object, default: null },
});

const emit = defineEmits(["retryConnection"]);

const { t } = useI18n();
const { sessionRegistry } = useWorkspaceStore();
const logger = createLogger("frontend.terminal.rdp");

const desktopViewport = ref(null);
const desktopCanvas = ref(null);
const bridgeConnected = ref(false);
// 桥侧/WS 侧的错误与断开原因，与后端 connectionState 互补。
const bridgeError = ref("");
const disconnectReason = ref("");
const desktopSize = ref({ width: 0, height: 0 });
const containerSize = ref({ width: 0, height: 0 });

let ws = null;
let canvasContext = null;
let resizeObserver = null;
// 已按下未释放的按键，blur/断线时统一补 keyup，避免远端按键卡死。
const pressedKeys = new Map();
const pressedButtons = new Set();

// 指针移动按帧合并：高回报率鼠标（可达 1000Hz）不该每个 pointermove 都发一帧，
// 远端只按自己的渲染节拍消费最新位置，中间样本无价值。按键与滚轮发送前先
// flush，保证"移动 → 点击/滚轮"的先后顺序与坐标正确。
const sendPointerMove = createRafThrottle((x, y) => {
  sendFrame(encodePointerMove(x, y));
});

// 攒够一个滚轮刻度才发一次 Wheel 消息（单位"格"，正=向上）；浏览器 deltaY 向下
// 为正，桥协议向上为正，发送时取反。
const wheelAccumulator = createWheelAccumulator({
  send: (direction) => {
    sendPointerMove.flush();
    sendFrame(encodeWheel(-direction));
  },
  getPageHeightPx: () => desktopViewport.value?.clientHeight || 600,
});

function sendFrame(buffer) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(buffer);
  return true;
}

function releaseAllKeys() {
  for (const entry of pressedKeys.values()) {
    sendFrame(encodeKey(entry.scancode, false, entry.extended));
  }
  pressedKeys.clear();
}

function releaseAllInputs() {
  releaseAllKeys();
  releasePointerButtons();
}

function releasePointerButtons() {
  for (const button of pressedButtons) {
    sendFrame(encodePointerButton(button, false));
  }
  pressedButtons.clear();
}

function handleDesktopWheel(event) {
  if (!bridgeConnected.value || props.foreground === false) return;
  // 横向滚动不转发（RDP 桥协议只有垂直 Wheel）。
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  wheelAccumulator.feed(event);
}

const scaleMode = computed(() => props.activeConnection?.rdpScaleMode || "fit");

// 与接收路径（CLIPBOARD_TEXT）的门控口径一致：默认开，仅显式 false 关闭。
const clipboardStalled = ref(false);
const clipboardSyncEnabled = computed(() => props.activeConnection?.rdpClipboardSync !== false);

// 把协商后的实际分辨率回写 registry（保留 url 等字段，避免触发重连 watch），
// 侧边栏"分辨率"展示才能跟随 Display Control 动态分辨率调整。
function syncBridgeSize(width, height) {
  const bridge = props.rdpBridge;
  if (!props.frontendSessionId || !bridge) return;
  if (bridge.width === width && bridge.height === height) return;
  sessionRegistry.setSessionRdpBridge(props.frontendSessionId, { ...bridge, width, height });
}

// 浮层、缩放、全屏、剪贴板等协议无关壳层逻辑收敛于共享 composable。
const {
  connectionStatus,
  watchBridge,
  endpointLabel,
  overlayKind,
  overlayTitle,
  overlayDescription,
  handleOverlaySubmit,
  effectiveScaleMode,
  scaleModeLabel,
  scaleModeIcon,
  cycleScaleMode: cycleScaleModeBase,
  toggleFullscreen: toggleFullscreenBase,
  sendLocalClipboard: sendLocalClipboardBase,
} = useRemoteDesktopPane({
  protocol: "rdp",
  props,
  emit,
  logger,
  connected: bridgeConnected,
  sessionError: bridgeError,
  closedDescription: disconnectReason,
  scaleMode,
  getCurrentScaleMode: () => scaleMode.value,
  fullscreenTarget: desktopViewport,
  canSendClipboard: () => bridgeConnected.value && clipboardSyncEnabled.value,
  sendClipboardText: (text) => sendFrame(encodeClipboardText(text)),
});

const focusDesktop = useSessionInputFocus({
  getElement: () => desktopCanvas.value,
  focusElement: (el) => el.focus({ preventScroll: true }),
  isForeground: () => props.foreground !== false,
  isBlocked: () => Boolean(overlayKind.value),
  isConnected: () => bridgeConnected.value,
  onWindowBlur: () => releaseAllInputs(),
  sessionId: () => props.frontendSessionId,
});

// 切标签、切 SFTP、弹窗或本地浮层打开时主动释放远端按住的键鼠，避免后台残留输入。
watch(
  [() => props.foreground !== false, () => modalStack.active.value, overlayKind],
  ([foreground, modal, overlay]) => {
    if (foreground && modal === null && !overlay) return;
    releaseAllInputs();
    const canvas = desktopCanvas.value;
    if (canvas && canvas.ownerDocument?.activeElement === canvas) canvas.blur();
  },
);

watch(overlayKind, (kind, previousKind) => {
  if (kind || !previousKind) return;
  nextTick(() => focusDesktop({ recover: false }));
});

function handleCycleScaleMode() {
  cycleScaleModeBase();
  focusDesktop({ recover: false });
}

function handleToggleFullscreen() {
  toggleFullscreenBase();
  focusDesktop({ recover: false });
}

async function sendLocalClipboard() {
  await sendLocalClipboardBase();
  if (props.foreground !== false && !overlayKind.value) {
    focusDesktop({ recover: false });
  }
}

function applyDesktopSize(width, height) {
  desktopSize.value = { width, height };
  const canvas = desktopCanvas.value;
  if (!canvas) return;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  // canvas 尺寸赋值不会使已取得的 context 失效，只取一次；帧全不透明，省合成开销。
  if (!canvasContext) canvasContext = canvas.getContext("2d", { alpha: false });
}

function applyFrame(rects) {
  const context = canvasContext;
  if (!context) return;
  for (const rect of rects) {
    if (!rect.width || !rect.height) continue;
    context.putImageData(new ImageData(rect.pixels, rect.width, rect.height), rect.x, rect.y);
  }
}

const writeClipboard = createLatestWriter(async (text) => {
  if (!clipboardSyncEnabled.value) return;
  try {
    await writeText(text);
  } catch (error) {
    logger.warn("clipboard.write.failed", error);
  }
});

function handleServerMessage(buffer) {
  let message;
  try {
    message = decodeServerMessage(buffer);
  } catch (error) {
    logger.warn("bridge.decode.failed", error);
    return;
  }
  if (!message) return;
  switch (message.type) {
    case RDP_SERVER_MESSAGE.HELLO:
    case RDP_SERVER_MESSAGE.RESIZE:
      applyDesktopSize(message.width, message.height);
      syncBridgeSize(message.width, message.height);
      break;
    case RDP_SERVER_MESSAGE.FRAME:
      applyFrame(message.rects);
      break;
    case RDP_SERVER_MESSAGE.CLIPBOARD_STALLED:
      clipboardStalled.value = message.stalled;
      break;
    case RDP_SERVER_MESSAGE.CLIPBOARD_TEXT:
      if (clipboardSyncEnabled.value && message.text) writeClipboard(message.text);
      break;
    case RDP_SERVER_MESSAGE.DISCONNECT:
      disconnectReason.value = message.reason || "";
      destroyBridge();
      break;
    default:
      break;
  }
}

function destroyBridge() {
  releaseAllInputs();
  const socket = ws;
  ws = null;
  bridgeConnected.value = false;
  wheelAccumulator.reset();
  sendPointerMove.cancel();
  writeClipboard.cancel();
  if (socket) {
    // 销毁中不再关心 close/error 回调。
    socket.onopen = null;
    socket.onclose = null;
    socket.onerror = null;
    socket.onmessage = null;
    try {
      socket.close();
    } catch (error) {
      logger.warn("bridge.close.failed", error);
    }
  }
}

function connectBridge() {
  const url = props.rdpBridge?.url || "";
  if (!url || ws) return;
  let socket;
  try {
    socket = new WebSocket(url, "binary");
  } catch (error) {
    logger.error("bridge.create.failed", error);
    bridgeError.value = String(error);
    return;
  }
  bridgeError.value = "";
  clipboardStalled.value = false;
  ws = socket;
  socket.binaryType = "arraybuffer";
  disconnectReason.value = "";
  if (props.rdpBridge?.width && props.rdpBridge?.height) {
    applyDesktopSize(props.rdpBridge.width, props.rdpBridge.height);
  }

  socket.onopen = () => {
    bridgeConnected.value = true;
    scheduleResizeRequest();
  };
  socket.onmessage = (event) => {
    if (typeof event.data === "string") return;
    handleServerMessage(event.data);
  };
  socket.onerror = (event) => {
    logger.warn("bridge.socket.error", { readyState: socket.readyState, type: event?.type });
  };
  socket.onclose = (event) => {
    if (ws !== socket) return;
    const wasConnected = bridgeConnected.value;
    destroyBridge();
    // 后端桥在 RDP 断开时会同步把 connectionState 置为 closed；这里只补充
    // WebSocket 自身异常断开（后端仍认为 connected）的情况。
    if (!event.wasClean && wasConnected && connectionStatus.value === "connected") {
      bridgeError.value = t("rdpDesktop.disconnectedUnexpectedly");
    }
  };
}

function pressKey(code, pressed) {
  const entry = scancodeForKeyEvent({ code });
  if (!entry) return;
  sendFrame(encodeKey(entry.scancode, pressed, entry.extended));
}

// 远端登录界面需要 Ctrl+Alt+Del 解锁；浏览器拿不到这个组合，由工具栏合成。
function sendCtrlAltDel() {
  if (!bridgeConnected.value || props.foreground === false) return;
  for (const code of ["ControlLeft", "AltLeft", "Delete"]) pressKey(code, true);
  for (const code of ["Delete", "AltLeft", "ControlLeft"]) pressKey(code, false);
  focusDesktop({ recover: false });
}

// fit 模式按容器等比缩放画布（CSS 尺寸缩放，像素仍由桥帧填充）。
const fitScale = computed(() => {
  const { width, height } = desktopSize.value;
  const { width: containerWidth, height: containerHeight } = containerSize.value;
  if (!width || !height || !containerWidth || !containerHeight) return 1;
  return Math.min(containerWidth / width, containerHeight / height);
});

const canvasStyle = computed(() => {
  if (effectiveScaleMode.value !== "fit") return {};
  const { width, height } = desktopSize.value;
  if (!width || !height) return {};
  return {
    width: `${Math.max(1, Math.round(width * fitScale.value))}px`,
    height: `${Math.max(1, Math.round(height * fitScale.value))}px`,
  };
});

// 画布显示尺寸（fit 下被 CSS 缩放）换算回桌面像素坐标。
function desktopPointFromEvent(event) {
  const canvas = desktopCanvas.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = Math.round(((event.clientX - rect.left) * canvas.width) / rect.width);
  const y = Math.round(((event.clientY - rect.top) * canvas.height) / rect.height);
  return {
    x: Math.min(Math.max(x, 0), canvas.width - 1),
    y: Math.min(Math.max(y, 0), canvas.height - 1),
  };
}

function handlePointerMove(event) {
  if (!bridgeConnected.value || props.foreground === false) return;
  const point = desktopPointFromEvent(event);
  if (!point) return;
  sendPointerMove(point.x, point.y);
}

const RDP_BUTTON_BY_POINTER = { 0: 0, 1: 2, 2: 1 };

function handlePointerButton(event, pressed) {
  if (!bridgeConnected.value || props.foreground === false) return;
  const button = RDP_BUTTON_BY_POINTER[event.button];
  if (button === undefined) return;
  event.preventDefault();
  if (pressed) {
    // 按下后若指针移出画布再松开，没有捕获的话 pointerup 会派发给别的元素，
    // 远端永远收不到 button release 导致按键卡死；捕获在 pointerup 后自动释放。
    try {
      event.currentTarget?.setPointerCapture(event.pointerId);
    } catch {
      // 指针已失效（如触摸点被取消）时忽略，不影响本次按下。
    }
    pressedButtons.add(button);
  } else {
    pressedButtons.delete(button);
  }
  focusDesktop({ recover: false });
  handlePointerMove(event);
  sendPointerMove.flush();
  sendFrame(encodePointerButton(button, pressed));
}

function handleKeyEvent(event, pressed) {
  const entry = scancodeForKeyEvent(event);
  const key = entry ? `${entry.extended}:${entry.scancode}` : "";
  // 本地按下表无论桥接状态都要在 keyup 清理，断线期间残留键会在下次连接后卡键。
  if (!pressed && key) pressedKeys.delete(key);
  if (!bridgeConnected.value || props.foreground === false) {
    if (entry) event.preventDefault();
    return;
  }
  if (!entry) return;
  // 已映射的键同时阻止浏览器默认动作（Ctrl+W 关窗等）和冒泡到 document 触发本地全局快捷键。
  event.preventDefault();
  event.stopPropagation();
  if (pressed) pressedKeys.set(key, entry);
  sendFrame(encodeKey(entry.scancode, pressed, entry.extended));
}

function handleCanvasBlur() {
  releaseAllInputs();
}

// guard 放在防抖回调内部（而非调度时）：断开后迟到的回调经 connected 检查与
// sendFrame 的 ws null 短路自我抵消，destroyBridge 无需再清理定时器。
const debouncedResizeRequest = createDebounced(() => {
  if (!bridgeConnected.value) return;
  if (props.activeConnection?.rdpResizeSession !== true) return;
  const viewport = desktopViewport.value;
  if (!viewport || viewport.clientWidth < 2 || viewport.clientHeight < 2) return;
  // 偶数对齐：RDP 显示通道要求宽高为 2 的倍数。
  const width = viewport.clientWidth & ~1;
  const height = viewport.clientHeight & ~1;
  const { width: currentWidth, height: currentHeight } = desktopSize.value;
  if (width === currentWidth && height === currentHeight) return;
  sendFrame(encodeResizeRequest(width, height));
}, RESIZE_DEBOUNCE_MS);

function scheduleResizeRequest() {
  debouncedResizeRequest();
}

watch(() => props.activeConnection?.rdpResizeSession, scheduleResizeRequest);

watchBridge(() => props.rdpBridge?.url, connectBridge, destroyBridge);

onMounted(() => {
  // setup 阶段的 immediate watch 可能已连桥并写入 desktopSize，彼时 canvas 尚未
  // 挂载（早退在 300×150 默认尺寸）；挂载后按已知尺寸补一次应用。
  if (desktopSize.value.width && desktopSize.value.height) {
    applyDesktopSize(desktopSize.value.width, desktopSize.value.height);
  }
  resizeObserver = new ResizeObserver(() => {
    const viewport = desktopViewport.value;
    if (!viewport) return;
    containerSize.value = { width: viewport.clientWidth, height: viewport.clientHeight };
    scheduleResizeRequest();
  });
  if (desktopViewport.value) resizeObserver.observe(desktopViewport.value);
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  destroyBridge();
});
</script>

<template>
  <article class="rdp-workspace flex flex-1 flex-col overflow-hidden">
    <div
      v-show="bridgeConnected"
      class="rdp-toolbar"
    >
      <AppTooltip
        overflow-only
        :content="endpointLabel || ''"
        side="top"
      >
        <span
          class="rdp-toolbar-title"
        >{{ endpointLabel }}</span>
      </AppTooltip>
      <div class="rdp-toolbar-actions">
        <AppTooltip
          v-if="clipboardSyncEnabled && clipboardStalled"
          :content="t('rdpDesktop.clipboardTimeout')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-button"
            @click="emit('retryConnection', {})"
          >
            {{ t("rdpDesktop.reconnectClipboard") }}
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('rdpDesktop.ctrlAltDel')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('rdpDesktop.ctrlAltDel')"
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
          :content="t('rdpDesktop.sendClipboard')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('rdpDesktop.sendClipboard')"
            @click="sendLocalClipboard"
          >
            <ClipboardPaste
              :size="15"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('rdpDesktop.scaleMode', { mode: scaleModeLabel })"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('rdpDesktop.scaleMode', { mode: scaleModeLabel })"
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
          :content="t('rdpDesktop.fullscreen')"
          side="bottom"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('rdpDesktop.fullscreen')"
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

    <section class="rdp-surface min-h-0 flex-1 overflow-hidden">
      <div
        ref="desktopViewport"
        class="rdp-viewport"
        :class="`rdp-viewport--${effectiveScaleMode}`"
        @wheel="handleDesktopWheel"
      >
        <!-- tabindex 使画布可聚焦以接收键盘输入；IME 组合输入暂不支持
             （只转发物理扫描码），中文输入需要在远端切输入法。
             v-show：连接建立前/断开后隐藏画布，避免默认 300×150 的黑块
             或断开前的最后一帧透过半透明浮层露出。 -->
        <canvas
          v-show="bridgeConnected"
          ref="desktopCanvas"
          class="rdp-canvas"
          :style="canvasStyle"
          tabindex="0"
          data-session-input="rdp"
          :data-frontend-session-id="props.frontendSessionId"
          @contextmenu.prevent
          @keydown="handleKeyEvent($event, true)"
          @keyup="handleKeyEvent($event, false)"
          @blur="handleCanvasBlur"
          @pointermove="handlePointerMove"
          @pointerdown="handlePointerButton($event, true)"
          @pointerup="handlePointerButton($event, false)"
          @pointercancel="releasePointerButtons"
          @lostpointercapture="releasePointerButtons"
        />
      </div>

      <div
        v-if="overlayKind"
        class="rdp-overlay"
      >
        <form
          class="rdp-overlay-card"
          @submit.prevent="handleOverlaySubmit"
        >
          <span
            v-if="overlayKind === 'connecting'"
            class="rdp-spinner"
          />
          <h3 class="rdp-overlay-title">
            {{ overlayTitle }}
          </h3>
          <p
            v-if="overlayDescription"
            class="rdp-overlay-desc"
          >
            {{ overlayDescription }}
          </p>
          <button
            v-if="overlayKind !== 'connecting'"
            type="submit"
            class="ui-button-primary"
          >
            {{ t("actions.reconnect") }}
          </button>
        </form>
      </div>
    </section>
  </article>
</template>

<style lang="scss" scoped>
.rdp-workspace {
  position: relative;
  background: var(--bg-primary, #111);
}

.rdp-surface {
  position: relative;
}

.rdp-viewport {
  position: absolute;
  inset: 0;

  &--fit {
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  &--none {
    overflow: auto;
  }

  &--clip {
    overflow: hidden;
  }
}

.rdp-canvas {
  display: block;
  outline: none;
  background: #000;

  &:focus-visible {
    box-shadow: inset 0 0 0 2px var(--accent);
  }
}

.rdp-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-secondary, transparent);
  flex-shrink: 0;
}

.rdp-toolbar-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.rdp-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.rdp-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in oklch, var(--bg-primary, #111) 72%, transparent);
  z-index: 10;
}

.rdp-overlay-card {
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

.rdp-overlay-title {
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-primary);
  text-align: center;
}

.rdp-overlay-desc {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--text-tertiary);
  text-align: center;
  word-break: break-all;
}

.rdp-spinner {
  align-self: center;
  width: 22px;
  height: 22px;
  border: 2px solid var(--border-light);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: motion-spin var(--motion-duration-spin) linear infinite;
}
</style>
