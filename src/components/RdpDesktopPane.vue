<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import AppTooltip from "./AppTooltip.vue";
import RemoteDesktopToolbar from "./RemoteDesktopToolbar.vue";
import RemoteDesktopOverlay from "./RemoteDesktopOverlay.vue";
import { useRemoteDesktopPane } from "../composables/useRemoteDesktopPane.ts";
import type {
  RemoteDesktopConnectionState,
  ScaleMode,
} from "../composables/useRemoteDesktopPane.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { createLogger } from "../utils/logger.ts";
import { scancodeForKeyEvent } from "../utils/rdpScancodeMap.ts";
import { createDebounced, createRafThrottle, createLatestWriter } from "../utils/schedulers.ts";
import { createWheelAccumulator } from "../utils/wheelAccumulator.ts";
import {
  RDP_SERVER_MESSAGE,
  decodeServerMessage,
  encodeClipboardText,
  encodeKey,
  encodePointerButton,
  encodePointerMove,
  encodeResizeRequest,
  encodeWheel,
} from "../utils/rdpCodec.ts";

const RESIZE_DEBOUNCE_MS = 300;

interface RdpConnectionProfile {
  host?: string;
  name?: string;
  port?: string | number;
  rdpScaleMode?: ScaleMode;
  rdpClipboardSync?: boolean;
  rdpResizeSession?: boolean;
}

interface RdpBridge {
  url?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

interface ScancodeEntry {
  scancode: number;
  extended: number;
}

interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

interface ServerMessage {
  type: number;
  width?: number;
  height?: number;
  rects?: FrameRect[];
  stalled?: boolean;
  text?: string;
  reason?: string;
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
    rdpBridge?: RdpBridge | null;
  }>(),
  {
    activeConnection: () => ({}),
    connectionState: () => ({ status: "idle", phase: null, error: null }),
    foreground: true,
    frontendSessionId: "",
    rdpBridge: null,
  },
);

const emit = defineEmits<{
  retryConnection: [options?: Record<string, unknown>];
}>();

const { t } = useI18n();
const { setSessionRdpBridge } = useWorkspaceStore();
const logger = createLogger("frontend.terminal.rdp");

const desktopViewport = ref<HTMLElement | null>(null);
const desktopCanvas = ref<HTMLCanvasElement | null>(null);
const bridgeConnected = ref(false);
// 桥侧/WS 侧的错误与断开原因与后端 connectionState 互补。
const bridgeError = ref("");
const disconnectReason = ref("");
const desktopSize = ref({ width: 0, height: 0 });
const containerSize = ref({ width: 0, height: 0 });

let ws: WebSocket | null = null;
let canvasContext: CanvasRenderingContext2D | null = null;
let resizeObserver: ResizeObserver | null = null;
// 已按下未释放的键鼠，blur/断线时统一补释放，避免远端卡键。
const pressedKeys = new Map<string, ScancodeEntry>();
const pressedButtons = new Set<number>();

// 指针移动按帧合并；点击/滚轮前先 flush，保证事件顺序与坐标正确。
const sendPointerMove = createRafThrottle((x: number, y: number) => {
  sendFrame(encodePointerMove(x, y));
});

// 浏览器 deltaY 向下为正，桥协议滚轮向上为正，发送时取反。
const wheelOptions = {
  send: (direction: number) => {
    sendPointerMove.flush();
    sendFrame(encodeWheel(-direction));
  },
  getPageHeightPx: () => desktopViewport.value?.clientHeight || 600,
};
const createDesktopWheelAccumulator = createWheelAccumulator as unknown as (options: {
  send: (direction: number, event?: WheelEvent) => unknown;
  getPageHeightPx: () => number;
}) => WheelAccumulatorHandle;
const wheelAccumulator = createDesktopWheelAccumulator(wheelOptions);

function sendFrame(buffer: ArrayBuffer): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(buffer);
  return true;
}

function releaseAllKeys(): void {
  for (const entry of pressedKeys.values()) {
    sendFrame(encodeKey(entry.scancode, false, entry.extended));
  }
  pressedKeys.clear();
}

function releaseAllInputs(): void {
  releaseAllKeys();
  releasePointerButtons();
}

function releasePointerButtons(): void {
  for (const button of pressedButtons) {
    sendFrame(encodePointerButton(button, false));
  }
  pressedButtons.clear();
}

const activeConnectionProfile = computed(
  () => (props.activeConnection ?? null) as RdpConnectionProfile | null,
);
const scaleMode = computed<ScaleMode>(() => activeConnectionProfile.value?.rdpScaleMode || "fit");

// 默认开启剪贴板同步，仅显式 false 关闭，与接收路径口径一致。
const clipboardStalled = ref(false);
const clipboardSyncEnabled = computed(
  () => activeConnectionProfile.value?.rdpClipboardSync !== false,
);

