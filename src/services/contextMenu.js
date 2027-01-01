import { reactive } from "vue";
import {
  readText as readClipboardText,
  writeText as writeClipboardText,
} from "@tauri-apps/plugin-clipboard-manager";
import {
  CONTEXT_MENU_LAYOUT,
  contextMenuHeight,
  contextMenuPosition,
  normalizeContextMenuItems,
} from "../utils/contextMenu";
import { isMacPlatform, isPrimaryModifier } from "../utils/platform";
import { isInteractiveFocusTarget, isVisibleFocusTarget } from "../utils/focusTarget";
import {
  canApplyAsyncClipboardEdit,
  isKeyboardContextMenuEvent,
  resolveContextMenuAnchor,
  resolveContextMenuKeyAction,
  shouldRestoreMenuTarget,
} from "../utils/contextMenuKeys";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.context_menu.service");

const { maxHeight: MENU_MAX_HEIGHT, width: MENU_WIDTH } = CONTEXT_MENU_LAYOUT;

let menuListeners = null;
let menuKeyHandler = null;
let menuReturnFocusTarget = null;
let menuRestoreTarget = null;
let activeMenuActions = new Map();
// 递增令牌：菜单被关闭或出现新的打开请求时，使进行中的异步打开（剪贴板读取）失效。
let openToken = 0;

/**
 * 菜单的渲染状态。菜单始终在主窗口内以 DOM 渲染（components/ContextMenu.vue），
 * 用 contextmenu 事件的 clientX/Y（窗口内坐标）定位：Wayland 不允许
 * 客户端查询全局光标位置也不允许程序设置窗口绝对位置，窗口内坐标在
 * 所有平台上都可靠。
 * 只存纯展示数据；动作回调留在非响应式的 activeMenuActions 里。
 */
export const contextMenuState = reactive({
  visible: false,
  preserveFocus: false,
  items: [],
  x: 0,
  y: 0,
  width: MENU_WIDTH,
  maxHeight: MENU_MAX_HEIGHT,
});

const INERT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isEditableInput(input) {
  return !input.disabled && !input.readOnly && !INERT_INPUT_TYPES.has(input.type);
}

function editableTargetFrom(target) {
  if (!(target instanceof Element)) return null;
  const candidate = target.closest("input, textarea, [contenteditable]");
  if (candidate instanceof HTMLTextAreaElement) {
    return candidate.disabled || candidate.readOnly ? null : candidate;
  }
  if (candidate instanceof HTMLInputElement) {
    return isEditableInput(candidate) ? candidate : null;
  }
  if (candidate?.isContentEditable) return candidate;
  return null;
}

function selectedTextFrom(target) {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = target.selectionStart ?? 0;
    const end = target.selectionEnd ?? start;
    return target.value.slice(start, end);
  }
  return String(window.getSelection?.()?.toString() || "");
}

function captureEditableSelection(target) {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    return {
      selectionStart: target.selectionStart ?? target.value.length,
      selectionEnd: target.selectionEnd ?? target.value.length,
    };
  }

  const selection = window.getSelection?.();
  if (!selection || !selection.rangeCount) return {};
  return { range: selection.getRangeAt(0).cloneRange() };
}

function buildEditContext(nativeEvent) {
  const editableTarget = editableTargetFrom(nativeEvent?.target);
  return {
    editableTarget,
    nativeEvent,
    selection: editableTarget ? captureEditableSelection(editableTarget) : {},
    selectedText: selectedTextFrom(editableTarget),
  };
}

function restoreContentEditableRange(target, context) {
  const range = context.selection?.range;
  if (!range) return;
  const selection = window.getSelection?.();
  if (!selection) return;
  target.focus({ preventScroll: true });
  selection.removeAllRanges();
  selection.addRange(range);
}

/** 派发 input 事件，保证受控组件（:value + @input）状态与 DOM 同步。 */
function notifyInput(target) {
  target.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertTextIntoTarget(target, text, context) {
  if (!canApplyAsyncClipboardEdit(target, globalThis.document?.activeElement)) return;
  if (editableTargetFrom(target) !== target) return;

  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = context.selection?.selectionStart ?? target.selectionStart ?? target.value.length;
    const end = context.selection?.selectionEnd ?? target.selectionEnd ?? start;
    target.focus({ preventScroll: true });
    if (target.selectionStart === null) {
      if (target.value || !["number", "email"].includes(target.type)) return;
      const probe = target.cloneNode();
      probe.value = text;
      if (!probe.value || !probe.validity.valid) return;
      target.value = probe.value;
    } else {
      target.setRangeText(text, start, end, "end");
    }
    notifyInput(target);
    return;
  }

  if (target.isContentEditable) {
    restoreContentEditableRange(target, context);
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!target.contains(range.commonAncestorContainer)) return;
    range.deleteContents();
    range.insertNode(document.createTextNode(text));
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    notifyInput(target);
  }
}

