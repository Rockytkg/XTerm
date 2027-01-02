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

export interface AppShortcutGuardOptions {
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

export interface ShortcutRegistration {
  id: string;
  shortcut?: string | (() => string);
  run: (event: ShortcutEventLike) => unknown;
  context?: string;
  when?: (event: ShortcutEventLike) => boolean;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  consume?: boolean;
}

interface ShortcutEntry {
  id: string;
  shortcut?: string | (() => string);
  normalized: string | null;
  run: (event: ShortcutEventLike) => unknown;
  context: string;
  when?: (event: ShortcutEventLike) => boolean;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  consume?: boolean;
}

export type ShortcutListenerTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * 统一快捷键注册表：一个 target 只挂一个 keydown 监听，按注册顺序分发。
 *
 * - 每条注册包含 id、shortcut（字符串或返回字符串的函数）、可选 context
 *   与 when 条件；context 默认 "global"，未启用的 context 不参与匹配。
 * - handleEvent 返回 false 表示事件已被消费（调用方如 xterm 的
 *   attachCustomKeyEventHandler 借此阻止默认处理），true 表示继续传递。
 * - run 返回 "continue" 可让出本次匹配，继续尝试后续注册项。
 */
export function createShortcutRegistry({
  target = null,
  isModalOpen = defaultIsModalOpen,
}: {
  target?: ShortcutListenerTarget | null;
  isModalOpen?: () => boolean;
} = {}) {
  const entries = new Map<string, ShortcutEntry>();
  const enabledContexts = new Set(["global"]);
  let listening = false;

  function handleEvent(event: ShortcutEventLike): boolean {
    if (event?.type !== "keydown" || event.defaultPrevented || isCompositionKey(event)) return true;
    // AltGr 在欧陆键盘上表现为 Ctrl+Alt，不能当作 Ctrl+Alt 组合触发快捷键。
    if (event.getModifierState?.("AltGraph")) return true;
    const combo = eventShortcut(event);
    for (const entry of entries.values()) {
      if (!enabledContexts.has(entry.context)) continue;
      const shortcut = typeof entry.shortcut === "function" ? entry.shortcut() : entry.shortcut;
      if (!shortcut) continue;
      // 字符串快捷键用 register 时缓存的归一化结果；函数 shortcut 按事件动态求值。
      const normalized =
        typeof entry.shortcut === "function" ? normalizeShortcut(shortcut) : entry.normalized;
      if (normalized !== combo) continue;
      if (entry.when && !entry.when(event)) continue;
      if (entry.preventDefault !== false) event.preventDefault?.();
      if (entry.stopPropagation) event.stopPropagation?.();
      const result = entry.run(event);
      if (result === "continue") continue;
      return entry.consume === false;
    }
    return true;
  }

  const listener = (event: ShortcutEventLike) => {
    handleEvent(event);
  };

  function register({
    id,
    shortcut,
    run,
    context = "global",
    when,
    ...options
  }: ShortcutRegistration): () => boolean {
    if (!id || typeof run !== "function") {
      throw new Error("Shortcut registration requires an id and a run handler.");
    }
    // 静态快捷键的归一化结果在注册时缓存，避免每个 keydown 对每条注册项重算。
    const normalized = typeof shortcut === "function" ? null : normalizeShortcut(shortcut);
    entries.set(id, { ...options, id, shortcut, normalized, run, context, when });
    return () => entries.delete(id);
  }

  function enableContext(context: string) {
    enabledContexts.add(context);
  }

  function disableContext(context: string) {
    enabledContexts.delete(context);
  }

  function attach(nextTarget: ShortcutListenerTarget | null = target) {
    if (listening || !nextTarget) return;
    target = nextTarget;
    nextTarget.addEventListener("keydown", listener as EventListener);
    listening = true;
  }

  function detach() {
    const currentTarget = target;
    if (!listening || !currentTarget) return;
    currentTarget.removeEventListener("keydown", listener as EventListener);
    listening = false;
  }

  function dispose() {
    detach();
    entries.clear();
    enabledContexts.clear();
    enabledContexts.add("global");
  }

  return {
    attach,
    detach,
    disableContext,
    dispose,
    enableContext,
    handleEvent,
    register,
    isModalOpen,
  };
}