const {
  watchBridge,
  endpointLabel,
  overlayKind,
  overlayTitle,
  overlayDescription,
  handleOverlaySubmit,
  effectiveScaleMode,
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
  protocol: "rdp",
  state: {
    connectionState: computed(() => props.connectionState),
    foreground: computed(() => props.foreground),
    frontendSessionId: computed(() => props.frontendSessionId),
    connectionInfo: activeConnectionProfile,
    connected: bridgeConnected,
    sessionError: bridgeError,
    closedDescription: disconnectReason,
  },
  scale: {
    mode: scaleMode,
    getCurrentMode: () => scaleMode.value,
    fullscreenTarget: desktopViewport,
  },
  clipboard: {
    canSendLocal: () => bridgeConnected.value && clipboardSyncEnabled.value,
    sendLocalText: (text) => {
      sendFrame(encodeClipboardText(text));
    },
    canWriteRemote: () => clipboardSyncEnabled.value,
    writeRemoteText: (text) => writeText(text),
  },
  input: {
    getElement: () => desktopCanvas.value,
    onRelease: releaseAllInputs,
    onWindowBlur: releaseAllInputs,
  },
  wheel: {
    accumulator: wheelAccumulator,
  },
  ctrlAltDel: {
    send: () => {
      for (const code of ["ControlLeft", "AltLeft", "Delete"]) pressKey(code, true);
      for (const code of ["Delete", "AltLeft", "ControlLeft"]) pressKey(code, false);
    },
  },
  logger,
  onRetryConnection: (retryOptions) => emit("retryConnection", retryOptions),
});

// 把协商后的实际分辨率回写 registry，供侧边栏展示动态分辨率。
function syncBridgeSize(width: number, height: number): void {
  const bridge = props.rdpBridge;
  if (!props.frontendSessionId || !bridge) return;
  if (bridge.width === width && bridge.height === height) return;
  setSessionRdpBridge(props.frontendSessionId, { ...bridge, width, height });
}

function applyDesktopSize(width: number, height: number): void {
  desktopSize.value = { width, height };
  const canvas = desktopCanvas.value;
  if (!canvas) return;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  // canvas 尺寸赋值不会使已取得的 context 失效，只取一次。
  if (!canvasContext) canvasContext = canvas.getContext("2d", { alpha: false });
}

function applyFrame(rects: FrameRect[]): void {
  const context = canvasContext;
  if (!context) return;
  for (const rect of rects) {
    if (!rect.width || !rect.height) continue;
    context.putImageData(new ImageData(rect.pixels, rect.width, rect.height), rect.x, rect.y);
  }
}

const writeClipboard = createLatestWriter(async (text: string) => {
  await writeRemoteClipboard(text);
});

function handleServerMessage(buffer: ArrayBuffer): void {
  let message: ServerMessage | null;
  try {
    message = decodeServerMessage(buffer) as ServerMessage | null;
  } catch (error) {
    logger.warn("bridge.decode.failed", error);
    return;
  }
  if (!message) return;
  switch (message.type) {
    case RDP_SERVER_MESSAGE.HELLO:
    case RDP_SERVER_MESSAGE.RESIZE:
      applyDesktopSize(message.width || 0, message.height || 0);
      syncBridgeSize(message.width || 0, message.height || 0);
      break;
    case RDP_SERVER_MESSAGE.FRAME:
      applyFrame(message.rects || []);
      break;
    case RDP_SERVER_MESSAGE.CLIPBOARD_STALLED:
      clipboardStalled.value = message.stalled === true;
      break;
    case RDP_SERVER_MESSAGE.CLIPBOARD_TEXT:
      if (message.text) void writeClipboard(message.text);
      break;
    case RDP_SERVER_MESSAGE.DISCONNECT:
      disconnectReason.value = message.reason || "";
      destroyBridge();
      break;
    default:
      break;
  }
}