// 剪贴板 IPC 失败（权限拒绝、webview 异常等）只记录日志：动作经菜单事件
// 派发，Promise 无人 await，不 catch 会变成 unhandled rejection。
async function copySelection(context) {
  await writeClipboardText(context.selectedText).catch((error) => {
    logger.warn("context-menu.clipboard.write.failed", error);
  });
}

async function cutSelection(context) {
  if (!context.editableTarget || !context.selectedText) return;
  const written = await writeClipboardText(context.selectedText).then(
    () => true,
    (error) => {
      // 写入失败时不删除选区，避免“剪切”变成“删除”丢数据。
      logger.warn("context-menu.clipboard.write.failed", error);
      return false;
    },
  );
  if (!written) return;
  insertTextIntoTarget(context.editableTarget, "", context);
}

async function pasteIntoTarget(context) {
  if (!context.editableTarget) return;
  const text = await readClipboardText().catch((error) => {
    logger.warn("context-menu.clipboard.read.failed", error);
    return "";
  });
  if (!text) return;
  insertTextIntoTarget(context.editableTarget, text, context);
}

function deleteSelection(context) {
  if (!context.editableTarget || !context.selectedText) return;
  insertTextIntoTarget(context.editableTarget, "", context);
}

function selectAll(context) {
  const target = context.editableTarget;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    target.focus({ preventScroll: true });
    target.select();
    return;
  }
  if (target?.isContentEditable) {
    target.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = window.getSelection?.();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return;
  }
  const selection = window.getSelection?.();
  if (!selection || !document.body) return;
  const range = document.createRange();
  range.selectNodeContents(document.body);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * 撤销/重做：execCommand 在 Chromium / WebKit 的文本框与 contenteditable 上
 * 都能驱动原生编辑历史。菜单动作执行时菜单已关闭，先把焦点还回目标元素；
 * 部分 webview 撤销/重做后不派发 input，值变化时补发一次以同步受控组件。
 */
function runEditHistoryCommand(context, command) {
  const target = context.editableTarget;
  if (!target) return;

  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const before = target.value;
    target.focus({ preventScroll: true });
    document.execCommand?.(command);
    if (target.value !== before) notifyInput(target);
    return;
  }

  if (target.isContentEditable) {
    restoreContentEditableRange(target, context);
    document.execCommand?.(command);
  }
}

/**
 * 撤销/重做快捷键兜底：WebKitGTK 等 webview 不为表单控件处理编辑类加速键，
 * 统一在这里补齐；webview 原生已处理时 execCommand 与原生行为等价
 * （preventDefault 后不会重复执行）。元素级已处理（CodeMirror、xterm
 * 会 preventDefault）或终端区域内不介入，避免与各自的历史栈冲突。
 */
function handleEditHistoryShortcut(event) {
  if (event.defaultPrevented || event.altKey || !isPrimaryModifier(event)) return;
  // 优先用物理键位（code），避免非英文布局下 event.key 不是 z/y。
  const key =
    event.code === "KeyZ" || event.code === "KeyY"
      ? event.code.slice(-1).toLowerCase()
      : String(event.key || "").toLowerCase();
  const command =
    key === "z"
      ? event.shiftKey
        ? "redo"
        : "undo"
      : key === "y" && !event.shiftKey && !isMacPlatform()
        ? "redo"
        : null;
  if (!command) return;
  const target = editableTargetFrom(event.target);
  if (!target || target.closest(".xterm")) return;
  event.preventDefault();
  runEditHistoryCommand({ editableTarget: target }, command);
}

function defaultEditItems(context) {
  const hasSelection = !!context.selectedText;
  const canEdit = !!context.editableTarget;
  // macOS 上编辑快捷键是 Cmd 系，菜单文案同步显示 ⌘。
  const shortcutPrefix = isMacPlatform() ? "⌘" : "Ctrl+";

  return [
    ...(canEdit
      ? [
          {
            id: "global-undo",
            labelKey: "contextMenu.undo",
            icon: "undo",
            shortcut: `${shortcutPrefix}Z`,
            action: () => runEditHistoryCommand(context, "undo"),
          },
          {
            id: "global-redo",
            labelKey: "contextMenu.redo",
            icon: "redo",
            shortcut: isMacPlatform() ? "⇧⌘Z" : `${shortcutPrefix}Y`,
            action: () => runEditHistoryCommand(context, "redo"),
          },
          { type: "separator" },
        ]
      : []),
    {
      id: "global-cut",
      labelKey: "contextMenu.cut",
      icon: "cut",
      enabled: canEdit && hasSelection,
      shortcut: `${shortcutPrefix}X`,
      action: () => cutSelection(context),
    },
    {
      id: "global-copy",
      labelKey: "contextMenu.copy",
      icon: "copy",
      enabled: hasSelection,
      shortcut: `${shortcutPrefix}C`,
      action: () => copySelection(context),
    },
    {
      id: "global-paste",
      labelKey: "contextMenu.paste",
      icon: "paste",
      enabled:
        canEdit &&
        (context.editableTarget.selectionStart !== null ||
          (!context.editableTarget.value &&
            ["number", "email"].includes(context.editableTarget.type))),
      shortcut: `${shortcutPrefix}V`,
      action: () => pasteIntoTarget(context),
    },
    {
      id: "global-delete",
      labelKey: "contextMenu.delete",
      icon: "delete",
      enabled: canEdit && hasSelection,
      action: () => deleteSelection(context),
    },
    { type: "separator" },
    {
      id: "global-select-all",
      labelKey: "contextMenu.selectAll",
      icon: "selectAll",
      enabled: canEdit || !!document.body,
      shortcut: `${shortcutPrefix}A`,
      action: () => selectAll(context),
    },
  ];
}

