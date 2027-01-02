import { isVisibleFocusTarget } from "../utils/focusTarget.ts";

export interface SessionFocusElement {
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

type FocusIntent = "strong" | "weak";
type FocusAttempt = "focused" | "retry" | "yielded";

function isWithin(input: SessionFocusElement, node: unknown): boolean {
  return Boolean(node && (node === input || input.contains?.(node)));
}

// 会话输入面焦点状态机：pendingFocus 只在 DOM 确认焦点落地、被其它可见控件接管或显式放弃时清除。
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
  let pendingFocus: FocusIntent | null = null;

  function activeElementInside(): SessionFocusElement | null {
    const input = getElement();
    if (!input) return null;
    const current = input.ownerDocument?.activeElement;
    return isWithin(input, current) ? (current as SessionFocusElement) : null;
  }

  function attemptFocus(force: boolean): FocusAttempt {
    if (disposed || !active || !isForeground() || isModalOpen() || isBlocked()) return "yielded";
    const input = getElement();
    if (!input || !isVisible(input)) return "retry";

    const doc = input.ownerDocument;
    if (!doc || (doc.hasFocus && !doc.hasFocus())) return "retry";

    const current = doc.activeElement;
    if (isWithin(input, current)) return "focused";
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
    return isWithin(input, doc.activeElement) ? "focused" : "retry";
  }

  function deliverPendingFocus(): void {
    if (pendingFocus === null) return;
    if (attemptFocus(pendingFocus === "strong") !== "retry") pendingFocus = null;
  }

  function sync() {
    if (disposed) return;
    const foreground = active && isForeground();
    const connected = isConnected();
    const inputBlocked = isBlocked();

    if (!foreground || inputBlocked || isModalOpen()) {
      pendingFocus = null;
      if (!foreground || inputBlocked) activeElementInside()?.blur?.();
    } else if (!prevForeground) {
      // 进入前台是显式导航，覆盖导航按钮残留焦点；连接建立仅弱恢复。
      pendingFocus = "strong";
    } else if (connected && !prevConnected && pendingFocus === null) {
      pendingFocus = "weak";
    }

    prevForeground = foreground;
    prevConnected = connected;
    deliverPendingFocus();
  }

  return {
    sync,
    focus({ force = true }: { force?: boolean } = {}): boolean {
      const focused = attemptFocus(force) === "focused";
      if (focused) pendingFocus = null;
      return focused;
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
      prevForeground = false;
      activeElementInside()?.blur?.();
    },
    windowBlur() {
      if (disposed) return;
      // 浏览器在窗口 blur 时可能已把 activeElement 清到 body，因此仅在输入面持焦时挂起弱恢复。
      if (active && isForeground() && activeElementInside()) pendingFocus = "weak";
      onWindowBlur?.();
    },
    windowFocus() {
      if (disposed || pendingFocus === null) return;
      // 窗口回焦只弱恢复；窗口内部已有其它可见控件持焦时不抢回。
      pendingFocus = "weak";
      deliverPendingFocus();
    },
    dispose() {
      disposed = true;
      pendingFocus = null;
    },
  };
}
