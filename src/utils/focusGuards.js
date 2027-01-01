const SESSION_INPUT_SELECTOR = ".terminal-mount, [data-session-input]";

function sessionSurfaceOf(element) {
  return element?.closest?.(SESSION_INPUT_SELECTOR) || null;
}

export function blurActiveElement(options = {}) {
  const { within, exclude } = options;
  const activeElement = document.activeElement;
  if (!activeElement || typeof activeElement.blur !== "function") return false;
  if (typeof exclude === "function" && exclude(activeElement)) return false;
  if (within && !activeElement.closest?.(within)) return false;
  activeElement.blur();
  return true;
}

// 仅绑定在 mousedown 冒泡阶段并检查 defaultPrevented：
// 保留各按钮/标签上的 @mousedown.prevent 契约与输入法组合，不在 pointerdown capture 强抢焦点。
export function releaseTerminalFocus(event) {
  if (event.defaultPrevented) return false;
  // 标签本身阻止默认聚焦。关闭后台标签、拖动排序和重选当前标签都不应中断输入。
  if (event.button !== 0 || event.target?.closest?.(".workspace-session-tab-item")) return false;
  const active = event.currentTarget?.ownerDocument?.activeElement;
  const surface = sessionSurfaceOf(active);
  if (surface && !surface.contains(event.target)) {
    active.blur();
    return true;
  }
  return false;
}

export function releaseSessionFocus(sessionId) {
  const input = globalThis.document?.activeElement;
  const surface = sessionSurfaceOf(input);
  if (!surface || !sessionId) return false;
  if (
    surface.dataset?.sessionId === sessionId ||
    surface.dataset?.frontendSessionId === sessionId
  ) {
    input.blur();
    return true;
  }
  return false;
}
