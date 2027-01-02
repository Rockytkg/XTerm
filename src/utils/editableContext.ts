import { createContextMenuItem } from "./contextMenu.ts";
import { resolveEditableTarget } from "./focusTarget.ts";

// 右键菜单命中判断：事件落在输入类元素或 CodeMirror 上时让位给原生编辑菜单。
export function isEditableContextTarget(target: unknown): boolean {
  return resolveEditableTarget(target, { mode: "contextMenu" }) !== null;
}

export function contextMenuItem(
  id: string,
  label: string,
  icon: string,
  enabled: boolean,
  action: (...args: any[]) => unknown,
  options: Record<string, unknown> = {},
) {
  return createContextMenuItem(id, label, enabled, action, { icon, ...options });
}
