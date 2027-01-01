import { onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.js";
import { registerSessionInputSurface } from "../services/sessionFocusRegistry.js";

export function shouldKeepSessionFocus(current, recover = false) {
  if (!current || current === current.ownerDocument?.documentElement) return false;
  if (current.closest?.("[inert], [hidden]")) return false;
  if (typeof current.getClientRects === "function" && !current.getClientRects().length)
    return false;
  // recover=true 是弱恢复：只填补丢失焦点，保留任何可见控件；recover=false 是显式聚焦意图。
  return recover;
}

function focusWithin(element, target) {
  if (!element || !target) return false;
  return element === target || !!element.contains?.(target);
}

// 会话键盘输入面（终端、RDP、VNC）的焦点策略：
// 只响应前台切换与连接成功（在 post-flush DOM 可见性提交后直接同步聚焦），
// 弹窗关闭的焦点交接由 modalFocusManager 单点负责，这里不监听模态栈。
export function useSessionInputFocus({
  getElement,
  focusElement,
  isForeground,
  isBlocked = () => false,
  isConnected = () => true,
  onWindowBlur,
  sessionId,
}) {
  let disposed = false;
  let foregroundWindow = null;
  let pendingWindowRestore = false;

  function detachWindowListeners() {
    foregroundWindow?.removeEventListener("blur", handleWindowBlur);
    foregroundWindow?.removeEventListener("focus", handleWindowFocus);
    foregroundWindow = null;
  }

  function handleWindowBlur() {
    const input = getElement();
    pendingWindowRestore = focusWithin(input, input?.ownerDocument?.activeElement);
    onWindowBlur?.();
  }

  function handleWindowFocus() {
    if (!pendingWindowRestore) return;
    pendingWindowRestore = false;
    focus({ recover: true });
  }

  function ensureWindowListeners(input) {
    const view = input?.ownerDocument?.defaultView || globalThis.window;
    if (!view?.addEventListener || foregroundWindow === view) return;
    detachWindowListeners();
    foregroundWindow = view;
    view.addEventListener("blur", handleWindowBlur);
    view.addEventListener("focus", handleWindowFocus);
  }

  function focus({ recover = false } = {}) {
    if (disposed || !isForeground() || modalStack.active.value || isBlocked()) return false;
    const input = getElement();
    if (!input?.isConnected || input.closest?.("[inert]") || !input.getClientRects().length) {
      return false;
    }

    const doc = input.ownerDocument;
    ensureWindowListeners(input);
    if (doc.hasFocus && !doc.hasFocus()) {
      pendingWindowRestore = true;
      return false;
    }

    const current = doc.activeElement;
    if (current === input) return true;
    if (current !== doc.body && shouldKeepSessionFocus(current, recover)) return false;
    focusElement(input);
    return true;
  }

  const unregisterSurface = sessionId
    ? registerSessionInputSurface(typeof sessionId === "function" ? sessionId : () => sessionId, {
        focus,
        isForeground,
        getElement,
      })
    : null;

  ensureWindowListeners(getElement());

  onScopeDispose(() => {
    disposed = true;
    unregisterSurface?.();
    pendingWindowRestore = false;
    detachWindowListeners();
  });

  watch(
    [isForeground, isConnected, isBlocked],
    ([foreground, connected, blocked], [wasForeground, wasConnected]) => {
      if (!foreground || blocked) {
        pendingWindowRestore = false;
        return;
      }
      if (!wasForeground || (connected && !wasConnected)) focus({ recover: true });
    },
    { immediate: true, flush: "post" },
  );

  return focus;
}