/** 菜单项的纯展示视图（剥离动作回调），回调只存在 activeMenuActions 里。 */
function menuItemView(item) {
  if (item.type === "separator") return { id: item.id, type: "separator" };
  return {
    id: item.id,
    type: "item",
    labelKey: item.labelKey || "",
    label: item.label,
    icon: item.icon || "",
    shortcut: item.shortcut || "",
    tone: item.tone || "",
    enabled: item.enabled !== false,
  };
}

function menuActionMap(items, context) {
  return new Map(
    items
      .filter((item) => item.type !== "separator")
      .map((item) => [
        item.id,
        {
          action: item.action,
          context,
          enabled: item.enabled !== false,
        },
      ]),
  );
}

function isContextMenuTarget(target) {
  return target instanceof Element && !!target.closest("[data-context-menu-root]");
}

function preserveModalForMenuInteraction(event) {
  if (isContextMenuTarget(event.target)) {
    // Reka UI 的 dismissable layer 在 document 冒泡阶段处理 pointerdown；
    // 菜单按钮自身已经完成目标阶段处理，此处只阻断后续的 outside-dismiss。
    event.stopImmediatePropagation();
  }
}

// 由 ContextMenu 的 FocusScope unmount-auto-focus 调用：此刻菜单自身的焦点圈定监听已移除，
// 同步回焦不会与菜单 FocusScope 争抢；菜单动作已主动聚焦新控件时不覆盖。
export function restoreDismissedMenuFocus() {
  const target = menuRestoreTarget;
  menuRestoreTarget = null;
  const doc = globalThis.document;
  if (!isVisibleFocusTarget(target)) return;
  if (!shouldRestoreMenuTarget(doc?.activeElement, doc?.body)) return;
  target.focus({ preventScroll: true });
}

export function registerContextMenuKeyHandler(fn) {
  menuKeyHandler = typeof fn === "function" ? fn : null;
  return () => {
    if (menuKeyHandler === fn) menuKeyHandler = null;
  };
}

function dismissMenu({ restoreFocus = false } = {}) {
  if (!contextMenuState.visible) return;
  const doc = globalThis.document;
  const menuHadFocus = isContextMenuTarget(doc?.activeElement);
  const returnTarget = menuReturnFocusTarget;
  menuRestoreTarget = menuHadFocus && restoreFocus ? returnTarget : null;
  menuListeners.abort();
  menuListeners = null;
  openToken += 1;
  activeMenuActions.clear();
  menuReturnFocusTarget = null;
  contextMenuState.visible = false;
  contextMenuState.items = [];
  contextMenuState.preserveFocus = false;
}

/**
 * 打开菜单。定位用 contextmenu 事件的 clientX/Y（窗口内坐标），边缘翻转
 * 与收拢规则见 contextMenuPosition。
 */
function openMenu(items, context, nativeEvent, preserveFocus) {
  menuRestoreTarget = null;
  activeMenuActions = menuActionMap(items, context);
  const width = MENU_WIDTH;
  const height = contextMenuHeight(items);
  const viewWidth = window.innerWidth || 0;
  const viewHeight = window.innerHeight || 0;
  const anchor = resolveContextMenuAnchor(nativeEvent, globalThis.document?.activeElement, {
    fallbackX: (viewWidth - width) / 2,
    fallbackY: (viewHeight - height) / 2,
  });
  const { x, y } = contextMenuPosition({
    ...anchor,
    width,
    height,
    viewWidth,
    viewHeight,
  });
  const doc = globalThis.document;
  const activeElement = doc?.activeElement;
  menuReturnFocusTarget =
    activeElement && activeElement !== doc?.body && !isContextMenuTarget(activeElement)
      ? activeElement
      : null;
  contextMenuState.items = items.map(menuItemView);
  contextMenuState.width = width;
  contextMenuState.maxHeight = height;
  contextMenuState.x = x;
  contextMenuState.y = y;
  contextMenuState.preserveFocus = preserveFocus;
  menuListeners = new AbortController();
  bindMenuDismissal(menuListeners.signal);
  contextMenuState.visible = true;
}

