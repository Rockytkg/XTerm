import { nextTick, watch } from "vue";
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
  function focus({ recover = false } = {}) {
    if (!isForeground() || modalStack.active.value || searchOpen.value) return;
    const terminal = getTerminal();
    const input = terminal?.textarea;
    if (!input?.isConnected) return;

    const { activeElement: current, body } = input.ownerDocument;
    if (current === input || !input.getClientRects().length) return;
    if (current !== body && shouldKeepFocus(current, recover)) return;
    terminal.focus();
  }

  watch(
    [isForeground, modalStack.active, isConnected],
    ([foreground, modal, connected], [wasForeground, previousModal, wasConnected]) => {
      if (!foreground || modal) return;
      // v-show 可能在 post 监听之后才显示面板，届时由 focus 重新检查焦点归属。
      if (!wasForeground) void nextTick(focus);
      else if (previousModal) focus();
      else if (connected && !wasConnected) focus({ recover: true });
    },
    { flush: "post" },
  );

  return focus;
}
