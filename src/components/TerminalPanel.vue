<script setup lang="ts">
import "@xterm/xterm/css/xterm.css";

import { ImageAddon } from "@xterm/addon-image";
import { ProgressAddon } from "@xterm/addon-progress";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useWorkspaceUiStore } from "../stores/workspaceUiStore.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { openExternalUrl } from "../services/appInfo.ts";
import { openContextMenu } from "../services/contextMenu.ts";
import TerminalSearchPopover from "./TerminalSearchPopover.vue";
import { showToast } from "../composables/useToasts.ts";
import { useSessionInputFocus } from "../composables/useSessionInputFocus.ts";
import { isVisibleFocusTarget } from "../utils/focusTarget.ts";
import { useTerminalDragDrop } from "../composables/useTerminalDragDrop.ts";
import { useTerminalOptionalAddons } from "../composables/useTerminalOptionalAddons.ts";
import { useTerminalSearchPanel } from "../composables/useTerminalSearchPanel.ts";
import { useTerminalSessionRuntime } from "../composables/useTerminalSessionRuntime.ts";
import { registerTerminalOptionWatchers } from "../composables/useTerminalOptionWatchers.ts";
import { createLogger } from "../utils/logger.ts";
import { isPrimaryModifier } from "../utils/platform.ts";
import { getTerminalStatusPalette, getTerminalTheme } from "../utils/terminalColors.ts";
import {
  TerminalHighlightAddon,
  OscNotificationAddon,
  ScriptBridgeAddon,
  TauriClipboardAddon,
  TerminalOutputAddon,
  TerminalResizeAddon,
  TerminalScrollbarAutoHideAddon,
  TerminalStatusAddon,
  TrzszAddon,
} from "../utils/terminal/addons/index.ts";
import { createRawOutputFrame, createResizeFrame } from "../utils/terminal/protocol/frames.ts";
import { createSerialBaudPresentation } from "../utils/terminal/serialBaudPresentation.ts";
import { createBackgroundSessionSuspender } from "../utils/terminal/backgroundSessionSuspender.ts";
import { createTauriTerminalTransport } from "../utils/terminal/transport/TauriTerminalTransport.ts";
import { createTerminalKeyHandler } from "../utils/terminal/createTerminalKeyHandler.ts";
import { createTerminalWheelZoomHandler } from "../utils/terminal/createTerminalWheelZoomHandler.ts";
import { TerminalConnectionPresenter } from "../utils/terminal/TerminalConnectionPresenter.ts";
import { connectionCan } from "../utils/connectionCapabilities.ts";
import {
  classifyTerminalOutputPayload,
  createTerminalOutputByteDecoder,
  decodeTerminalOutputBytes,
  remainingTerminalText,
} from "../utils/terminalOutputPayload.ts";
import { MorePromptCleanup } from "../utils/terminal/addons/pager/MorePromptCleanup.ts";
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_OUTPUT_WRITE_CHUNK_CHARS,
} from "../utils/terminalPanelHelpers.ts";
import { binaryStringToBase64, resolveTerminalEnterInput } from "../utils/terminal/inputRouting.ts";
import { compileTerminalHighlightRules } from "../utils/terminal/highlightRules.ts";
import { BACKSPACE_SENDS } from "../utils/terminalSessionOptions.ts";
import { createXtermOptions } from "../utils/terminal/xtermOptions.ts";
import { createTerminalContextMenuItems } from "../utils/terminal/contextMenu.ts";
import { publishTerminalOutput, registerScriptBridge } from "../services/scripting/bridges.ts";
import { localizeConnectionError } from "../services/ipc/errors.ts";
import { IDLE_CONNECTION_STATE } from "../stores/connectionStateMachine.ts";
import type { ConnectionState } from "../stores/connectionStateMachine.ts";
import type { ProjectedSession, SessionChannelLease } from "../stores/connectionTypes.ts";
import type { ITerminalAddon } from "@xterm/xterm";
import type { ActiveSessionChannel } from "../utils/terminal/TerminalSessionRuntimeController.ts";
import type { TerminalOutputRawPayload } from "../utils/terminalOutputPayload.ts";
import type { TerminalPanelOptionValues } from "../views/workspace/useWorkspaceDecks.ts";

interface TerminalPanelProps extends Partial<TerminalPanelOptionValues> {
  activeConnection?: ProjectedSession | null;
  connectionState?: ConnectionState;
  sessionId?: string;
  foreground?: boolean;
  recordingActive?: boolean;
}

interface TerminalResizePayload {
  cols: number;
  rows: number;
  widthPx: number;
  heightPx: number;
}

