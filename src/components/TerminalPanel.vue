<script setup>
import "@xterm/xterm/css/xterm.css";
import "../styles/terminal.scss";

import { ImageAddon } from "@xterm/addon-image";
import { ProgressAddon } from "@xterm/addon-progress";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from "vue";
import { useI18n } from "vue-i18n";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { openExternalUrl } from "../services/appInfo";
import { openContextMenu } from "../services/contextMenu";
import TerminalSearchPopover from "./TerminalSearchPopover.vue";
import { showToast } from "../composables/useToasts";
import { useTerminalDragDrop } from "../composables/useTerminalDragDrop";
import { useTerminalOptionalAddons } from "../composables/useTerminalOptionalAddons";
import { useTerminalSearchPanel } from "../composables/useTerminalSearchPanel";
import { useTerminalSessionRuntime } from "../composables/useTerminalSessionRuntime";
import { registerTerminalOptionWatchers } from "../composables/useTerminalOptionWatchers";
import { createLogger } from "../utils/logger";
import { isPrimaryModifier } from "../utils/platform";
import { getTerminalStatusPalette, getTerminalTheme } from "../utils/terminalColors";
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
} from "../utils/terminal/addons";
import { createRawOutputFrame, createResizeFrame } from "../utils/terminal/protocol/frames";
import { createBackgroundSessionSuspender } from "../utils/terminal/backgroundSessionSuspender";
import { createTauriTerminalTransport } from "../utils/terminal/transport/TauriTerminalTransport";
import { createTerminalShortcutHandler } from "../utils/terminal/createTerminalShortcutHandler";
import { createTerminalWheelZoomHandler } from "../utils/terminal/createTerminalWheelZoomHandler";
import { TerminalConnectionPresenter } from "../utils/terminal/TerminalConnectionPresenter";
import { connectionCan } from "../utils/connectionCapabilities";
import {
  classifyTerminalOutputPayload,
  createTerminalOutputByteDecoder,
  decodeTerminalOutputBytes,
  remainingTerminalText,
} from "../utils/terminalOutputPayload";
import { MorePromptCleanup } from "../utils/terminal/addons/pager/MorePromptCleanup";
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_OUTPUT_WRITE_CHUNK_CHARS,
} from "../utils/terminalPanelHelpers";
import {
  binaryStringToBase64,
  resolveTerminalEnterInput,
  shouldSendBackspaceAsBs,
} from "../utils/terminal/inputRouting";
import { compileTerminalHighlightRules } from "../utils/terminal/highlightRules";
import { createXtermOptions } from "../utils/terminal/xtermOptions";
import { createTerminalContextMenuItems } from "../utils/terminal/contextMenu";
import { publishTerminalOutput, registerScriptBridge } from "../services/scripting/bridges";

