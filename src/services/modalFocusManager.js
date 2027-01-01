import { watch } from "vue";
import { modalStack } from "../composables/modalStack.js";
import { focusForegroundSessionInput } from "./sessionFocusRegistry.js";
import { focusFirstTarget, isVisibleFocusTarget } from "../utils/focusTarget.js";

function dialogElementOf(container) {
  if (!container) return null;
  return container.querySelector?.('[role="dialog"], [role="alertdialog"]') || container;
}

// 弹窗栈焦点交接的唯一协调者：在 DOM 的 hidden/inert 与卸载提交后（post-flush）同步执行。
// 新窗初始聚焦由 ModalContent 的 open-auto-focus 负责，关闭回收只在这里发生。
export function createModalFocusManager({ stack = modalStack, focusForegroundInput } = {}) {
  const records = new Map();
  let pendingPopRestore = null;
  const runForegroundInput =
    focusForegroundInput || (() => focusForegroundSessionInput({ force: false }));

  function defaultReturnTarget() {
    const doc = globalThis.document;
    const active = doc?.activeElement;
    if (!active || active === doc.body || active === doc.documentElement) return null;
    return active;
  }

  function layerOpened(id, { getContainer, fallbackFocus = null } = {}) {
    records.set(id, {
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
      if (
        inner &&
        isVisibleFocusTarget(inner) &&
        (!container?.contains || container.contains(inner))
      ) {
        inner.focus({ preventScroll: true });
      } else {
        dialogElementOf(container)?.focus?.({ preventScroll: true });
      }
      return;
    }

    if (!focusFirstTarget([closing.returnTarget, closing.fallbackFocus])) runForegroundInput();
  }

  const stopWatch = watch(stack.active, flushPopFocus, { flush: "post" });

  return {
    layerOpened,
    layerClosed,
    noteInnerFocus,
    dispose: stopWatch,
  };
}

export const modalFocusManager = createModalFocusManager();
