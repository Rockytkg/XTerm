import { shallowRef, watch } from "vue";
import { focusForegroundSessionInput } from "../services/sessionFocusRegistry.js";
import { focusFirstTarget, isVisibleFocusTarget } from "../utils/focusTarget.js";

export const modalStack = createModalStack();

function dialogElementOf(container) {
  if (!container) return null;
  return container.querySelector?.('[role="dialog"], [role="alertdialog"]') || container;
}

function currentReturnTarget() {
  const doc = globalThis.document;
  const active = doc?.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return null;
  return active;
}

// 弹窗栈唯一数据源：层记录同时持有栈序与回焦所需状态，remove 内判定栈顶弹出，
// 关闭回焦统一在 active 的 post-flush 监听（DOM 的 hidden/inert 与卸载提交后）执行一次。
// 新窗初始聚焦由 ModalContent 的 open-auto-focus 负责，不与弹窗自身定时器竞争。
export function createModalStack({ focusForegroundInput } = {}) {
  const layers = [];
  const active = shallowRef(null);
  const exiting = shallowRef(null);
  const runForegroundInput =
    focusForegroundInput || (() => focusForegroundSessionInput({ force: false }));
  let pendingClosed = [];

  function push(id, { getContainer = null, fallbackFocus = null } = {}) {
    if (layers.some((layer) => layer.id === id)) return;
    layers.push({
      id,
      getContainer,
      fallbackFocus,
      returnTarget: currentReturnTarget(),
      innerFocus: null,
    });
    pendingClosed = [];
    exiting.value = null;
    active.value = id;
  }

  function remove(id, animate = true) {
    if (exiting.value === id && !animate) exiting.value = null;
    const index = layers.findIndex((layer) => layer.id === id);
    if (index < 0) return;
    const [removed] = layers.splice(index, 1);
    if (active.value !== id) return;
    // 返回父窗时子窗会被隐藏，无法依赖 animationend 卸载。
    // 只有最后一层可以继续留在屏幕上播放退出动画。
    exiting.value = animate && !layers.length ? id : null;
    active.value = layers.at(-1)?.id ?? null;
    // 同一拍连续弹出多层时外窗排在前面，优先用外窗打开前的触发元素回焦。
    pendingClosed.unshift(removed);
  }

  function noteInnerFocus(id, target) {
    const layer = layers.find((item) => item.id === id);
    if (layer && target) layer.innerFocus = target;
  }

  function flushPopFocus() {
    if (!pendingClosed.length) return;
    const closed = pendingClosed;
    pendingClosed = [];

    const activeId = active.value;
    if (activeId !== null) {
      const parent = layers.find((layer) => layer.id === activeId);
      if (!parent) return;
      const container = parent.getContainer?.() || null;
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

    const candidates = [
      ...closed.map((layer) => layer.returnTarget),
      ...closed.map((layer) => layer.fallbackFocus),
    ];
    if (!focusFirstTarget(candidates)) runForegroundInput();
  }

  const stopWatch = watch(active, flushPopFocus, { flush: "post" });

  return { active, exiting, push, remove, noteInnerFocus, dispose: stopWatch };
}
