import { computed, ref, watch } from "vue";
import type { Component, Ref } from "vue";
import { useI18n } from "vue-i18n";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { Crop, Move, Scaling } from "@lucide/vue";
import { useToasts } from "./useToasts.ts";
import { modalStack } from "./modalStack.ts";
import { useSessionInputFocus } from "./useSessionInputFocus.ts";
import { localizeConnectionError } from "../services/ipc/errors.ts";

export type RemoteDesktopProtocol = "vnc" | "rdp";
export type ScaleMode = "fit" | "none" | "clip";
type OverlayKind = "credentials" | "error" | "connecting" | "failed" | "closed" | null;

export interface RemoteDesktopConnectionError {
  code?: string;
  detail?: string;
  args?: Record<string, unknown>;
}

export interface RemoteDesktopConnectionState {
  status?: string;
  phase?: string | null;
  statusDetail?: string | null;
  error?: RemoteDesktopConnectionError | null;
}

export interface RemoteDesktopCredentialsPrompt {
  types: string[];
}

export interface RemoteDesktopPaneOptions {
  protocol: RemoteDesktopProtocol;
  state: {
    connectionState: Readonly<Ref<RemoteDesktopConnectionState | null | undefined>>;
    foreground: Readonly<Ref<boolean>>;
    frontendSessionId: Readonly<Ref<string>>;
    connectionInfo: Readonly<
      Ref<{ host?: string; name?: string; port?: string | number } | null | undefined>
    >;
    connected: Ref<boolean>;
    sessionError: Ref<string>;
    closedDescription?: Ref<string>;
    credentialsPrompt?: Ref<RemoteDesktopCredentialsPrompt | null>;
  };
  scale: {
    mode: Readonly<Ref<ScaleMode>>;
    getCurrentMode: () => ScaleMode | "";
    onModeChange?: (mode: ScaleMode) => void;
    fullscreenTarget: Ref<HTMLElement | null>;
  };
  clipboard: {
    canSendLocal: () => boolean;
    sendLocalText: (text: string) => void;
    canWriteRemote?: () => boolean;
    writeRemoteText: (text: string) => Promise<unknown>;
  };
  input?: {
    getElement?: () => HTMLElement | null;
    onRelease?: () => void;
    onWindowBlur?: () => void;
  };
  wheel: {
    accumulator: { feed: (event: WheelEvent) => void };
    isTrustedOnly?: boolean;
    stopPropagation?: boolean;
    canScroll?: () => boolean;
  };
  ctrlAltDel: {
    send: () => void;
    canSend?: () => boolean;
  };
  logger: {
    warn: (event: string, detail?: unknown) => void;
  };
  onRetryConnection: (options?: Record<string, unknown>) => void;
  onCredentialsSubmit?: () => void;
}

const SCALE_MODES: readonly ScaleMode[] = ["fit", "none", "clip"];
const SCALE_MODE_ICONS: Record<ScaleMode, Component> = { fit: Scaling, none: Move, clip: Crop };

