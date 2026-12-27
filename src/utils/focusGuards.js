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
  // 标签本身阻止默认聚焦。关闭后台标签、拖动排序和重选当前标签都不应中断输入。
  if (event.button !== 0 || event.target.closest?.(".workspace-session-tab-item")) return;
  const active = event.currentTarget.ownerDocument.activeElement;
  const mount = active?.closest(".terminal-mount");
  if (mount && !mount.contains(event.target)) active.blur();
}

export function releaseSessionFocus(sessionId) {
  const input = document.activeElement;
  if (input?.closest(".terminal-mount")?.dataset.sessionId === sessionId) input.blur();
}
