import { isVisibleFocusTarget } from "../utils/focusTarget.ts";

export interface SessionFocusElement {
  isConnected?: boolean;
  ownerDocument?: Document | null;
  contains?: (node: unknown) => boolean;
  focus?: (options?: FocusOptions) => void;
  blur?: () => void;
}

export interface SessionFocusControllerOptions {
  getElement: () => SessionFocusElement | null | undefined;
  focusElement?: (el: SessionFocusElement) => unknown;
  isForeground: () => boolean;
  isConnected?: () => boolean;
  isBlocked?: () => boolean;
  isModalOpen?: () => boolean;
  isVisible?: (el: unknown) => boolean;
  onWindowBlur?: () => void;
}

// 会话输入面焦点状态机：所有事件源（挂载、前后台、连接、KeepAlive、窗口焦点）只改写状态后
// 统一经 sync() 求值，不在各事件回调里各自调 focus。force=false 弱恢复不抢可见控件。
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
  let prevForeground = false;
  let prevConnected = false;
  let restoreOnWindowFocus = false;
  let disposed = false;

  function activeElementInside(): SessionFocusElement | null {
    const input = getElement();
    const current = input?.ownerDocument?.activeElement as SessionFocusElement | null | undefined;
    return input && current && (current === input || input.contains?.(current)) ? current : null;
  }

  function focus({ force = true }: { force?: boolean } = {}): boolean {
    if (disposed || !active || !isForeground() || isModalOpen() || isBlocked()) return false;
    const input = getElement();
    if (!input || !isVisible(input)) return false;

    const doc = input.ownerDocument;
    if (doc?.hasFocus && !doc.hasFocus()) {
      restoreOnWindowFocus = true;
      return false;
    }

    const current = doc?.activeElement;
    if (current === input) return true;
    if (!force && current !== doc?.body && isVisible(current)) return false;
    focusElement(input);
    return true;
  }

  function sync() {
    if (disposed) return;
    const foreground = active && isForeground();
    const connected = isConnected();
    const blocked = isBlocked();

    if (!foreground || blocked) {
      restoreOnWindowFocus = false;
      if (!foreground) activeElementInside()?.blur?.();
    } else if (!prevForeground || (connected && !prevConnected)) {
      // 进入前台是显式导航，覆盖导航按钮残留焦点；已在前台的连接建立仅弱恢复，不抢用户当前控件。
      focus({ force: !prevForeground });
    }

    prevForeground = foreground;
    prevConnected = connected;
  }

  return {
    focus,
    sync,
    activate() {
      if (disposed || active) return;
      active = true;
      sync();
    },
    deactivate() {
      if (disposed || !active) return;
      active = false;
      restoreOnWindowFocus = false;
      prevForeground = false;
      activeElementInside()?.blur?.();
    },
    windowBlur() {
      if (disposed) return;
      restoreOnWindowFocus = Boolean(activeElementInside());
      onWindowBlur?.();
    },
    windowFocus() {
      if (disposed || !restoreOnWindowFocus) return;
      restoreOnWindowFocus = false;
      focus({ force: false });
    },
    dispose() {
      disposed = true;
      restoreOnWindowFocus = false;
    },
  };
}
