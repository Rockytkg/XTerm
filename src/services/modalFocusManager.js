import { watch } from "vue";
import { modalStack } from "../composables/modalStack.js";
import { focusForegroundSessionInput } from "./sessionFocusRegistry.js";
import { isVisibleFocusTarget, restoreFocusTarget } from "../utils/focusTarget.js";

function dialogElementOf(container) {
  if (!container) return null;
  return container.querySelector?.('[role="dialog"], [role="alertdialog"]') || container;
}

// 弹窗栈焦点交接的唯一协调者：监听 modalStack.active 并在 flush: "post"（DOM 的 hidden/inert
// 与卸载更新全部提交后）同步执行一次。push 的新窗初始聚焦由 ModalContent 挂载事件负责，
// pop 的旧窗焦点回收只在这里发生，不与终端焦点恢复器竞争。
export function createModalFocusManager({ stack = modalStack, focusForegroundInput } = {}) {
  const records = new Map();
  let pendingPopRestore = null;
  const runForegroundInput =
    focusForegroundInput || (() => focusForegroundSessionInput({ recover: true }));

  function layerOpened(id, { getContainer, fallbackFocus = null } = {}) {
    records.set(id, {
      id,
      getContainer,
      fallbackFocus,
      returnTarget: defaultReturnTarget(),
      innerFocus: null,
    });
    // 同一拍内先关后开：取消待执行的关闭恢复，由新弹窗自己的初始聚焦接管。
    pendingPopRestore = null;
  }

  function noteInnerFocus(id, target) {
    const record = records.get(id);
    if (record && target) record.innerFocus = target;
  }

  function layerClosed(id) {
    const record = records.get(id);
    if (!record) return;
    records.delete(id);
    // 只有关闭的是当前栈顶弹窗才需要交接焦点；被压栈的非顶层提前销毁不影响顶层焦点。
    if (stack.active.value === id) pendingPopRestore = record;
  }

  function flushPopFocus() {
    const closing = pendingPopRestore;
    pendingPopRestore = null;
    if (!closing) return;

    const activeId = stack.active.value;
    if (activeId !== null) {
      const parent = records.get(activeId);
      if (!parent) return;
      const container = parent.getContainer?.();
      const inner = parent.innerFocus;
      const useInner =
        inner && isVisibleFocusTarget(inner) && (!container?.contains || container.contains(inner));
      const target = useInner ? inner : dialogElementOf(container);
      target?.focus?.({ preventScroll: true });
      return;
    }

    restoreFocusTarget([closing.returnTarget, closing.fallbackFocus], {
      fallback: runForegroundInput,
    });
  }

  function defaultReturnTarget() {
    const doc = globalThis.document;
    const active = doc?.activeElement;
    if (!active || active === doc.body || active === doc.documentElement) return null;
    return active;
  }

  const stopWatch = watch(stack.active, flushPopFocus, { flush: "post" });

  return {
    layerOpened,
    layerClosed,
    noteInnerFocus,
    flushPopFocus,
    dispose: stopWatch,
  };
}

export const modalFocusManager = createModalFocusManager();
