import { isVisibleFocusTarget } from "../utils/focusTarget.ts";

export interface SessionFocusElement {
  isConnected?: boolean;
  ownerDocument?: Document | null;
  contains?(node: unknown): boolean;
  focus?(options?: FocusOptions): void;
  blur?(): void;
}

interface SessionFocusControllerOptions {
  getElement: () => SessionFocusElement | null | undefined;
  focusElement?: (el: SessionFocusElement) => unknown;
  isForeground: () => boolean;
  isConnected?: () => boolean;
  isBlocked?: () => boolean;
  isModalOpen?: () => boolean;
  isVisible?: (el: unknown) => boolean;
  onWindowBlur?: () => void;
}

type FocusAttempt = "focused" | "window-unfocused" | "deferred" | "yielded";

// 会话输入面焦点状态机：pendingFocus 只在 DOM 确认焦点落地后清除。
// 模态、搜索等阻塞层打开即接管焦点所有权并取消未交付意图，关闭时由各自的回焦路径显式归还。
export function createSessionFocusController({
  getElement,
  focusElement = (el) => el.focus?.({ preventScroll: true }),
  isForeground,
  isConnected = () => true,
  isBlocked = () => false,
  isModalOpen = () => false,
  isVisible = isVisibleFocusTarget,
  onWindowBlur,
}: SessionFocusControllerOptions) {
  let active = true;
  let disposed = false;
  let prevForeground = false;
  let prevConnected = false;
  let pendingFocus: boolean | null = null;
  let restoreOnWindowFocus = false;

  function activeElementInside(): SessionFocusElement | null {
    const input = getElement();
    const current = input?.ownerDocument?.activeElement as SessionFocusElement | null | undefined;
    return input && current && (current === input || input.contains?.(current)) ? current : null;
  }

  function attemptFocus(force: boolean): FocusAttempt {
    if (disposed || !active || !isForeground() || isModalOpen() || isBlocked()) return "yielded";
    const input = getElement();
    if (!input || !isVisible(input)) return "deferred";

    const doc = input?.ownerDocument;
    if (!doc) return "deferred";
    if (doc.hasFocus && !doc.hasFocus()) {
      restoreOnWindowFocus = true;
      return "window-unfocused";
    }

    const current = doc.activeElement as SessionFocusElement | null;
    if (current === input || (current && input.contains?.(current))) return "focused";
    if (
      !force &&
      current &&
      current !== doc.body &&
      current !== doc.documentElement &&
      isVisible(current)
    ) {
      return "yielded";
    }
    focusElement(input);
    const landed = doc.activeElement as SessionFocusElement | null;
    return landed === input || Boolean(landed && input.contains?.(landed)) ? "focused" : "deferred";
  }

  function deliverPendingFocus(): void {
    if (pendingFocus === null) return;
    const result = attemptFocus(pendingFocus);
    // 可见控件已接管焦点或已成功落地时结束意图；窗口/可见性未就绪则保留等待后续事件核对。
    if (result !== "deferred" && result !== "window-unfocused") pendingFocus = null;
  }

  function sync() {
    if (disposed) return;
    const foreground = active && isForeground();
    const connected = isConnected();
    const blocked = isBlocked();
    const modalOpen = isModalOpen();

    if (!foreground || blocked || modalOpen) {
      pendingFocus = null;
      if (!foreground || blocked) {
        restoreOnWindowFocus = false;
        activeElementInside()?.blur?.();
      }
    } else if (!prevForeground) {
      // 进入前台是显式导航，覆盖导航按钮残留焦点；连接建立仅弱恢复。
      pendingFocus = true;
    } else if (connected && !prevConnected && pendingFocus === null) {
      pendingFocus = false;
    }

    prevForeground = foreground;
    prevConnected = connected;
    deliverPendingFocus();
  }

  return {
    sync,
    focus({ force = true }: { force?: boolean } = {}): boolean {
      const result = attemptFocus(force);
      if (result === "focused") pendingFocus = null;
      return result === "focused";
    },
    activate() {
      if (disposed || active) return;
      active = true;
      sync();
    },
    deactivate() {
      if (disposed || !active) return;
      active = false;
      pendingFocus = null;
      restoreOnWindowFocus = false;
      prevForeground = false;
      activeElementInside()?.blur?.();
    },
    windowBlur() {
      if (disposed) return;
      restoreOnWindowFocus = Boolean(active && isForeground() && activeElementInside());
      onWindowBlur?.();
    },
    windowFocus() {
      if (disposed || !restoreOnWindowFocus) return;
      restoreOnWindowFocus = false;
      // 窗口回焦只弱恢复；窗口内部已有其它可见控件持焦时不抢回。
      pendingFocus = false;
      deliverPendingFocus();
    },
    dispose() {
      disposed = true;
      pendingFocus = null;
      restoreOnWindowFocus = false;
    },
  };
}
