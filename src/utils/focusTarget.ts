const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "password", "tel", "url", "number"]);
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

const CONTENTEDITABLE_SELECTOR = '[contenteditable]:not([contenteditable="false"])';
const CODE_EDITOR_SELECTOR = ".cm-editor, [role='textbox']";
const CONTEXT_MENU_EDITABLE_SELECTOR = `${CONTENTEDITABLE_SELECTOR}, .cm-editor`;
const ACTION_EDITABLE_SELECTOR = "input, textarea, [contenteditable]";

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

interface EditableTargetOptions {
  // textEntry：快捷键让位（文本类 input、textarea、select、contenteditable、code editor）；
  // contextMenu：右键原生编辑让位（所有 input/textarea、contenteditable、.cm-editor）；
  // action：全局菜单剪贴板/历史命令的实际目标元素（排除 disabled/readOnly 与非文本 input）。
  mode?: "textEntry" | "contextMenu" | "action";
  codeEditor?: boolean;
}

interface ElementLike {
  tagName?: string;
  nodeName?: string;
  type?: string;
  isContentEditable?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  closest?: (selector: string) => ElementLike | null;
  getAttribute?: (name: string) => string | null;
}

// 输入框本身可编辑（非禁用/只读且非按钮类 type）；供全局右键菜单判定复用。
function isEditableInputElement(input: {
  disabled?: boolean;
  readOnly?: boolean;
  type?: string;
}): boolean {
  const type = String(input.type || "text").toLowerCase();
  return !input.disabled && !input.readOnly && !INERT_INPUT_TYPES.has(type);
}

export function resolveEditableTarget(
  target: unknown,
  options: EditableTargetOptions = {},
): HTMLElement | null {
  const { mode = "textEntry", codeEditor = true } = options;
  if (!target || (typeof target !== "object" && typeof target !== "function")) return null;

  const source = target as { nodeType?: number; parentElement?: unknown };
  const node = source.nodeType === 3 ? source.parentElement : target;
  if (!node || typeof (node as ElementLike).closest !== "function") return null;
  const el = node as ElementLike & HTMLElement;
  const tag = String(el.tagName || el.nodeName || "").toLowerCase();

  if (mode === "action") {
    if (typeof Element !== "undefined" && !(el instanceof Element)) return null;
    const candidate = el.closest?.(ACTION_EDITABLE_SELECTOR) as (ElementLike & HTMLElement) | null;
    if (!candidate) return null;
    const candidateTag = String(candidate.tagName || candidate.nodeName || "").toLowerCase();
    if (candidateTag === "textarea") {
      return candidate.disabled || candidate.readOnly ? null : candidate;
    }
    if (candidateTag === "input") {
      return isEditableInputElement(candidate) ? candidate : null;
    }
    return candidate.isContentEditable ? candidate : null;
  }

  if (mode === "contextMenu") {
    if (tag === "input" || tag === "textarea") return el;
    if (
      el.isContentEditable ||
      el.closest?.(codeEditor ? CONTEXT_MENU_EDITABLE_SELECTOR : CONTENTEDITABLE_SELECTOR)
    ) {
      return el;
    }
    return null;
  }

  if (el.isContentEditable || el.closest?.(CONTENTEDITABLE_SELECTOR)) return el;
  if (codeEditor && el.closest?.(CODE_EDITOR_SELECTOR)) return el;
  if (tag === "textarea" || tag === "select") return el;
  if (tag !== "input") return null;
  const type = String(el.type || el.getAttribute?.("type") || "text").toLowerCase();
  return TEXT_INPUT_TYPES.has(type) ? el : null;
}

export function isVisibleFocusTarget(element: unknown): element is HTMLElement {
  const el = element as HTMLElement | null | undefined;
  if (!el || typeof el.focus !== "function" || el.isConnected === false) {
    return false;
  }
  if (el.closest?.("[inert], [hidden]")) return false;
  if (el.matches?.(":disabled")) return false;
  if (typeof el.getClientRects === "function" && !el.getClientRects().length) {
    return false;
  }
  const view = el.ownerDocument?.defaultView;
  if (view?.getComputedStyle && view.getComputedStyle(el).visibility === "hidden") return false;
  return true;
}

export function isTextEntryTarget(target: unknown): boolean {
  return resolveEditableTarget(target, { mode: "textEntry" }) !== null;
}

export function isInteractiveFocusTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const source = target as { nodeType?: number; parentElement?: unknown };
  const element = (source.nodeType === 3 ? source.parentElement : target) as Element | null;
  if (!element || typeof element.closest !== "function") return false;
  return !!element.closest(FOCUSABLE_SELECTOR);
}

export function findAutofocusTarget(
  container: { querySelectorAll?: (selector: string) => Iterable<unknown> } | null | undefined,
): HTMLElement | null {
  if (!container?.querySelectorAll) return null;
  return (
    Array.from(container.querySelectorAll("[data-autofocus]")).find(isVisibleFocusTarget) || null
  );
}

export function focusFirstTarget(candidates: Iterable<unknown>): boolean {
  for (const candidate of candidates) {
    const target = typeof candidate === "function" ? (candidate as () => unknown)() : candidate;
    if (!isVisibleFocusTarget(target)) continue;
    target.focus({ preventScroll: true });
    // inert、窗口未聚焦或焦点被拦截时 focus() 不报错但也不生效，必须核对实际持焦元素。
    const doc = target.ownerDocument || globalThis.document;
    if (doc?.activeElement === target) return true;
  }
  return false;
}
