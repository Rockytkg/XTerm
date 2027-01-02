const SESSION_INPUT_SELECTOR = "[data-session-input]";

interface FocusReleaseEvent {
  defaultPrevented?: boolean;
  button?: number;
  target?: { closest?: (selector: string) => Element | null } | null;
  currentTarget?: { ownerDocument?: Document | null } | null;
}

// 仅绑定在 mousedown 冒泡阶段并检查 defaultPrevented：
// 保留各按钮/标签上的 @mousedown.prevent 契约与输入法组合，不在 pointerdown capture 强抢焦点。
export function releaseTerminalFocus(event: FocusReleaseEvent): boolean {
  if (event.defaultPrevented) return false;
  // 标签本身阻止默认聚焦。关闭后台标签、拖动排序和重选当前标签都不应中断输入。
  if (event.button !== 0 || event.target?.closest?.(".workspace-session-tab-item")) return false;
  const doc = event.currentTarget?.ownerDocument;
  const active = doc?.activeElement as HTMLElement | null | undefined;
  const surface = active?.closest?.(SESSION_INPUT_SELECTOR);
  if (active && surface && !surface.contains(event.target as Node)) {
    active.blur();
    return true;
  }
  return false;
}