const props = withDefaults(defineProps<TerminalPanelProps>(), {
  activeConnection: null,
  connectionState: () => ({ ...IDLE_CONNECTION_STATE }),
  sessionId: "",
  foreground: true,
  recordingActive: false,
  terminalFontSize: 16,
  terminalFontFamily: "Cascadia Code",
  terminalLineHeight: 1,
  terminalScrollback: 9001,
  terminalCursorBlink: true,
  terminalCursorStyle: "block",
  terminalCursorInactiveStyle: "outline",
  terminalCursorWidth: 1,
  terminalScrollSensitivity: 1,
  terminalFastScrollSensitivity: 5,
  terminalSmoothScrollDuration: 0,
  terminalAltClickMovesCursor: true,
  terminalRightClickSelectsWord: false,
  terminalScrollOnUserInput: true,
  terminalScrollOnEraseInDisplay: false,
  terminalDrawBoldTextInBrightColors: false,
  terminalMinimumContrastRatio: 1,
  terminalCustomGlyphs: true,
  terminalRescaleOverlappingGlyphs: false,
  terminalMacOptionIsMeta: false,
  terminalMacOptionClickForcesSelection: false,
  terminalTheme: "default",
  terminalWebgl: true,
  terminalTrzsz: true,
  transferDragUpload: true,
  transferDirectoryUpload: true,
  transferMaxChunkSize: 10 * 1024 * 1024,
  transferDragInitTimeout: 3000,
  terminalSearchShortcut: "Ctrl+F",
  terminalHighlightSchemes: () => [],
});

const emit = defineEmits<{
  terminalFontSizeChange: [fontSize: number];
  terminalRecordChunk: [chunk: string];
  terminalReady: [];
  retryConnection: [];
  terminalResize: [size: TerminalResizePayload];
}>();
const { t, te, locale } = useI18n();
const { setSessionChannel, consumeSessionFinalOutput } = useWorkspaceStore();
const workspaceUi = useWorkspaceUiStore();
const logger = createLogger("frontend.terminal.panel");
const terminalMount = ref<HTMLElement | null>(null);
const searchPopoverRef = ref<{ focusInput: () => void } | null>(null);

let terminal: Terminal | null = null;
let searchAddon: SearchAddon | null = null;
let searchResultsDisposable: { dispose: () => void } | null = null;
let clipboardAddon: TauriClipboardAddon | null = null;
let trzszAddon: (TrzszAddon & { stopTransfer?: () => void }) | null = null;
let highlightAddon: TerminalHighlightAddon | null = null;
let disposed = false;
let setupGeneration = 0;
let terminalOutputCursor = 0;
let terminalOutputCursorSessionId = "";
let terminalPayloadQueue: Promise<unknown> = Promise.resolve();
let terminalPayloadQueuePending = 0;
let terminalPayloadQueueGeneration = 0;
const serialBaudPresentation = createSerialBaudPresentation(
  () => terminalOutputAddon.waitForFlush(),
  (error: unknown) => logger.error("terminal.serial_baud_status.write_failed", error),
);
let unregisterScriptBridge: (() => void) | null = null;
const terminalOutputByteDecoder = createTerminalOutputByteDecoder();

function refreshTerminalViewport() {
  if (!terminal) return;
  terminal.refresh(0, Math.max(0, terminal.rows - 1));
}

function isForegroundRuntime() {
  return props.foreground;
}

const terminalBg = computed(() => getTerminalTheme(props.terminalTheme).background);
const terminalSurfaceStyle = computed(() => ({
  "--terminal-active-background": terminalBg.value,
}));
const terminalResizeAddon = new TerminalResizeAddon({
  getMount: () => terminalMount.value,
  getSessionId: () => props.sessionId,
  onFrontendResize: (size) => {
    emit("terminalResize", size);
  },
  onBackendResize: ({ sessionId, cols, rows, widthPx, heightPx }) => {
    const channel = sessionRuntimeController?.currentChannel();
    if (!channel || !isForegroundRuntime() || (sessionId && channel.sessionId !== sessionId)) {
      return false;
    }
    terminalTransport
      .send(
        createResizeFrame({
          sessionId,
          channelId: channel.channelId,
          cols,
          rows,
          widthPx,
          heightPx,
        }),
      )
      .catch((error: unknown) => {
        logger.error("resize.failed", error);
      });
    return true;
  },
  canSyncBackend: () => !!sessionRuntimeController?.canSyncBackend(),
  isEnabled: isForegroundRuntime,
  isDisposed: () => disposed,
});
const terminalHighlightAddon = new TerminalHighlightAddon({
  getEnabled: () => !!props.activeConnection && isForegroundRuntime(),
});
const terminalTransport = createTauriTerminalTransport({ logger });

