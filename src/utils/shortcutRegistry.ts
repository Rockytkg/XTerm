import { modalStack } from "../composables/modalStack.ts";
import { isTextEntryTarget } from "./focusTarget.ts";
import { isCompositionKey } from "./keyboardComposition.ts";
import { eventShortcut, normalizeShortcut } from "./shortcuts.ts";
import type { ShortcutKeyEventLike } from "./shortcuts.ts";

export interface ShortcutEventLike extends ShortcutKeyEventLike {
  type?: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
  getModifierState?: (modifier: string) => boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

interface AppShortcutGuardOptions {
  allowInModal?: boolean;
  allowInEditable?: boolean;
  isModalOpen?: () => boolean;
}

// 默认在调用时惰性读取 modalStack，允许调用方注入自己的弹窗判定。
const defaultIsModalOpen = (): boolean => Boolean(modalStack.active.value);

export function isAppShortcutAllowed(
  event: ShortcutEventLike | null | undefined,
  {
    allowInModal = false,
    allowInEditable = false,
    isModalOpen = defaultIsModalOpen,
  }: AppShortcutGuardOptions = {},
): boolean {
  if (event?.defaultPrevented) return false;
  if (!allowInModal && isModalOpen()) return false;
  const target = event?.target as { closest?: (selector: string) => unknown } | null | undefined;
  if (target?.closest?.("[data-context-menu-root], [role='menu']")) return false;
  if (!allowInModal && target?.closest?.("[role='dialog'], [role='alertdialog']")) return false;
  if (!allowInEditable && isTextEntryTarget(target)) return false;
  return true;
}

interface ShortcutRegistration {
  id: string;
  shortcut?: string | (() => string);
  run: (event: ShortcutEventLike) => unknown;
  when?: (event: ShortcutEventLike) => boolean;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  consume?: boolean;
}

interface ShortcutEntry extends ShortcutRegistration {
  normalized: string | null;
}

export type ShortcutListenerTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * 统一快捷键注册表：一个 target 只挂一个 keydown 监听，按注册顺序分发。
 *
 * - 每条注册包含 id、shortcut（字符串或返回字符串的函数）与可选 when 条件。
 * - handleEvent 返回 false 表示事件已被消费（调用方如 xterm 的
 *   attachCustomKeyEventHandler 借此阻止默认处理），true 表示继续传递。
 * - run 返回 "continue" 可让出本次匹配，继续尝试后续注册项。
 */
export function createShortcutRegistry() {
  const entries = new Map<string, ShortcutEntry>();
  let target: ShortcutListenerTarget | null = null;

  function handleEvent(event: ShortcutEventLike): boolean {
    if (event?.type !== "keydown" || event.defaultPrevented || isCompositionKey(event)) return true;
    // AltGr 在欧陆键盘上表现为 Ctrl+Alt，不能当作 Ctrl+Alt 组合触发快捷键。
    if (event.getModifierState?.("AltGraph")) return true;
    const combo = eventShortcut(event);
    for (const entry of entries.values()) {
      const shortcut = typeof entry.shortcut === "function" ? entry.shortcut() : entry.shortcut;
      if (!shortcut) continue;
      // 字符串快捷键用 register 时缓存的归一化结果；函数 shortcut 按事件动态求值。
      const normalized =
        typeof entry.shortcut === "function" ? normalizeShortcut(shortcut) : entry.normalized;
      if (normalized !== combo) continue;
      if (entry.when && !entry.when(event)) continue;
      if (entry.preventDefault !== false) event.preventDefault?.();
      if (entry.stopPropagation) event.stopPropagation?.();
      if (entry.run(event) === "continue") continue;
      return entry.consume === false;
    }
    return true;
  }

  function listener(event: Event) {
    handleEvent(event as ShortcutEventLike);
  }

  function register({ id, shortcut, run, ...options }: ShortcutRegistration): void {
    if (!id || typeof run !== "function") {
      throw new Error("Shortcut registration requires an id and a run handler.");
    }
    // 静态快捷键的归一化结果在注册时缓存，避免每个 keydown 对每条注册项重算。
    const normalized = typeof shortcut === "function" ? null : normalizeShortcut(shortcut);
    entries.set(id, { ...options, id, shortcut, normalized, run });
  }

  function attach(nextTarget: ShortcutListenerTarget) {
    if (target === nextTarget) return;
    detach();
    target = nextTarget;
    nextTarget.addEventListener("keydown", listener);
  }

  function detach() {
    target?.removeEventListener("keydown", listener);
    target = null;
  }

  function dispose() {
    detach();
    entries.clear();
  }

  return { attach, detach, dispose, handleEvent, register };
}