const props = defineProps({
  activeConnection: { type: Object, default: null },
  connectionState: {
    type: Object,
    default: () => ({ status: "idle", phase: null, error: null }),
  },
  sessionId: { type: String, default: "" },
  visible: { type: Boolean, default: true },
  runtimeMode: { type: String, default: "active" },
  recordingActive: { type: Boolean, default: false },
  terminalFontSize: { type: Number, default: 16 },
  terminalFontFamily: { type: String, default: "Cascadia Code" },
  terminalLineHeight: { type: Number, default: 1 },
  terminalScrollback: { type: Number, default: 9001 },
  terminalCursorBlink: { type: Boolean, default: true },
  terminalCursorStyle: { type: String, default: "block" },
  terminalCursorInactiveStyle: { type: String, default: "outline" },
  terminalCursorWidth: { type: Number, default: 1 },
  terminalScrollSensitivity: { type: Number, default: 1 },
  terminalFastScrollSensitivity: { type: Number, default: 5 },
  terminalSmoothScrollDuration: { type: Number, default: 0 },
  terminalAltClickMovesCursor: { type: Boolean, default: true },
  terminalRightClickSelectsWord: { type: Boolean, default: false },
  terminalScrollOnUserInput: { type: Boolean, default: true },
  terminalScrollOnEraseInDisplay: { type: Boolean, default: false },
  terminalDrawBoldTextInBrightColors: { type: Boolean, default: false },
  terminalMinimumContrastRatio: { type: Number, default: 1 },
  terminalCustomGlyphs: { type: Boolean, default: true },
  terminalRescaleOverlappingGlyphs: { type: Boolean, default: false },
  terminalMacOptionIsMeta: { type: Boolean, default: false },
  terminalMacOptionClickForcesSelection: { type: Boolean, default: false },
  terminalTheme: { type: String, default: "default" },
  terminalWebgl: { type: Boolean, default: true },
  terminalTrzsz: { type: Boolean, default: true },
  transferDragUpload: { type: Boolean, default: true },
  transferDirectoryUpload: { type: Boolean, default: true },
  transferMaxChunkSize: { type: Number, default: 10 * 1024 * 1024 },
  transferDragInitTimeout: { type: Number, default: 3000 },
  terminalSearchShortcut: { type: String, default: "Ctrl+F" },
  searchOpenToken: { type: Number, default: 0 },
  terminalHighlightSchemes: { type: Array, default: () => [] },
});

const emit = defineEmits([
  "terminalFontSizeChange",
  "terminalRecordChunk",
  "terminalReady",
  "retryConnection",
  "terminalResize",
]);
const { t, te, locale } = useI18n();
const { sessionRegistry } = useWorkspaceStore();
const logger = createLogger("frontend.terminal.panel");
const terminalMount = ref(null);
const searchPopoverRef = ref(null);

let terminal;
let searchAddon;
let searchResultsDisposable;
let clipboardAddon;
let trzszAddon;
let highlightAddon;
let disposed = false;
let routeViewActive = true;
let setupGeneration = 0;
let terminalOutputCursor = 0;
let terminalOutputCursorSessionId = "";
let sessionRuntimeController;
let terminalSessionRuntime;
let preserveViewportForNextBackendSession = false;
let terminalPayloadQueue = Promise.resolve();
let terminalPayloadQueuePending = 0;
let terminalPayloadQueueGeneration = 0;
let serialBaudPresentation = { sessionId: "", promise: null, resolve: null };
let unregisterScriptBridge = null;
const terminalOutputByteDecoder = createTerminalOutputByteDecoder();

function refreshTerminalViewport() {
  if (!terminal) return;
  terminal.refresh(0, Math.max(0, terminal.rows - 1));
}

function isForegroundRuntime() {
  return routeViewActive && props.visible && props.runtimeMode === "active";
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
      .catch((error) => {
        logger.error("resize.failed", error);
      });
    return true;
  },
  canSyncBackend: () => !!sessionRuntimeController?.canSyncBackend(),
  isEnabled: () => isForegroundRuntime(),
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

const connectionFailureLabel = computed(() => {
  const error = props.connectionState?.error;
  if (!error) return "";

  const code = error.code || "unknown";
  const key = `connectionErrors.${code}`;
  return te(key) ? t(key, error.args || {}) : error.detail || t("connectionErrors.unknown");
});

const connectionFailureDetail = computed(() => {
  const detail = props.connectionState?.error?.detail || props.connectionState?.statusDetail;
  return typeof detail === "string" ? detail.trim() : "";
});

const connectionStatusDetail = computed(() => {
  const detail = props.connectionState?.statusDetail;
  return typeof detail === "string" ? detail.trim() : "";
});

