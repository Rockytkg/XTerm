export function blurActiveElement(options = {}) {
  const { within, exclude } = options;
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement)) return false;
  if (typeof exclude === "function" && exclude(activeElement)) return false;
  if (within && !activeElement.closest?.(within)) return false;
  activeElement.blur();
  return true;
}

// 拖窗和分隔条可能取消 mousedown，需在默认焦点转移之前释放终端输入。
export function releaseTerminalFocus(event) {
  if (event.button !== 0) return;
  const active = event.currentTarget.ownerDocument.activeElement;
  const mount = active?.closest(".terminal-mount");
  if (mount && !mount.contains(event.target)) active.blur();
}