const activeHighlightScheme = computed(() => {
  if (!props.activeConnection || props.activeConnection.terminalHighlightEnabled === false)
    return null;
  return (
    props.terminalHighlightSchemes.find((scheme) => scheme.themes?.includes(props.terminalTheme)) ||
    null
  );
});

const compiledHighlightRules = computed(() => {
  return compileTerminalHighlightRules(activeHighlightScheme.value?.rules, logger);
});

const connectionFailureLabel = computed(() =>
  localizeConnectionError(t, te, props.connectionState?.error),
);

const connectionFailureDetail = computed(() => {
  const detail = props.connectionState?.error?.detail || props.connectionState?.statusDetail;
  return typeof detail === "string" ? detail.trim() : "";
});

const connectionStatusDetail = computed(() => {
  const detail = props.connectionState?.statusDetail;
  return typeof detail === "string" ? detail.trim() : "";
});

const transferMessages = computed(() => ({
  chooseUploadTitle: t("terminal.transfer.chooseUploadTitle"),
  chooseUploadDirectoryTitle: t("terminal.transfer.chooseUploadDirectoryTitle"),
  chooseDownloadDirectoryTitle: t("terminal.transfer.chooseDownloadDirectoryTitle"),
  allFilesLabel: t("terminal.transfer.allFilesLabel"),
  formatSavedFiles: (fileNames: string[], destination?: string) => {
    const suffix = fileNames.length > 1 ? "Many" : "One";
    const key = destination
      ? `terminal.transfer.saved${suffix}To`
      : `terminal.transfer.saved${suffix}`;
    const label = t(key, { count: fileNames.length, destination });
    return [label, ...fileNames].join("\r\n- ");
  },
}));

const isDisconnectedState = computed(() =>
  ["closed", "failed"].includes(props.connectionState?.status),
);

const {
  closeSearchPanel,
  openSearchPanel,
  resetSearchState,
  runSearch,
  searchEmpty,
  searchOpen,
  searchResultLabel,
  searchTerm,
  setSearchResults,
  syncSearchOpenRequest,
} = useTerminalSearchPanel({
  getSearchRequest: () => {
    if (!props.foreground) return null;
    const request = workspaceUi.terminalSearchRequest;
    return request?.sessionId === props.activeConnection?.id ? request : null;
  },
  consumeSearchRequest: () => {
    workspaceUi.terminalSearchRequest = null;
  },
  t,
  focusTerminal: () => focusTerminal(),
  isForegroundRuntime,
  getSearchAddon: () => searchAddon,
  clearTerminalSelection: () => terminal?.clearSelection(),
  focusSearchInput: () => searchPopoverRef.value?.focusInput?.(),
});

const focusTerminal = useSessionInputFocus({
  getElement: () => terminal?.textarea,
  focusElement: () => terminal?.focus(),
  // xterm 隐藏 textarea 默认 0x0/负偏移且宽度随光标格宽变化，可见性以终端根容器为准。
  isVisible: () => isVisibleFocusTarget(terminal?.element || terminalMount.value),
  // 以 xterm 自身 focus/blur 事件维护的 .focus 类为最终聚焦状态，而非只看 activeElement。
  isFocused: () => Boolean(terminal?.element?.classList.contains("focus")),
  isForeground: isForegroundRuntime,
  isBlocked: () => !!searchOpen.value,
  isConnected: () => props.connectionState?.status === "connected",
  sessionId: () => props.activeConnection?.id,
});

const shouldListenForDrop = () =>
  props.transferDragUpload && props.terminalTrzsz && isForegroundRuntime();
const terminalDragDrop = useTerminalDragDrop({
  logger,
  shouldListen: shouldListenForDrop,
  handleDrop: (paths) => {
    trzszAddon?.uploadPaths?.(paths).catch((error) => {
      logger.warn("trzsz.drag_upload.failed", error);
    });
  },
});

const terminalOptionalAddons = useTerminalOptionalAddons({
  logger,
  getContext: () => ({
    terminal,
    disposed,
    generation: setupGeneration,
    isForegroundRuntime: isForegroundRuntime(),
    terminalWebgl: props.terminalWebgl,
    terminalCustomGlyphs: props.terminalCustomGlyphs,
  }),
  loadAddon: loadTerminalAddon,
});

function refitTerminalAfterFontMetricsChange() {
  if (!props.foreground) return;
  refreshTerminalViewport();
  nextTick(() => terminalResizeAddon.scheduleFontMetricsRefit());
}

