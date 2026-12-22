import { watch } from "vue";
import { modalStack } from "./modalStack.js";

export function useTerminalFocus({ getTerminal, isForeground, searchOpen, isConnected }) {
  function focus({ recover = false } = {}) {
    if (!isForeground() || modalStack.active.value || searchOpen.value) return;
    const terminal = getTerminal();
    const input = terminal?.textarea;
    if (!input?.isConnected || !input.getClientRects().length) return;

    const { activeElement: current, body } = input.ownerDocument;
    if (current === input) return;
    // v-show 切换时，浏览器可能尚未清除旧终端或搜索框的焦点。
    // 弹窗退场时焦点可能还在 inert 子树内。连接完成只补回丢失的焦点，
    // 不能打断用户在侧栏等位置开始的操作。
    if (
      current &&
      current !== body &&
      !current.closest("[inert]") &&
      current.getClientRects().length
    ) {
      if (
        recover ||
        current.isContentEditable ||
        current.closest(
          'input, textarea, select, [role="menu"], [role="dialog"], [role="alertdialog"]',
        )
      )
        return;
    }
    terminal.focus();
  }

  watch(
    [isForeground, () => modalStack.active.value, isConnected],
    ([foreground, modal, connected], [wasForeground, previousModal, wasConnected]) => {
      if (!foreground || modal) return;
      if (!wasForeground || previousModal) focus();
      else if (connected && !wasConnected) focus({ recover: true });
    },
    { flush: "post" },
  );

  return focus;
}
