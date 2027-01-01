import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { Crop, Move, Scaling } from "@lucide/vue";
import { useToasts } from "./useToasts.js";
import { modalStack } from "./modalStack.js";
import { useSessionInputFocus } from "./useSessionInputFocus.js";

const SCALE_MODES = ["fit", "none", "clip"];
const SCALE_MODE_ICONS = { fit: Scaling, none: Move, clip: Crop };

// VNC（VncDesktopPane）与 RDP（RdpDesktopPane）桌面面板共用的协议无关壳层逻辑：
// 连接状态浮层（标题/描述/提交）、缩放模式本地覆盖循环、全屏切换、
// 本地剪贴板发送。协议差异全部经参数注入：
// - protocol（"vnc" / "rdp"）推导 i18n key 前缀（vncDesktop./rdpDesktop.、
//   terminal.connectionConnectingVnc/Rdp、connectionDialog.*.scaleModes）；
// - connected / sessionError 为协议层响应式状态（rfbConnected+rfbError /
//   bridgeConnected+bridgeError）；closedDescription 仅 RDP 提供（桥断开原因）；
// - credentialsPrompt + onCredentialsSubmit 仅 VNC 提供（noVNC 凭证请求弹层），
//   不提供时浮层永不进入 credentials 分支；
// - getCurrentScaleMode 给出协议层当前生效的缩放模式（VNC 读 rfb 实例标志位，
//   RDP 取 profile computed），返回 "" 表示当前不可切换（如 rfb 尚未建立）；
// - onScaleModeChange 把新生效的模式同步到协议层（VNC 写 rfb 实例；RDP 靠 CSS
//   类名响应 effectiveScaleMode，无需回调）。
export function useRemoteDesktopPane({
  protocol,
  props,
  emit,
  logger,
  connected,
  sessionError,
  credentialsPrompt = null,
  closedDescription = null,
  scaleMode,
  getCurrentScaleMode,
  onScaleModeChange = null,
  fullscreenTarget,
  canSendClipboard,
  sendClipboardText,
  onCredentialsSubmit = null,
  getInputElement = () => null,
  onReleaseInputs = null,
  onWindowBlurInputs = null,
}) {
  const { t, te } = useI18n();
  const { showToast } = useToasts();

  const passwordInput = ref("");
  const protocolTitle = `${protocol[0].toUpperCase()}${protocol.slice(1)}`;

  const connectionStatus = computed(() => props.connectionState?.status || "idle");

  // IPC 状态和 WebSocket 消息可能乱序。已连接的桥由自身 close 回调收尾，
  // 短超时兜底；重连或组件卸载时取消旧定时器，避免误关新桥。
  function watchBridge(getUrl, connect, destroy) {
    watch(
      [connectionStatus, getUrl],
      ([status, url], previous, onCleanup) => {
        if (status === "connected" && url) {
          if ((previous?.[1] || connected.value) && previous?.[1] !== url) destroy();
          void connect();
          return;
        }
        if (status === "connecting") {
          sessionError.value = "";
          if (closedDescription) closedDescription.value = "";
        }
        if (connected.value && (status === "closed" || status === "failed")) {
          const timer = setTimeout(() => {
            if (connected.value) destroy();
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
    const host = props.activeConnection?.host || props.activeConnection?.name || "-";
    const port = props.activeConnection?.port ? `:${props.activeConnection.port}` : "";
    return `${host}${port}`;
  });

  const failureLabel = computed(() => {
    const error = props.connectionState?.error;
    if (!error) return "";
    const code = error.code || "unknown";
    const key = `connectionErrors.${code}`;
    return te(key) ? t(key, error.args || {}) : error.detail || t("connectionErrors.unknown");
  });

  const failureDetail = computed(() => {
    const detail = props.connectionState?.error?.detail || props.connectionState?.statusDetail;
    return typeof detail === "string" ? detail.trim() : "";
  });

  // 单一状态浮层：优先级 凭证请求 > 协议层错误 > 连接中 > 失败 > 已断开。
  const overlayKind = computed(() => {
    if (credentialsPrompt?.value) return "credentials";
    if (sessionError.value) return "error";
    if (connectionStatus.value === "connecting") return "connecting";
    if (connectionStatus.value === "failed") return "failed";
    if (connectionStatus.value === "closed" && !connected.value) return "closed";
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
        return sessionError.value;
      case "connecting":
        return endpointLabel.value;
      case "failed":
        return failureDetail.value;
      case "closed":
        return closedDescription?.value || props.connectionState?.statusDetail || "";
      default:
        return "";
    }
  });

  // 仅当服务器挑战类型确实包含 password 时才渲染密码框，避免纯 username 等提示多出密码输入。
  const overlayNeedsPassword = computed(
    () =>
      overlayKind.value === "credentials" &&
      Boolean(credentialsPrompt?.value?.types?.includes("password")),
  );

  function retryConnection(options = {}) {
    sessionError.value = "";
    emit("retryConnection", options);
  }

  function handleOverlaySubmit() {
    if (overlayKind.value === "credentials") {
      onCredentialsSubmit?.();
      return;
    }
    retryConnection();
  }

  // 工具条循环切换的本地缩放覆盖；profile 的 scaleMode 变化时清空回退。
  const scaleModeLocal = ref("");

  const effectiveScaleMode = computed(() => scaleModeLocal.value || scaleMode.value);

  const scaleModeLabel = computed(() =>
    t(`connectionDialog.${protocol}.scaleModes.${effectiveScaleMode.value}`),
  );

  const scaleModeIcon = computed(() => SCALE_MODE_ICONS[effectiveScaleMode.value] || Scaling);

  const focusDesktop = useSessionInputFocus({
    getElement: getInputElement,
    isForeground: () => props.foreground !== false,
    isBlocked: () => Boolean(overlayKind.value),
    isConnected: () => connected.value,
    onWindowBlur: onWindowBlurInputs || undefined,
    sessionId: () => props.frontendSessionId,
  });

  // 切后台、弹窗或本地浮层打开时释放远端按住的键鼠；回到前台恢复由 useSessionInputFocus 负责，
  // 本地浮层关闭后的桌面回焦只在这里监听一次，不污染通用输入面的搜索框焦点策略。
  watch(
    [() => props.foreground !== false, () => modalStack.active.value, overlayKind],
    ([foreground, modal, overlay]) => {
      if (foreground && modal === null && !overlay) return;
      onReleaseInputs?.();
    },
  );

  watch(overlayKind, (kind, previous) => {
    if (!kind && previous) focusDesktop({ force: false });
  });

  function cycleScaleMode() {
    const current = scaleModeLocal.value || getCurrentScaleMode();
    if (!current) return;
    const next = SCALE_MODES[(SCALE_MODES.indexOf(current) + 1) % SCALE_MODES.length];
    scaleModeLocal.value = next;
    onScaleModeChange?.(next);
    focusDesktop();
  }

  watch(scaleMode, (mode) => {
    scaleModeLocal.value = "";
    onScaleModeChange?.(mode);
  });

  function toggleFullscreen() {
    const target = fullscreenTarget.value;
    if (!target) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
    } else {
      void target.requestFullscreen?.();
    }
    focusDesktop();
  }

  async function sendLocalClipboard() {
    if (!canSendClipboard()) return;
    try {
      const text = await readText();
      if (text) sendClipboardText(text);
    } catch (error) {
      logger.warn("clipboard.read.failed", error);
      showToast({ type: "error", title: t(`${protocol}Desktop.clipboardSendFailed`) });
    } finally {
      focusDesktop();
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
    focusDesktop,
  };
}