function resetTerminalOutputCursor() {
  terminalOutputCursor = 0;
  terminalOutputCursorSessionId = "";
  terminalPayloadQueue = Promise.resolve();
  terminalPayloadQueuePending = 0;
  terminalPayloadQueueGeneration += 1;
  terminalOutputByteDecoder.reset();
  sessionRuntimeController.resetOutputRouting();
}

function terminalOutputPayloadState() {
  return sessionRuntimeController.outputPayloadState(
    terminalOutputCursor,
    terminalOutputCursorSessionId,
  );
}

function rememberTerminalOffset(endOffset: number) {
  terminalOutputCursor = endOffset;
  terminalOutputCursorSessionId = props.sessionId || "";
}

// 通道、前后台状态和实际探测阶段由 runtime 统一判断。状态横幅只约束输出顺序。
function queueBackendInput(data: string) {
  sessionRuntimeController.queueText(data);
}

function queueBackendBytes(dataBase64: string) {
  sessionRuntimeController.queueBytes(dataBase64);
}

function currentTerminalLineText() {
  const buffer = terminal?.buffer?.active;
  if (!buffer) return "";
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  return line?.translateToString(false) || "";
}

function clearMorePromptForContinueInput(data: string) {
  morePromptCleanup.observeInput(data);
}

function forwardTerminalInput(data: string) {
  if (!props.sessionId) return;
  if (trzszAddon?.processTerminalInput(data)) return;
  clearMorePromptForContinueInput(data);
  queueBackendInput(resolveTerminalEnterInput(data, props.activeConnection));
}

const terminalOutputAddon = new TerminalOutputAddon({
  isSerial: () => connectionCan(props.activeConnection, "serialBaudDetection"),
  onRecordChunk: (chunk) => emit("terminalRecordChunk", chunk),
  isDisposed: () => disposed,
  isRecordingActive: () => props.recordingActive,
  writeChunkChars: TERMINAL_OUTPUT_WRITE_CHUNK_CHARS,
});

const morePromptCleanup = new MorePromptCleanup({
  isEnabled: () => props.activeConnection?.terminalMorePromptCleanup === true,
  readCurrentLine: () => currentTerminalLineText(),
  queueLocalClear: (data) => terminalOutputAddon.queue(data),
});

// 脚本桥接：脚本引擎的输入/屏幕/输出能力都经这个 xterm 插件暴露。
const scriptBridgeAddon = new ScriptBridgeAddon();

const terminalStatusAddon = new TerminalStatusAddon({
  getConnection: () => props.activeConnection,
  getPalette: () => getTerminalStatusPalette(props.terminalTheme),
  getFailureLabel: () => connectionFailureLabel.value,
  getFailureDetail: () => connectionFailureDetail.value,
  getStatusDetail: () => connectionStatusDetail.value,
  getDetectedBaudRate: () => props.connectionState?.detectedBaudRate,
  queueWrite: (data: string) => terminalOutputAddon.queue(data),
  t,
});

const connectionPresenter = new TerminalConnectionPresenter({
  resetViewport: () => {
    terminalOutputAddon.resetViewport();
    invalidateHighlightCache();
  },
  getState: () => props.connectionState,
  handleStatus: (status, phase) => sessionRuntimeController.handleConnectionStatus(status, phase),
  onConnecting: () => void signalTerminalReadyAfterPaint(),
  resetStatus: () => terminalStatusAddon.reset(),
});

const terminalSessionRuntime = useTerminalSessionRuntime({
  drainOutput: () =>
    terminalPayloadQueue
      .catch((error) => logger.error("terminal.payload.handle.failed", error))
      .then(() => terminalOutputAddon.waitForFlush()),
  // 挂起/切会话只丢弃未落屏的输出（恢复后由后端 offset 增量补发），屏幕内容
  // 被保留；状态横幅的 fingerprint 必须同步保留，否则下一次同状态重放
  // （如串口波特率重检测触发的 connected 重放）会把横幅重复写到光标处。
  dropOutput: () => terminalOutputAddon.drop(),
  getContext: () => ({
    sessionId: props.sessionId || "",
    connectionId: props.activeConnection?.connectionId || props.activeConnection?.id || "",
    connectionStatus: props.connectionState?.status || "idle",
    connectionPhase: props.connectionState?.phase || null,
    capabilities: props.activeConnection?.capabilities || null,
    disposed,
    hasActiveConnection: !!props.activeConnection,
    isForeground: isForegroundRuntime(),
    terminalReady: !!terminal,
  }),
  logger,
  onInputError: () => {
    showToast({
      id: `terminal-input-${props.sessionId}`,
      type: "error",
      title: t("notifications.terminalInputFailed"),
      message: t("notifications.terminalInputFailedDesc"),
    });
  },
  onSessionData: (payload: TerminalOutputRawPayload | null | undefined) => {
    enqueueTerminalPayload(payload);
  },
  queueResizeSync: syncTerminalGeometry,
  releaseStatus: () => terminalStatusAddon.release(),
  setActiveSessionChannel: (channel: ActiveSessionChannel, active: boolean) => {
    // 透传同一 channel 引用，注册表解绑时按引用相等清除租约。
    setSessionChannel(channel as unknown as SessionChannelLease, active);
  },
  writeStatus: (status: string) => {
    if (status === "closed" || status === "failed") flushFinalOutput();
    terminalStatusAddon.write(status);
  },
  transport: terminalTransport,
});
const sessionRuntimeController = terminalSessionRuntime.controller;

