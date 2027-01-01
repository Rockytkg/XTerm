import { isTextEntryTarget } from "./focusTarget.js";
import { isCompositionKey } from "./keyboardComposition.js";

const NAVIGATION_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Enter",
]);

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function isKeyboardContextMenuEvent(event) {
  if (!event) return false;
  const KeyboardEventCtor = globalThis.KeyboardEvent;
  if (typeof KeyboardEventCtor === "function" && event instanceof KeyboardEventCtor) return true;
  if (event.type === "keydown" || event.type === "keyup") return true;
  return event.detail === 0 && event.clientX === 0 && event.clientY === 0;
}

/**
 * 键盘唤出（ContextMenu 键 / Shift+F10）的坐标常为 (0,0)，若直接用会落到屏幕左上角；
 * 优先贴到当前焦点元素（如终端光标位置的 textarea）的下缘。
 */
export function resolveContextMenuAnchor(
  event,
  activeElement,
  { fallbackX = 24, fallbackY = 24 } = {},
) {
  const rawX = finiteNumber(event?.clientX, 0);
  const rawY = finiteNumber(event?.clientY, 0);
  if (!isKeyboardContextMenuEvent(event)) {
    return {
      x: finiteNumber(event?.clientX, fallbackX),
      y: finiteNumber(event?.clientY, fallbackY),
    };
  }
  const rect = activeElement?.getBoundingClientRect?.();
  if (rect && (rect.width || rect.height || rect.left || rect.top || rect.right || rect.bottom)) {
    return { x: rect.left, y: rect.bottom };
  }
  return rawX || rawY ? { x: rawX, y: rawY } : { x: fallbackX, y: fallbackY };
}

/**
 * 菜单 keydown capture 决策：
 * - preserveFocus 仅转发导航/激活键并吞掉，打字与组合键关闭后原样透传给终端；
 * - 普通模式（菜单已持焦）把导航/字符键留给面板自身 @keydown 处理，避免双重移动。
 */
export function resolveContextMenuKeyAction(
  event,
  { preserveFocus = false, menuHasFocus = false } = {},
) {
  if (isCompositionKey(event)) return { type: "ignore" };
  if (event?.key === "Escape") return { type: "dismiss-escape" };
  if (event?.key === "Tab") return { type: "dismiss-tab" };
  if (!preserveFocus || menuHasFocus) return { type: "ignore" };
  if (NAVIGATION_KEYS.has(event?.key)) return { type: "navigate-preserve" };
  return { type: "dismiss-and-pass" };
}

/** 剪贴板 IPC 返回期间用户已切去另一个输入框时，禁止把文本注入旧目标或抢回焦点。 */
export function canApplyAsyncClipboardEdit(target, activeElement, isTextEntry = isTextEntryTarget) {
  if (!target || target.isConnected === false) return false;
  if (activeElement && activeElement !== target && isTextEntry(activeElement)) return false;
  return true;
}

/** 菜单卸载时仅当焦点仍留在菜单内或已掉到 body/null 才回焦，不覆盖动作主动聚焦的新控件。 */
export function shouldRestoreMenuTarget(activeElement, body) {
  if (!activeElement || activeElement === body) return true;
  return !!activeElement.closest?.("[data-context-menu-root]");
}
