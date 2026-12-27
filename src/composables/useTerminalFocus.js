import { onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.js";

function shouldKeepFocus(current, recover) {
  // 隐藏面板和正在退场的弹窗可能暂时仍持有焦点。
  if (!current || current.closest("[inert]") || !current.getClientRects().length) return false;
  // 连接完成只补回丢失的焦点，不打断用户正在操作的控件。
  return (
    recover ||
    current.isContentEditable ||
    current.closest('input, textarea, select, [role="menu"], [role="dialog"], [role="alertdialog"]')
  );
}

export function useTerminalFocus({ getTerminal, isForeground, searchOpen, isConnected }) {
  let disposed = false;
  let frame = null;
  let foregroundWindow = null;
  let restoreOnFocus = false;

  function cancelPendingFocus() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    foregroundWindow?.removeEventListener("blur", rememberTerminalFocus);
    foregroundWindow?.removeEventListener("focus", restorePendingFocus);
    foregroundWindow = null;
    restoreOnFocus = false;
  }

  // 等 v-show、终端尺寸和 WebView 焦点更新后再聚焦，避免在隐藏面板上建立输入法上下文。
  function scheduleFocus(recover = false) {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      focus({ recover });
    });
  }

  function rememberTerminalFocus() {
    const input = getTerminal()?.textarea;
    restoreOnFocus = !!input && input.ownerDocument.activeElement === input;
  }

  function restorePendingFocus() {
    if (!restoreOnFocus) return;
    restoreOnFocus = false;
    // 让 WebView 先恢复原有输入控件。只补回仍然缺失的焦点。
    scheduleFocus(true);
  }

  onScopeDispose(() => {
    disposed = true;
    cancelPendingFocus();
  });

  function focus({ recover = false } = {}) {
    if (disposed || !isForeground() || modalStack.active.value || searchOpen.value) return;
    const terminal = getTerminal();
    const input = terminal?.textarea;
    if (!input?.isConnected) return;

    const doc = input.ownerDocument;
    const { activeElement: current, body } = doc;
    // 只监听前台会话，切回应用时保留用户离开前的焦点归属。
    if (!foregroundWindow) {
      foregroundWindow = doc.defaultView;
      foregroundWindow.addEventListener("blur", rememberTerminalFocus);
      foregroundWindow.addEventListener("focus", restorePendingFocus);
    }
    if (!doc.hasFocus()) {
      restoreOnFocus = true;
      return;
    }
    if (!input.getClientRects().length || input.closest("[inert]")) return;
    if (current === input) {
      // WebView 可能保留 activeElement，却未向 xterm 派发恢复焦点事件。
      // 仅在两者明确失同步时重新建立焦点，避免打断正在进行的组合输入。
      if (terminal.element.classList.contains("focus")) return;
      // xterm 的 blur 会清空 textarea，导致稍后提交的组合文本丢失。
      if (input.parentElement?.querySelector(".composition-view.active")) return;
      terminal.blur();
      if (doc.activeElement === body) focus({ recover: true });
      return;
    }
    if (current !== body && shouldKeepFocus(current, recover)) return;
    terminal.focus();
  }

  watch(
    [isForeground, modalStack.active, isConnected],
    ([foreground, modal, connected], [wasForeground, previousModal, wasConnected]) => {
      if (!foreground || modal) {
        cancelPendingFocus();
        return;
      }
      if (!wasForeground || previousModal) scheduleFocus();
      else if (connected && !wasConnected) scheduleFocus(true);
    },
    { immediate: true, flush: "post" },
  );

  return focus;
}