// 后台 30s 挂起：detach 后输出解析链路停止（终端不可见时渲染已由 xterm 的
// IntersectionObserver 自动暂停，渲染层无需额外处置），会话录音自然暂停
// （无数据即无 chunk），恢复时增量追平的 chunk 照常录制。
// presentation gate 只在首绘路径生效，挂起/恢复不经过它，无需特殊处理。
const backgroundSuspender = createBackgroundSessionSuspender({
  isBackground: () => !isForegroundRuntime(),
  suspend: () => void sessionRuntimeController.suspendForBackground(),
  resume: () => void sessionRuntimeController.resumeFromBackground(),
});

const handleTerminalKey = createTerminalKeyHandler({
  useBsBackspace: () =>
    !!props.sessionId && props.activeConnection?.backspaceSends !== BACKSPACE_SENDS.DEL,
  copySelection: () => {
    void copyTerminalSelection();
  },
  hasSelection: () => !!terminal?.hasSelection?.(),
  pasteClipboard: () => {
    void pasteClipboardIntoTerminal();
  },
  sendInput: (data) => terminal?.input(data),
  canOpenSearch: () => !!searchAddon && isForegroundRuntime(),
  openSearch: openSearchPanel,
  searchShortcut: () => props.terminalSearchShortcut,
});

const handleTerminalWheel = createTerminalWheelZoomHandler({
  getFontSize: () => Number(props.terminalFontSize || 16),
  setFontSize: (fontSize) => emit("terminalFontSizeChange", fontSize),
  minFontSize: TERMINAL_FONT_SIZE_MIN,
  maxFontSize: TERMINAL_FONT_SIZE_MAX,
});

function disposeTerminalAddons() {
  searchResultsDisposable?.dispose();
  searchResultsDisposable = null;
  searchAddon = null;
  clipboardAddon = null;
  trzszAddon = null;
  highlightAddon = null;
  // 已加载的插件由 Terminal.dispose() 统一销毁；这里只清理外部订阅、
  // 异步插件任务和不能随终端实例残留的本地引用。
  terminalOptionalAddons.disposeOptionalAddons();
}

function loadTerminalAddon<T extends ITerminalAddon>(
  label: string,
  createAddon: () => T,
): T | null {
  if (!terminal) return null;
  try {
    const addon = createAddon();
    terminal.loadAddon(addon);
    return addon;
  } catch (error) {
    logger.warn("addon.load.failed", { label }, error);
    return null;
  }
}

function installStableTerminalAddons() {
  if (!terminal) return;

  clipboardAddon = loadTerminalAddon("clipboard", () => new TauriClipboardAddon());
  searchAddon = loadTerminalAddon("search", () => new SearchAddon());
  if (searchAddon) {
    searchResultsDisposable = searchAddon.onDidChangeResults((result) => {
      setSearchResults(result);
    });
  }
  loadTerminalAddon("progress", () => new ProgressAddon());
  loadTerminalAddon(
    "image",
    () =>
      new ImageAddon({
        enableSizeReports: true,
      }),
  );
  loadTerminalAddon("osc-notifications", () => new OscNotificationAddon());
  loadTerminalAddon("unicode11", () => new Unicode11Addon());
  if (terminal.unicode) {
    terminal.unicode.activeVersion = "11";
  }
  loadTerminalAddon(
    "web-links",
    () =>
      new WebLinksAddon(async (event, uri) => {
        if (!isPrimaryModifier(event)) return;
        await openExternalUrl(uri);
      }),
  );
  loadTerminalAddon("output", () => terminalOutputAddon);
  loadTerminalAddon("script-bridge", () => scriptBridgeAddon);
  loadTerminalAddon("status", () => terminalStatusAddon);
  loadTerminalAddon("resize", () => terminalResizeAddon);
  highlightAddon = loadTerminalAddon("highlight", () => terminalHighlightAddon);
  trzszAddon = loadTerminalAddon(
    "trzsz",
    () =>
      new TrzszAddon({
        getSessionContext: () => {
          const channel = sessionRuntimeController.currentChannel();
          return {
            active: !!channel && channel.sessionId === props.sessionId && isForegroundRuntime(),
            sessionId: channel?.sessionId || props.sessionId,
            channelId: channel?.channelId ?? null,
            capabilities: props.activeConnection?.capabilities || null,
          };
        },
        restoreFocus: () => focusTerminal({ force: false }),
        sendText: queueBackendInput,
        sendBytes: queueBackendBytes,
        setRawOutput: ({ enabled }) => {
          const channel = sessionRuntimeController.currentChannel();
          if (
            !connectionCan(props.activeConnection, "rawOutput") ||
            !channel ||
            channel.sessionId !== props.sessionId
          ) {
            return Promise.resolve();
          }
          return terminalTransport.send(
            createRawOutputFrame({
              sessionId: channel.sessionId,
              channelId: channel.channelId,
              enabled,
            }),
          );
        },
        enabled: props.terminalTrzsz,
        directoryUpload: props.transferDirectoryUpload,
        dragInitTimeout: props.transferDragInitTimeout,
        maxDataChunkSize: props.transferMaxChunkSize,
        messages: transferMessages.value,
        writeTerminal: (data, options = {}) => terminalOutputAddon.queue(data, options),
      }),
  );
}