const transferMessages = computed(() => {
  const currentLocale = locale.value;
  return {
    currentLocale,
    chooseUploadTitle: t("terminal.transfer.chooseUploadTitle"),
    chooseUploadDirectoryTitle: t("terminal.transfer.chooseUploadDirectoryTitle"),
    chooseDownloadDirectoryTitle: t("terminal.transfer.chooseDownloadDirectoryTitle"),
    allFilesLabel: t("terminal.transfer.allFilesLabel"),
    formatSavedFiles: (fileNames, destination) => {
      const suffix = fileNames.length > 1 ? "Many" : "One";
      const key = destination
        ? `terminal.transfer.saved${suffix}To`
        : `terminal.transfer.saved${suffix}`;
      const label = t(key, { count: fileNames.length, destination });
      return [label, ...fileNames].join("\r\n- ");
    },
  };
});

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
  props,
  t,
  focusTerminal: () => terminal?.focus(),
  isForegroundRuntime,
  getSearchAddon: () => searchAddon,
  clearTerminalSelection: () => terminal?.clearSelection(),
  focusSearchInput: () => searchPopoverRef.value?.focusInput?.(),
});

const terminalDragDrop = useTerminalDragDrop({
  logger,
  shouldListen: () => props.transferDragUpload && props.terminalTrzsz && isForegroundRuntime(),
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
  loadAddon: (label, createAddon, assignAddon) =>
    loadTerminalAddon(label, createAddon, assignAddon),
});

function refitTerminalAfterFontMetricsChange() {
  if (!props.visible) return;
  refreshTerminalViewport();
  nextTick(() => terminalResizeAddon.scheduleFontMetricsRefit());
}

function applyRuntimePresentation() {
  if (!terminal) return;

  const cursorBlink = props.terminalCursorBlink && isForegroundRuntime();
  if (terminal.options.cursorBlink !== cursorBlink) terminal.options.cursorBlink = cursorBlink;
  highlightAddon?.setRules(compiledHighlightRules.value);

  if (isForegroundRuntime()) {
    terminalOptionalAddons.syncTerminalRenderer(setupGeneration);
    nextTick(() => {
      terminalResizeAddon.scheduleFit({ immediate: true });
      refreshTerminalViewport();
      terminal?.focus();
    });
    return;
  }

  resetSearchState();
  terminalOptionalAddons.syncTerminalRenderer(setupGeneration);
  terminal.blur?.();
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
  return sessionRuntimeController.outputPayloadState({
    terminalOutputCursor,
    terminalOutputCursorSessionId,
  });
}

function rememberTerminalOffset(endOffset) {
  terminalOutputCursor = endOffset;
  terminalOutputCursorSessionId = props.sessionId || "";
}

// 通道、前后台状态和实际探测阶段由 runtime 统一判断。状态横幅只约束输出顺序。
function queueBackendInput(data) {
  sessionRuntimeController.queueText(data);
}

function queueBackendBytes(dataBase64) {
  sessionRuntimeController.queueBytes(dataBase64);
}

function currentTerminalLineText() {
  const buffer = terminal?.buffer?.active;
  if (!buffer) return "";
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  return line?.translateToString(false) || "";
}

function clearMorePromptForContinueInput(data) {
  morePromptCleanup.observeInput(data);
}

function forwardTerminalInput(data) {
  if (!props.sessionId) return;
  if (trzszAddon?.processTerminalInput(data)) return;
  clearMorePromptForContinueInput(data);
  queueBackendInput(resolveTerminalEnterInput(data, props.activeConnection));
}

function handleBackspace(event) {
  if (!shouldSendBackspaceAsBs(event, props.activeConnection, props.sessionId)) {
    return true;
  }
  event.preventDefault();
  event.stopPropagation();
  queueBackendInput("\x08");
  return false;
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
  queueWrite: (...args) => terminalOutputAddon.queue(...args),
  t,
});

const connectionPresenter = new TerminalConnectionPresenter({
  dropOutput: () => terminalOutputAddon.drop(),
  getState: () => props.connectionState,
  handleStatus: (status, phase) => sessionRuntimeController?.handleConnectionStatus(status, phase),
  onConnecting: () => void signalTerminalReadyAfterPaint(),
  resetStatus: () => terminalStatusAddon.reset(),
});

