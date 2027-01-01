import { onActivated, onDeactivated, onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.js";
import { registerSessionInputSurface } from "../services/sessionFocusRegistry.js";
import { isVisibleFocusTarget } from "../utils/focusTarget.js";

// 会话键盘输入面的焦点策略：默认 force=true 显式聚焦；force=false 为弱恢复，
// 只填补丢失的焦点，不抢当前可见控件。弹窗关闭回焦由 modalFocusManager 统一负责。
export function useSessionInputFocus({
  getElement,
  focusElement = (el) => el.focus({ preventScroll: true }),
  isForeground,
  isBlocked = () => false,
  isConnected = () => true,
  onWindowBlur,
  sessionId,
}) {
  let disposed = false;
  let pendingWindowRestore = false;
  const view = globalThis.window || getElement()?.ownerDocument?.defaultView;
  const windowEvents = new AbortController();

  function blurOwnFocus() {
    const input = getElement();
    const active = input?.ownerDocument?.activeElement;
    if (active && (active === input || input.contains?.(active))) active.blur?.();
  }

  function focus({ force = true } = {}) {
    if (disposed || !isForeground() || modalStack.active.value || isBlocked()) return false;
    const input = getElement();
    if (!input || !isVisibleFocusTarget(input)) return false;

    const doc = input.ownerDocument;
    if (doc.hasFocus && !doc.hasFocus()) {
      pendingWindowRestore = true;
      return false;
    }

    const current = doc.activeElement;
    if (current === input) return true;
    if (!force && current !== doc.body && isVisibleFocusTarget(current)) return false;
    focusElement(input);
    return true;
  }

  if (view?.addEventListener) {
    view.addEventListener(
      "blur",
      () => {
        const input = getElement();
        const active = input?.ownerDocument?.activeElement;
        pendingWindowRestore = !!input && (active === input || input.contains?.(active));
        onWindowBlur?.();
      },
      { signal: windowEvents.signal },
    );
    view.addEventListener(
      "focus",
      () => {
        if (!pendingWindowRestore) return;
        pendingWindowRestore = false;
        focus({ force: false });
      },
      { signal: windowEvents.signal },
    );
  }

  const unregisterSurface = sessionId
    ? registerSessionInputSurface({
        sessionId: typeof sessionId === "function" ? sessionId : () => sessionId,
        focus,
        isForeground,
      })
    : null;

  // KeepAlive 路由页停用时不改变 props.foreground 也不销毁作用域，需靠激活钩子补回输入面焦点。
  onDeactivated(() => {
    pendingWindowRestore = false;
    blurOwnFocus();
  });

  onActivated(() => {
    if (isForeground()) focus({ force: false });
  });

  onScopeDispose(() => {
    disposed = true;
    unregisterSurface?.();
    windowEvents.abort();
  });

  watch(
    [isForeground, isConnected, isBlocked],
    ([foreground, connected, blocked], [wasForeground, wasConnected] = []) => {
      if (!foreground || blocked) {
        pendingWindowRestore = false;
        if (!foreground) blurOwnFocus();
        return;
      }
      // 只在前台切换或连接建立时弱恢复；isBlocked 解除（如搜索框关闭）的聚焦交还由调用方决定。
      if (!wasForeground || (connected && !wasConnected)) focus({ force: false });
    },
    { immediate: true, flush: "post" },
  );

  return focus;
}