function setupTerminal() {
  if (!terminalMount.value || !props.activeConnection) {
    logger.warn("setup.skipped");
    return;
  }

  setupGeneration += 1;
  terminal = new Terminal(createXtermOptions(props, isForegroundRuntime()));
  installStableTerminalAddons();
  terminal.open(terminalMount.value);
  loadTerminalAddon("scrollbar-auto-hide", () => new TerminalScrollbarAutoHideAddon());
  syncSearchOpenRequest();
  syncTerminalRuntimeResources();
  replayConnectionStatus();
  syncSerialBaudPresentation();
  void sessionRuntimeController.syncRuntimeResources();

  terminal.attachCustomKeyEventHandler(handleTerminalKey);

  terminal.onData((data) => {
    if (isForegroundRuntime() && isDisconnectedState.value && data === "\r") {
      resetTerminalSession();
      emit("retryConnection");
      return;
    }

    if (props.sessionId) {
      forwardTerminalInput(data);
    }
  });
  terminal.onBinary((data) => {
    if (!props.sessionId) return;
    if (trzszAddon?.processBinaryInput(data)) return;
    queueBackendBytes(binaryStringToBase64(data));
  });
}

function replayConnectionStatus() {
  connectionPresenter.replay();
}

async function signalTerminalReadyAfterPaint() {
  const generation = setupGeneration;
  const sessionId = props.activeConnection?.id || "";
  if (!terminal || !sessionId) return;
  await terminalOutputAddon.waitForFlush();
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  if (
    disposed ||
    generation !== setupGeneration ||
    !terminal ||
    props.activeConnection?.id !== sessionId ||
    props.connectionState?.status !== "connecting"
  ) {
    return;
  }
  emit("terminalReady");
}

function invalidateHighlightCache() {
  highlightAddon?.invalidate();
}

async function copyTerminalSelection() {
  await clipboardAddon?.copySelection();
}

async function pasteClipboardIntoTerminal() {
  const sessionId = props.sessionId;
  if (!sessionId || !props.foreground) return;
  const current = () => !disposed && props.foreground && sessionId === props.sessionId;
  if (await clipboardAddon?.pasteIntoTerminal(current)) focusTerminal({ force: false });
}

function selectAllTerminal() {
  terminal?.selectAll();
  focusTerminal();
}

function clearTerminalOutput() {
  if (!terminal) return;
  terminalStatusAddon.clear();
  terminal.clear();
  invalidateHighlightCache();
  focusTerminal();
}

function resetTerminalSession(options?: { preserveViewport?: boolean; replay?: boolean }) {
  morePromptCleanup.reset();
  resetTerminalOutputCursor();
  connectionPresenter.reset(options);
}

async function provideTerminalContextMenu(event: MouseEvent) {
  if (!terminal) return;
  const selectedText = terminal.getSelection();
  const hasSelection = !!selectedText;
  await openContextMenu(event, {
    suppressDefaultEditItems: true,
    preserveFocus: true,
    items: createTerminalContextMenuItems({
      t,
      hasSelection,
      canPaste: !!props.sessionId && !!clipboardAddon,
      hasSearch: !!searchAddon,
      copySelection: copyTerminalSelection,
      pasteClipboard: pasteClipboardIntoTerminal,
      selectAll: selectAllTerminal,
      clearOutput: clearTerminalOutput,
      openSearch: openSearchPanel,
    }),
  });
}