terminalSessionRuntime = useTerminalSessionRuntime({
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
  onSessionData: (payload) => {
    enqueueTerminalPayload(payload);
  },
  queueResizeSync: () => {
    // A tab can be reattached before the next-frame presentation fit runs.
    // Recompute from the currently visible mount first so activation never
    // sends the hidden tab's stale xterm geometry to the remote PTY.
    terminalResizeAddon.fitIfNeeded();
    terminalResizeAddon.queueBackendSync(null, { immediate: true });
  },
  releaseStatus: () => terminalStatusAddon.release(),
  setActiveSessionChannel: (connectionId, channelId) => {
    const frontendSessionId = props.activeConnection?.id || "";
    if (frontendSessionId) sessionRegistry.setActiveSessionChannel(frontendSessionId, channelId);
  },
  writeStatus: (status) => {
    if (status === "closed" || status === "failed") flushFinalOutput();
    terminalStatusAddon.write(status);
  },
  transport: terminalTransport,
});
sessionRuntimeController = terminalSessionRuntime.controller;

// 后台 30s 挂起：detach 后输出解析链路停止（终端不可见时渲染已由 xterm 的
// IntersectionObserver 自动暂停，渲染层无需额外处置），会话录音自然暂停
// （无数据即无 chunk），恢复时增量追平的 chunk 照常录制。
// presentation gate 只在首绘路径生效，挂起/恢复不经过它，无需特殊处理。
const backgroundSuspender = createBackgroundSessionSuspender({
  isBackground: () => !isForegroundRuntime(),
  suspend: () => void sessionRuntimeController.suspendForBackground(),
  resume: () => void sessionRuntimeController.resumeFromBackground(),
});

const handleTerminalShortcut = createTerminalShortcutHandler({
  copySelection: () => {
    void copyTerminalSelection();
  },
  hasSelection: () => !!terminal?.hasSelection?.(),
  pasteClipboard: () => {
    void pasteClipboardIntoTerminal();
  },
  sendInterrupt: () => {
    forwardTerminalInput("\x03");
  },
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
  // Terminal.dispose() owns disposal of every loaded addon. This function is
  // only responsible for external subscriptions, async addon jobs, and local
  // references that must not survive the terminal instance.
  terminalOptionalAddons.disposeOptionalAddons();
}

function loadTerminalAddon(label, createAddon, assignAddon) {
  if (!terminal) return null;
  try {
    const addon = createAddon();
    terminal.loadAddon(addon);
    assignAddon(addon);
    return addon;
  } catch (error) {
    logger.warn("addon.load.failed", { label }, error);
    assignAddon(null);
    return null;
  }
}

function installStableTerminalAddons() {
  if (!terminal) return;

  clipboardAddon = loadTerminalAddon(
    "clipboard",
    () => new TauriClipboardAddon(),
    (addon) => {
      clipboardAddon = addon;
    },
  );
  searchAddon = loadTerminalAddon(
    "search",
    () => new SearchAddon(),
    (addon) => {
      searchAddon = addon;
    },
  );
  if (searchAddon) {
    searchResultsDisposable = searchAddon.onDidChangeResults((result) => {
      setSearchResults(result);
    });
  }
  loadTerminalAddon(
    "progress",
    () => new ProgressAddon(),
    () => {},
  );
  loadTerminalAddon(
    "image",
    () =>
      new ImageAddon({
        enableSizeReports: true,
      }),
    () => {},
  );
  loadTerminalAddon(
    "osc-notifications",
    () => new OscNotificationAddon(),
    () => {},
  );
  loadTerminalAddon(
    "unicode11",
    () => new Unicode11Addon(),
    () => {},
  );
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
    () => {},
  );
  loadTerminalAddon(
    "output",
    () => terminalOutputAddon,
    () => {},
  );
  loadTerminalAddon(
    "script-bridge",
    () => scriptBridgeAddon,
    () => {},
  );
  loadTerminalAddon(
    "status",
    () => terminalStatusAddon,
    () => {},
  );
  loadTerminalAddon(
    "resize",
    () => terminalResizeAddon,
    () => {},
  );
  highlightAddon = loadTerminalAddon(
    "highlight",
    () => terminalHighlightAddon,
    (addon) => {
      highlightAddon = addon;
    },
  );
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
    (addon) => {
      trzszAddon = addon;
    },
  );
}