// 协议无关壳层与输入生命周期；RFB/桥接差异仅经 options 回调与开关注入。
export function useRemoteDesktopPane(options: RemoteDesktopPaneOptions) {
  const { protocol, state, scale, clipboard, input, wheel } = options;
  const { t, te } = useI18n();
  const { showToast } = useToasts();

  const passwordInput = ref("");
  const protocolTitle = protocol === "vnc" ? "Vnc" : "Rdp";

  const connectionStatus = computed(() => state.connectionState.value?.status || "idle");

  function watchBridge(
    getUrl: () => string | undefined,
    connect: () => void | Promise<void>,
    destroy: () => void,
  ): void {
    watch(
      [connectionStatus, getUrl],
      ([status, url], previous, onCleanup) => {
        if (status === "connected" && url) {
          if ((previous?.[1] || state.connected.value) && previous?.[1] !== url) destroy();
          void connect();
          return;
        }
        if (status === "connecting") {
          state.sessionError.value = "";
          if (state.closedDescription) state.closedDescription.value = "";
        }
        if (state.connected.value && (status === "closed" || status === "failed")) {
          const timer = setTimeout(() => {
            if (state.connected.value) destroy();
          }, 500);
          onCleanup(() => clearTimeout(timer));
          return;
        }
        destroy();
      },
      { immediate: true },
    );
  }

  const endpointLabel = computed(() => {
    const connection = state.connectionInfo.value;
    const host = connection?.host || connection?.name || "-";
    const port = connection?.port ? `:${connection.port}` : "";
    return `${host}${port}`;
  });

  const failureLabel = computed(() => {
    const error = state.connectionState.value?.error;
    return error ? localizeConnectionError(t, te, error) : "";
  });

  const failureDetail = computed(() => {
    const connectionState = state.connectionState.value;
    const detail = connectionState?.error?.detail || connectionState?.statusDetail;
    return typeof detail === "string" ? detail.trim() : "";
  });

  // 单一状态浮层：优先级 凭证请求 > 协议层错误 > 连接中 > 失败 > 已断开。
  const overlayKind = computed<OverlayKind>(() => {
    if (state.credentialsPrompt?.value) return "credentials";
    if (state.sessionError.value) return "error";
    if (connectionStatus.value === "connecting") return "connecting";
    if (connectionStatus.value === "failed") return "failed";
    if (connectionStatus.value === "closed" && !state.connected.value) return "closed";
    return null;
  });

  const overlayTitle = computed(() => {
    switch (overlayKind.value) {
      case "credentials":
        return t("remoteDesktop.credentialsTitle");
      case "error":
        return t("remoteDesktop.connectionError");
      case "connecting":
        return t(`terminal.connectionConnecting${protocolTitle}`);
      case "failed":
        return failureLabel.value || t("connectionErrors.unknown");
      case "closed":
        return t("remoteDesktop.sessionClosed");
      default:
        return "";
    }
  });

  const overlayDescription = computed(() => {
    switch (overlayKind.value) {
      case "credentials":
        return t("remoteDesktop.credentialsDescription");
      case "error":
        return state.sessionError.value;
      case "connecting":
        return endpointLabel.value;
      case "failed":
        return failureDetail.value;
      case "closed":
        return state.closedDescription?.value || state.connectionState.value?.statusDetail || "";
      default:
        return "";
    }
  });

  // 仅当服务器挑战类型确实包含 password 时才渲染密码框，避免纯 username 等提示多出密码输入。
  const overlayNeedsPassword = computed(
    () =>
      overlayKind.value === "credentials" &&
      Boolean(state.credentialsPrompt?.value?.types.includes("password")),
  );

  function retryConnection(retryOptions: Record<string, unknown> = {}): void {
    state.sessionError.value = "";
    options.onRetryConnection(retryOptions);
  }

  function handleOverlaySubmit(): void {
    if (overlayKind.value === "credentials") {
      options.onCredentialsSubmit?.();
      return;
    }
    retryConnection();
  }

  // 工具条循环切换的本地缩放覆盖；profile 的 scaleMode 变化时清空回退。
  const scaleModeLocal = ref<ScaleMode | "">("");
  const effectiveScaleMode = computed<ScaleMode>(() => scaleModeLocal.value || scale.mode.value);
  const scaleModeLabel = computed(() =>
    t(`connectionDialog.${protocol}.scaleModes.${effectiveScaleMode.value}`),
  );
  const scaleModeIcon = computed<Component>(
    () => SCALE_MODE_ICONS[effectiveScaleMode.value] || Scaling,
  );

  const createInputFocus = useSessionInputFocus as unknown as (focusOptions: {
    getElement: () => HTMLElement | null;
    isForeground: () => boolean;
    isBlocked: () => boolean;
    isConnected: () => boolean;
    onWindowBlur?: () => void;
    sessionId: () => string;
  }) => (focusOptions?: { force?: boolean }) => boolean;
  const focusDesktop = createInputFocus({
    getElement: input?.getElement || (() => null),
    isForeground: () => state.foreground.value !== false,
    isBlocked: () => Boolean(overlayKind.value),
    isConnected: () => state.connected.value,
    onWindowBlur: input?.onWindowBlur,
    sessionId: () => state.frontendSessionId.value,
  }) as (focusOptions?: { force?: boolean }) => boolean;

  // 切后台、弹窗或本地浮层打开时释放远端按住的键鼠，避免焦点离开后残留按下状态。
  watch(
    [() => state.foreground.value !== false, () => modalStack.active.value, overlayKind],
    ([isForeground, modal, overlay]) => {
      if (isForeground && modal === null && !overlay) return;
      input?.onRelease?.();
    },
  );

  watch(overlayKind, (kind, previous) => {
    if (!kind && previous) focusDesktop({ force: false });
  });

  function cycleScaleMode(): void {
    const current = scaleModeLocal.value || scale.getCurrentMode();
    if (!current) return;
    const next = SCALE_MODES[(SCALE_MODES.indexOf(current) + 1) % SCALE_MODES.length];
    scaleModeLocal.value = next;
    scale.onModeChange?.(next);
    focusDesktop();
  }

  watch(scale.mode, (mode) => {
    scaleModeLocal.value = "";
    scale.onModeChange?.(mode);
  });

  function toggleFullscreen(): void {
    const target = scale.fullscreenTarget.value;
    if (!target) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
    } else {
      void target.requestFullscreen?.();
    }
    focusDesktop();
  }

  async function sendLocalClipboard(): Promise<void> {
    if (!clipboard.canSendLocal()) return;
    try {
      const text = await readText();
      if (text) clipboard.sendLocalText(text);
    } catch (error) {
      options.logger.warn("clipboard.read.failed", error);
      showToast({ type: "error", title: t(`${protocol}Desktop.clipboardSendFailed`) });
    } finally {
      focusDesktop();
    }
  }

  async function writeRemoteClipboard(text: string): Promise<void> {
    if (!text || clipboard.canWriteRemote?.() === false) return;
    try {
      await clipboard.writeRemoteText(text);
    } catch (error) {
      options.logger.warn("clipboard.write.failed", error);
    }
  }

  function sendCtrlAltDel(): void {
    if (!state.connected.value || state.foreground.value === false) return;
    if (options.ctrlAltDel.canSend?.() === false) return;
    options.ctrlAltDel.send();
    focusDesktop();
  }

  function handleDesktopWheel(event: WheelEvent): void {
    if (wheel.isTrustedOnly && !event.isTrusted) return;
    if (!state.connected.value || state.foreground.value === false) return;
    if (wheel.canScroll?.() === false) return;
    // 横向滚动不占用垂直滚轮累积器，避免横滚误触发垂直脉冲。
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    if (wheel.stopPropagation) event.stopPropagation();
    wheel.accumulator.feed(event);
  }

  function markUnexpectedDisconnect(clean: boolean | undefined, wasConnected: boolean): void {
    // 后端桥断开时会同步置 closed；这里只补充后端仍认为 connected 的异常通道断开。
    if (!clean && wasConnected && connectionStatus.value === "connected") {
      state.sessionError.value = t(`${protocol}Desktop.disconnectedUnexpectedly`);
    }
  }

  return {
    passwordInput,
    watchBridge,
    connectionStatus,
    endpointLabel,
    overlayKind,
    overlayTitle,
    overlayDescription,
    overlayNeedsPassword,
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
  };
}