watch(compiledHighlightRules, () => {
  if (!terminal) return;
  highlightAddon?.setRules(compiledHighlightRules.value);
});

registerTerminalOptionWatchers({
  getTerminal: () => terminal,
  getTheme: () => getTerminalTheme(props.terminalTheme),
  props,
  refitTerminalAfterFontMetricsChange,
  refreshTerminalViewport,
  reloadWebglRenderer: () => terminalOptionalAddons.reloadWebglRenderer(setupGeneration),
  syncTerminalRenderer: () => terminalOptionalAddons.syncTerminalRenderer(setupGeneration),
  isForegroundRuntime,
});

// 等 v-show 和 KeepAlive 更新 DOM 后再量尺寸，先于下一帧的输入框聚焦。
watch(isForegroundRuntime, syncTerminalRuntimeResources, { flush: "post" });

watch(
  () => props.terminalTrzsz,
  () => {
    trzszAddon?.setEnabled(props.terminalTrzsz);
  },
);

watch(shouldListenForDrop, (enabled) => {
  if (enabled) void terminalDragDrop.attachDragDropListener();
  else terminalDragDrop.detachDragDropListener();
});

watch(locale, () => {
  trzszAddon?.setMessages(transferMessages.value);
  replayConnectionStatus();
});

watch(
  () => [props.transferDirectoryUpload, props.transferDragInitTimeout, props.transferMaxChunkSize],
  () => {
    trzszAddon?.setOptions?.({
      directoryUpload: props.transferDirectoryUpload,
      dragInitTimeout: props.transferDragInitTimeout,
      maxDataChunkSize: props.transferMaxChunkSize,
    });
  },
);

watch(
  () => props.sessionId,
  (sessionId, previousSessionId) => {
    resetSearchState();
    // 注册表在同一轮更新中解除绑定。必须在清空旧游标前补齐尾部。
    if (!sessionId && previousSessionId) flushFinalOutput(previousSessionId);
    terminalResizeAddon.resetBackendSyncState();
    const preserveViewport = !sessionId || !previousSessionId;
    resetTerminalSession({ preserveViewport, replay: true });
  },
);

// Vue 会合并同一轮会话绑定与状态变更。状态文案重放、主题和语言切换不触发订阅。
watch(
  [() => props.sessionId, () => props.connectionState?.status, () => props.connectionState?.phase],
  () => {
    if (terminal) void sessionRuntimeController.syncRuntimeResources();
  },
);

watch(
  [
    () => props.connectionState?.status,
    () => props.connectionState?.phase,
    () => props.connectionState?.detectedBaudRate,
    () => props.connectionState?.statusDetail,
    () => props.connectionState?.error?.code,
    () => props.connectionState?.error?.message,
    () => props.connectionState?.error?.detail,
  ],
  () => {
    replayConnectionStatus();
  },
  { immediate: true },
);

// 在状态横幅入队后再等待落屏，避免每个串口数据块都重新写状态。
watch(
  [
    () => props.sessionId,
    () => props.connectionState?.status,
    () => props.connectionState?.phase,
    () => props.connectionState?.detectedBaudRate,
    () => props.connectionState?.serialBaudError,
  ],
  syncSerialBaudPresentation,
);

function enqueueTerminalPayload(payload: TerminalOutputRawPayload | null | undefined) {
  const presentation = serialBaudPresentation.pending;
  if (!presentation && terminalPayloadQueuePending === 0) {
    try {
      handleTerminalData(payload);
    } catch (error) {
      logger.error("terminal.payload.handle.failed", error);
    }
    return;
  }

  const generation = terminalPayloadQueueGeneration;
  terminalPayloadQueuePending += 1;
  terminalPayloadQueue = terminalPayloadQueue
    .catch((error) => logger.error("terminal.payload.handle.failed", error))
    .then(() => presentation)
    .then(() => {
      if (generation === terminalPayloadQueueGeneration) handleTerminalData(payload);
    })
    .catch((error) => logger.error("terminal.payload.handle.failed", error))
    .finally(() => {
      if (generation === terminalPayloadQueueGeneration) {
        terminalPayloadQueuePending = Math.max(0, terminalPayloadQueuePending - 1);
      }
    });
}