/** 菜单项激活：先收起再执行动作。 */
export async function activateContextMenuItem(id) {
  const entry = activeMenuActions.get(id);
  dismissMenu({ restoreFocus: true });
  if (entry?.enabled) {
    await entry.action?.(entry.context);
  }
}

export function initializeContextMenuService() {
  const controller = new AbortController();
  const { signal } = controller;
  document.addEventListener(
    "contextmenu",
    (event) => {
      if (!event.defaultPrevented) void openContextMenu(event);
    },
    { signal },
  );
  document.addEventListener("keydown", handleEditHistoryShortcut, { signal });
  // 必须先于 Reka UI 注册，即使菜单动作已收起菜单，也要隔离同一次冒泡事件。
  document.addEventListener("pointerdown", preserveModalForMenuInteraction, { signal });
  document.addEventListener("click", preserveModalForMenuInteraction, { signal });
  return () => {
    controller.abort();
    menuRestoreTarget = null;
    dismissMenu();
  };
}

function bindMenuDismissal(signal) {
  const capture = { capture: true, signal };
  // 终端保留焦点时按键到不了菜单面板，capture 只接管导航与 Esc，其余放行。
  document.addEventListener(
    "keydown",
    (event) => {
      const action = resolveContextMenuKeyAction(event, {
        preserveFocus: contextMenuState.preserveFocus,
        menuHasFocus: isContextMenuTarget(document.activeElement),
      });
      switch (action.type) {
        case "dismiss-escape":
          event.preventDefault();
          event.stopImmediatePropagation();
          dismissMenu({ restoreFocus: true });
          break;
        case "dismiss-tab":
          dismissMenu({ restoreFocus: true });
          break;
        case "navigate-preserve":
          event.preventDefault();
          event.stopImmediatePropagation();
          menuKeyHandler?.(event);
          break;
        case "dismiss-and-pass":
          dismissMenu();
          break;
        default:
          break;
      }
    },
    capture,
  );

  // 点菜单外不可聚焦空白处时 preventDefault 阻止浏览器默认把焦点清到 body，关闭后同步归还原焦点；
  // 点按钮/输入框等可交互目标则不阻止默认聚焦，焦点自然交给点击目标。
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 2 && !isContextMenuTarget(event.target)) {
        const restoreFocus = !isInteractiveFocusTarget(event.target);
        if (restoreFocus) event.preventDefault();
        dismissMenu({ restoreFocus });
      }
    },
    capture,
  );
  document.addEventListener(
    "scroll",
    (event) => {
      if (!isContextMenuTarget(event.target)) dismissMenu();
    },
    capture,
  );
  window.addEventListener("blur", dismissMenu, { signal });
  window.addEventListener("resize", dismissMenu, { signal });
}

export function dismissContextMenu({ restoreFocus = false } = {}) {
  dismissMenu({ restoreFocus });
}

export async function openContextMenu(
  nativeEvent,
  { items = [], suppressDefaultEditItems = false, preserveFocus = false } = {},
) {
  const context = buildEditContext(nativeEvent);
  const providedItems = normalizeContextMenuItems(items);
  const editItems =
    !suppressDefaultEditItems &&
    (!providedItems.length || context.editableTarget || context.selectedText)
      ? defaultEditItems(context)
      : [];
  const nextItems = normalizeContextMenuItems([
    ...providedItems,
    ...(providedItems.length && editItems.length ? [{ type: "separator" }] : []),
    ...editItems,
  ]);

  if (!nextItems.length) {
    dismissMenu();
    return;
  }

  nativeEvent?.preventDefault?.();
  nativeEvent?.stopPropagation?.();
  dismissMenu();
  // 先渲染菜单，剪贴板 IPC 只更新粘贴项，不阻塞其他动作。
  const index = nextItems.findIndex((item) => item.id === "global-paste" && item.enabled);
  if (index >= 0) nextItems[index].enabled = false;
  // 键盘唤出（ContextMenu 键 / Shift+F10）时坐标常为 (0,0)，强制菜单持焦以支持方向键导航。
  const nextPreserveFocus = isKeyboardContextMenuEvent(nativeEvent) ? false : preserveFocus;
  openMenu(nextItems, context, nativeEvent, nextPreserveFocus);
  if (index < 0) return;

  const token = openToken;
  const text = await readClipboardText().catch((error) => {
    logger.warn("context-menu.clipboard.read.failed", error);
    return "";
  });
  if (token !== openToken || !text) return;
  contextMenuState.items[index].enabled = true;
  activeMenuActions.get("global-paste").enabled = true;
}