function setupTerminal() {
  if (!terminalMount.value || !props.activeConnection) {
    logger.warn("setup.skipped");
    return;
  }

  const generation = ++setupGeneration;
  morePromptCleanup.reset();
  resetSearchState();
  void sessionRuntimeController.deactivate();
  terminalMount.value?.removeEventListener("wheel", handleTerminalWheel, { capture: true });
  terminal?.dispose();
  terminal = null;
  disposeTerminalAddons();
  terminalResizeAddon.reset();
  if (
    disposed ||
    generation !== setupGeneration ||
    !terminalMount.value ||
    !props.activeConnection
  ) {
    logger.warn("setup.aborted", { generation });
    return;
  }

  terminal = new Terminal(createXtermOptions(props, isForegroundRuntime()));
  installStableTerminalAddons();
  terminal.open(terminalMount.value);
  loadTerminalAddon(
    "scrollbar-auto-hide",
    () => new TerminalScrollbarAutoHideAddon(),
    () => {},
  );
  syncSearchOpenRequest();
  terminalOptionalAddons.schedulePostOpenTerminalAddons(generation);
  terminalMount.value.addEventListener("wheel", handleTerminalWheel, {
    passive: false,
    capture: true,
  });
  terminalOptionalAddons.syncTerminalRenderer(generation);
  if (isForegroundRuntime()) {
    terminalResizeAddon.fitIfNeeded();
  }
  syncTerminalRuntimeResources();
  replayConnectionStatus();

  terminal.attachCustomKeyEventHandler((event) => {
    if (!handleBackspace(event)) return false;
    return handleTerminalShortcut(event);
  });

  terminal.onData((data) => {
    if (isDisconnectedState.value && data === "\r") {
      resetTerminalViewportState();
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
  terminalResizeAddon.observe();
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
  if (await clipboardAddon?.copySelection?.()) terminal?.clearSelection();
}

async function pasteClipboardIntoTerminal() {
  if (!terminal || !props.sessionId || !clipboardAddon?.isSupported?.()) return;
  await clipboardAddon.pasteIntoTerminal();
}

function selectAllTerminal() {
  terminal?.selectAll();
  terminal?.focus();
}

function clearTerminalOutput() {
  if (!terminal) return;
  terminalStatusAddon.clear();
  terminal.clear();
  invalidateHighlightCache();
  terminal.focus();
}

function resetTerminalViewportState() {
  if (!terminal) return;
  morePromptCleanup.reset();
  connectionPresenter.reset();
  resetTerminalOutputCursor();
  terminal.reset();
  invalidateHighlightCache();
}

function resetBackendSessionState({ preserveViewport = false } = {}) {
  morePromptCleanup.reset();
  connectionPresenter.resetBackendSession({ preserveViewport });
  resetTerminalOutputCursor();
  if (!preserveViewport) {
    invalidateHighlightCache();
    terminal?.reset();
  }
}

async function provideTerminalContextMenu(event) {
  if (!terminal) return;
  const selectedText = terminal.getSelection();
  const hasSelection = !!selectedText;
  await openContextMenu(event, {
    suppressDefaultEditItems: true,
    preserveFocus: true,
    items: createTerminalContextMenuItems({
      t,
      hasSelection,
      canPaste: !!props.sessionId && !!clipboardAddon?.isSupported?.(),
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

watch(
  () => [props.visible, props.runtimeMode],
  () => {
    syncTerminalRuntimeResources();
  },
);

watch(
  () => props.terminalTrzsz,
  () => {
    trzszAddon?.setEnabled(props.terminalTrzsz);
  },
);

// shouldListen 由 transferDragUpload、terminalTrzsz 与前台状态共同决定：运行中切换任一
// 偏好需要立即摘挂拖放监听；前后台切换由 syncTerminalRuntimeResources 统一处理
watch(
  () => props.transferDragUpload && props.terminalTrzsz,
  (enabled) => {
    if (enabled) {
      void terminalDragDrop.attachDragDropListener();
    } else {
      terminalDragDrop.detachDragDropListener();
    }
  },
);

watch(
  () => locale.value,
  () => {
    trzszAddon?.setMessages(transferMessages.value);
    replayConnectionStatus();
  },
);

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
    if (sessionId !== previousSessionId) resetSearchState();
    // 注册表在同一轮更新中解除绑定。必须在清空旧游标前补齐尾部。
    if (!sessionId && previousSessionId) flushFinalOutput(previousSessionId);
    void sessionRuntimeController.deactivate();
    resetTerminalOutputCursor();
    if (!sessionId) {
      if (terminal && previousSessionId) {
        resetBackendSessionState({ preserveViewport: true });
        preserveViewportForNextBackendSession = true;
      }
      terminalResizeAddon.resetBackendSyncState();
      return;
    }
    if (terminal) {
      if (sessionId !== previousSessionId) {
        const preserveViewport = !previousSessionId || preserveViewportForNextBackendSession;
        preserveViewportForNextBackendSession = false;
        resetBackendSessionState({ preserveViewport });
      }
      syncTerminalRuntimeResources();
    }
  },
);

watch(
  () => [
    props.connectionState?.status,
    props.connectionState?.phase,
    props.connectionState?.detectedBaudRate,
    props.connectionState?.statusDetail,
    props.connectionState?.error?.code,
    props.connectionState?.error?.message,
    props.connectionState?.error?.detail,
  ],
  () => {
    if (props.connectionState?.status === "connecting") {
      serialBaudPresentation.resolve?.();
      serialBaudPresentation = { sessionId: "", promise: null, resolve: null };
    }
    replayConnectionStatus();
    if (["failed", "closed"].includes(props.connectionState?.status)) {
      serialBaudPresentation.resolve?.();
      serialBaudPresentation.resolve = null;
      serialBaudPresentation.promise = null;
    } else {
      void waitForSerialBaudPresentation();
    }
  },
  { immediate: true },
);

function enqueueTerminalPayload(payload) {
  const presentation = waitForSerialBaudPresentation();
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

function handleTerminalData(payload) {
  if (!payload?.kind || !terminal) return;
  const payloadState = terminalOutputPayloadState();
  const decision = classifyTerminalOutputPayload(payload, payloadState);
  if (decision.kind === "ignore") return;
  const { normalized } = decision;

  const rawBytes =
    decision.kind === "raw"
      ? (normalized.bytes ?? decodeTerminalOutputBytes(normalized.dataBase64))
      : null;
  if (trzszAddon?.processServerOutput(normalized, rawBytes)) {
    rememberTerminalOffset(normalized.endOffset);
    return;
  }
  terminalStatusAddon.release();
  // raw 路径唯一一次 base64 解码：classify 阶段无裁剪时已透传原串，且必须用
  // 跨包流式 TextDecoder 保留多字节字符，不能合并进 classify 的纯函数里。
  const rawData =
    decision.kind === "raw"
      ? terminalOutputByteDecoder.decodeBytes(rawBytes, payload.encoding)
      : normalized.data;
  if (decision.kind === "text") terminalOutputByteDecoder.reset();
  queueTerminalText(rawData);
  rememberTerminalOffset(normalized.endOffset);
}

function flushFinalOutput(sessionId = props.sessionId) {
  if (!terminal) return;
  const output = sessionRegistry.takeFinalOutput(props.activeConnection?.id, sessionId);
  if (!output) return;
  const data = remainingTerminalText(output, terminalOutputCursorSessionId, terminalOutputCursor);
  if (!data) return;
  terminalStatusAddon.release();
  queueTerminalText(data);
  if (props.sessionId === output.sessionId) rememberTerminalOffset(output.endOffset);
}

function queueTerminalText(rawData) {
  const data = morePromptCleanup.cleanOutput(rawData);
  if (data) {
    terminalOutputAddon.queue(data, { recordable: true });
    // 同步发布给脚本引擎（无订阅者时是零成本短路）。
    publishTerminalOutput(props.activeConnection?.id || "", data);
  }
}

function waitForSerialBaudPresentation() {
  const connection = props.activeConnection;
  const connectionState = props.connectionState;
  if (
    !connectionCan(connection, "serialBaudDetection") ||
    String(connection.baudRate).toLowerCase() !== "auto"
  ) {
    return null;
  }

  const sessionId = props.sessionId || connection.id || "";
  if (serialBaudPresentation.sessionId !== sessionId || !serialBaudPresentation.promise) {
    serialBaudPresentation.resolve?.();
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    serialBaudPresentation = { sessionId, promise, resolve };
  }

  // 重探测期间状态里保留着旧速率，不能据此提前展示连接结果。
  if (connectionState?.phase === "serialBaudDetection") {
    return serialBaudPresentation.promise;
  }

  const baudRate = Number(connectionState?.detectedBaudRate);
  const redetectFailed = typeof connectionState?.serialBaudError === "string" &&
    connectionState.serialBaudError.length > 0;
  if (
    (baudRate > 0 || redetectFailed) &&
    connectionState?.status === "connected" &&
    serialBaudPresentation.resolve
  ) {
    if (!redetectFailed) terminalStatusAddon.write("connected");
    const presentation = serialBaudPresentation;
    const resolve = presentation.resolve;
    presentation.resolve = null;
    void terminalOutputAddon
      .waitForFlush()
      .then(() => {
        presentation.promise = null;
        resolve();
      })
      .catch((error) => {
        logger.error("terminal.serial_baud_status.write_failed", error);
        presentation.promise = null;
        resolve();
      });
  }
  return serialBaudPresentation.promise;
}

function syncTerminalRuntimeResources() {
  applyRuntimePresentation();
  backgroundSuspender.sync(isForegroundRuntime());
  if (isForegroundRuntime()) {
    // 仅前台面板挂窗口级拖放监听：后台面板attach 会被 shouldListen 拦截（幂等）
    void terminalDragDrop.attachDragDropListener();
  } else {
    // 后台面板摘掉窗口级拖放监听，避免 N 个会话每个 drop 都被唤醒
    terminalDragDrop.detachDragDropListener();
  }
  terminalResizeAddon.observe();
  sessionRuntimeController.syncRuntimeResources();
}

onMounted(() => {
  disposed = false;
  routeViewActive = true;
  void terminalDragDrop.attachDragDropListener();
  unregisterScriptBridge = registerScriptBridge(
    props.activeConnection?.id || "",
    scriptBridgeAddon,
  );
  setupTerminal();
});

onActivated(() => {
  routeViewActive = true;
  void terminalDragDrop.attachDragDropListener();
  syncTerminalRuntimeResources();
});

onDeactivated(() => {
  routeViewActive = false;
  trzszAddon?.stopTransfer?.();
  terminalDragDrop.detachDragDropListener();
  syncTerminalRuntimeResources();
});

onBeforeUnmount(() => {
  disposed = true;
  unregisterScriptBridge?.();
  unregisterScriptBridge = null;
  backgroundSuspender.dispose();
  terminalDragDrop.disposeDragDropListener();
  void sessionRuntimeController.deactivate();
  terminalSessionRuntime?.dispose();
  terminalMount.value?.removeEventListener("wheel", handleTerminalWheel, { capture: true });
  disposeTerminalAddons();
  terminal?.dispose();
});
</script>

<template>
  <article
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
      />
      <div
        ref="terminalMount"
        class="terminal-mount ui-fill-block ui-fill-inline"
      />
    </section>
  </article>
</template>