function handleTerminalData(payload: TerminalOutputRawPayload | null | undefined) {
  if (!payload?.kind || !terminal) return;
  const payloadState = terminalOutputPayloadState();
  const decision = classifyTerminalOutputPayload(payload, payloadState);
  if (decision.kind === "ignore") return;
  const rawBytes =
    decision.kind === "raw"
      ? (decision.bytes ?? decodeTerminalOutputBytes(decision.dataBase64))
      : null;
  if (trzszAddon?.processServerOutput(decision, rawBytes)) {
    rememberTerminalOffset(decision.endOffset);
    return;
  }
  terminalStatusAddon.release();
  let rawData: string;
  if (decision.kind === "raw") {
    // classify 无裁剪时透传 base64，这里只做一次流式解码以保留跨包多字节字符。
    const bytes = rawBytes ?? decodeTerminalOutputBytes(decision.dataBase64);
    rawData = terminalOutputByteDecoder.decodeBytes(bytes, payload.encoding || "utf-8");
  } else {
    terminalOutputByteDecoder.reset();
    rawData = decision.data;
  }
  queueTerminalText(rawData);
  rememberTerminalOffset(decision.endOffset);
}

function flushFinalOutput(sessionId = props.sessionId) {
  if (!terminal) return;
  const output = consumeSessionFinalOutput(props.activeConnection?.id, sessionId);
  if (!output) return;
  const data = remainingTerminalText(output, terminalOutputCursorSessionId, terminalOutputCursor);
  if (!data) return;
  terminalStatusAddon.release();
  queueTerminalText(data);
  if (props.sessionId === output.sessionId) rememberTerminalOffset(output.endOffset ?? 0);
}

function queueTerminalText(rawData: string) {
  const data = morePromptCleanup.cleanOutput(rawData);
  if (data) {
    terminalOutputAddon.queue(data, { recordable: true });
    // 同步发布给脚本引擎（无订阅者时是零成本短路）。
    publishTerminalOutput(props.activeConnection?.id || "", data);
  }
}

function syncSerialBaudPresentation() {
  const connection = props.activeConnection;
  if (
    !connection ||
    !connectionCan(connection, "serialBaudDetection") ||
    String(connection.baudRate).toLowerCase() !== "auto"
  ) {
    serialBaudPresentation.reset();
    return;
  }
  serialBaudPresentation.sync(props.sessionId, {
    ...props.connectionState,
    phase: props.connectionState.phase ?? undefined,
  });
}

function syncTerminalGeometry() {
  if (!isForegroundRuntime() || disposed) return;
  terminalResizeAddon.fitIfNeeded();
  terminalResizeAddon.queueBackendSync(null, { immediate: true });
}

function syncTerminalRuntimeResources() {
  if (!terminal || disposed) return;
  const foreground = isForegroundRuntime();
  const blink = foreground && props.terminalCursorBlink;
  if (terminal.options.cursorBlink !== blink) terminal.options.cursorBlink = blink;
  highlightAddon?.setRules(compiledHighlightRules.value);
  backgroundSuspender.sync(foreground);
  terminalResizeAddon.observe();
  if (!foreground) {
    resetSearchState();
    return;
  }

  syncTerminalGeometry();
  terminalOptionalAddons.schedulePostOpenTerminalAddons(setupGeneration);
  terminalOptionalAddons.syncTerminalRenderer(setupGeneration);
  sessionRuntimeController.flushPendingInputs();
}

onMounted(() => {
  disposed = false;
  unregisterScriptBridge = registerScriptBridge(
    props.activeConnection?.id || "",
    scriptBridgeAddon,
  );
  setupTerminal();
  if (shouldListenForDrop()) void terminalDragDrop.attachDragDropListener();
});

onDeactivated(() => {
  trzszAddon?.stopTransfer?.();
});

onBeforeUnmount(() => {
  disposed = true;
  unregisterScriptBridge?.();
  unregisterScriptBridge = null;
  backgroundSuspender.dispose();
  serialBaudPresentation.reset();
  terminalDragDrop.disposeDragDropListener();
  void sessionRuntimeController.deactivate();
  terminalSessionRuntime.dispose();
  disposeTerminalAddons();
  terminal?.dispose();
});
</script>

<template>
  <article
    v-show="foreground"
    class="terminal-workspace flex flex-1 flex-col overflow-hidden"
    @contextmenu="provideTerminalContextMenu"
  >
    <section
      class="terminal-surface min-h-0 flex-1 overflow-hidden"
      :style="terminalSurfaceStyle"
    >
      <TerminalSearchPopover
        v-if="searchOpen"
        ref="searchPopoverRef"
        v-model:term="searchTerm"
        :result-label="searchResultLabel"
        :is-empty="searchEmpty"
        @run="runSearch"
        @close="closeSearchPanel"
        @dismiss="closeSearchPanel({ restoreFocus: false })"
      />
      <div
        ref="terminalMount"
        data-session-input
        :data-session-id="activeConnection?.id"
        class="terminal-mount ui-fill-block ui-fill-inline"
        @wheel.capture="handleTerminalWheel"
      />
    </section>
  </article>
</template>