function destroyBridge(): void {
  releaseAllInputs();
  const socket = ws;
  ws = null;
  bridgeConnected.value = false;
  wheelAccumulator.reset();
  sendPointerMove.cancel();
  writeClipboard.cancel();
  if (socket) {
    // 主动销毁期间不再处理 close/error 回调。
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

function connectBridge(): void {
  const url = props.rdpBridge?.url || "";
  if (!url || ws) return;
  let socket: WebSocket;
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
  socket.onmessage = (event: MessageEvent) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    handleServerMessage(event.data);
  };
  socket.onerror = (event: Event) => {
    logger.warn("bridge.socket.error", { readyState: socket.readyState, type: event?.type });
  };
  socket.onclose = (event: CloseEvent) => {
    if (ws !== socket) return;
    const wasConnected = bridgeConnected.value;
    destroyBridge();
    markUnexpectedDisconnect(event.wasClean, wasConnected);
  };
}

function pressKey(code: string, pressed: boolean): void {
  const entry = scancodeForKeyEvent({ code }) as ScancodeEntry | null;
  if (!entry) return;
  sendFrame(encodeKey(entry.scancode, pressed, entry.extended));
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

function desktopPointFromEvent(event: PointerEvent): { x: number; y: number } | null {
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

function handlePointerMove(event: PointerEvent): void {
  if (!bridgeConnected.value || props.foreground === false) return;
  const point = desktopPointFromEvent(event);
  if (!point) return;
  sendPointerMove(point.x, point.y);
}

const RDP_BUTTON_BY_POINTER: Record<number, number | undefined> = { 0: 0, 1: 2, 2: 1 };

function handlePointerButton(event: PointerEvent, pressed: boolean): void {
  if (!bridgeConnected.value || props.foreground === false) return;
  const button = RDP_BUTTON_BY_POINTER[event.button];
  if (button === undefined) return;
  event.preventDefault();
  if (pressed) {
    // 捕获指针确保移出画布松开时仍能收到 pointerup，避免远端鼠标键卡死。
    try {
      if (event.currentTarget instanceof Element) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    } catch {
      // 指针已失效（如触摸点被取消）时忽略，不影响本次按下。
    }
    pressedButtons.add(button);
  } else {
    pressedButtons.delete(button);
  }
  focusDesktop();
  handlePointerMove(event);
  sendPointerMove.flush();
  sendFrame(encodePointerButton(button, pressed));
}

function handleKeyEvent(event: KeyboardEvent, pressed: boolean): void {
  const entry = scancodeForKeyEvent(event) as ScancodeEntry | null;
  const key = entry ? `${entry.extended}:${entry.scancode}` : "";
  // 断线期间本地 keyup 也要清理本地表，避免下次连接卡键。
  if (!pressed && key) pressedKeys.delete(key);
  if (!bridgeConnected.value || props.foreground === false) {
    if (entry) event.preventDefault();
    return;
  }
  if (!entry) return;
  event.preventDefault();
  event.stopPropagation();
  if (pressed) pressedKeys.set(key, entry);
  sendFrame(encodeKey(entry.scancode, pressed, entry.extended));
}

function handleCanvasBlur(): void {
  releaseAllInputs();
}

// 断开后迟到的防抖回调由 connected 检查与 sendFrame 的 ws null 短路自我抵消。
const debouncedResizeRequest = createDebounced(() => {
  if (!bridgeConnected.value) return;
  if (activeConnectionProfile.value?.rdpResizeSession !== true) return;
  const viewport = desktopViewport.value;
  if (!viewport || viewport.clientWidth < 2 || viewport.clientHeight < 2) return;
  // RDP 显示通道要求宽高为 2 的倍数。
  const width = viewport.clientWidth & ~1;
  const height = viewport.clientHeight & ~1;
  const { width: currentWidth, height: currentHeight } = desktopSize.value;
  if (width === currentWidth && height === currentHeight) return;
  sendFrame(encodeResizeRequest(width, height));
}, RESIZE_DEBOUNCE_MS);

function scheduleResizeRequest(): void {
  debouncedResizeRequest();
}

watch(
  () => activeConnectionProfile.value?.rdpResizeSession,
  scheduleResizeRequest,
);

watchBridge(
  () => props.rdpBridge?.url,
  connectBridge,
  destroyBridge,
);

onMounted(() => {
  // setup 阶段 immediate watch 可能先于 canvas 挂载写入尺寸，挂载后补应用一次。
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
  <article class="remote-desktop-workspace flex flex-1 flex-col overflow-hidden">
    <RemoteDesktopToolbar
      v-show="bridgeConnected"
      :title="endpointLabel"
      :scale-mode-label="scaleModeLabel"
      :scale-mode-icon="scaleModeIcon"
      :ctrl-alt-del-label="t('rdpDesktop.ctrlAltDel')"
      :send-clipboard-label="t('rdpDesktop.sendClipboard')"
      :scale-mode-tooltip="t('rdpDesktop.scaleMode', { mode: scaleModeLabel })"
      :fullscreen-label="t('rdpDesktop.fullscreen')"
      :show-clipboard="clipboardSyncEnabled"
      @ctrl-alt-del="sendCtrlAltDel"
      @send-clipboard="sendLocalClipboard"
      @cycle-scale-mode="cycleScaleMode"
      @toggle-fullscreen="toggleFullscreen"
    >
      <template #leading-actions>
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
      </template>
    </RemoteDesktopToolbar>

    <section class="remote-desktop-surface min-h-0 flex-1 overflow-hidden">
      <div
        ref="desktopViewport"
        class="rdp-viewport"
        :class="`rdp-viewport--${effectiveScaleMode}`"
        @wheel="handleDesktopWheel"
      >
        <!-- 只转发物理扫描码，IME 组合输入需由远端输入法处理；
             未连接时隐藏画布，避免默认黑块或最后一帧透出浮层。 -->
        <canvas
          v-show="bridgeConnected"
          ref="desktopCanvas"
          class="rdp-canvas"
          :style="canvasStyle"
          tabindex="0"
          data-session-input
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

      <RemoteDesktopOverlay
        v-if="overlayKind"
        :title="overlayTitle"
        :description="overlayDescription"
        :pending="overlayKind === 'connecting'"
        :submit-label="t('actions.reconnect')"
        @submit="handleOverlaySubmit"
      />
    </section>
  </article>
</template>

<style lang="scss" scoped>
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
</style>
