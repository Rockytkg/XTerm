const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "password", "tel", "url", "number"]);

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

export function isVisibleFocusTarget(element) {
  if (!element || typeof element.focus !== "function" || element.isConnected === false) {
    return false;
  }
  if (element.closest?.("[inert], [hidden]")) return false;
  if (element.matches?.(":disabled")) return false;
  if (typeof element.getClientRects === "function" && !element.getClientRects().length) {
    return false;
  }
  const view = element.ownerDocument?.defaultView;
  if (view?.getComputedStyle && element.ownerDocument) {
    try {
      if (view.getComputedStyle(element).visibility === "hidden") return false;
    } catch {
      // 非浏览器测试桩无样式计算时忽略可见性样式检查。
    }
  }
  return true;
}

export function isTextEntryTarget(target) {
  const element = target?.nodeType === 3 ? target.parentElement : target;
  if (!element || typeof element.closest !== "function") return false;
  if (
    element.isContentEditable ||
    element.closest('[contenteditable]:not([contenteditable="false"])')
  ) {
    return true;
  }
  if (element.closest?.(".cm-editor, [role='textbox']")) return true;
  const tag = String(element.tagName || element.nodeName || "").toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag !== "input") return false;
  const type = String(element.type || element.getAttribute?.("type") || "text").toLowerCase();
  return TEXT_INPUT_TYPES.has(type);
}

export function isInteractiveFocusTarget(target) {
  const element = target?.nodeType === 3 ? target.parentElement : target;
  if (!element || typeof element.closest !== "function") return false;
  return !!element.closest?.(FOCUSABLE_SELECTOR) || isTextEntryTarget(element);
}

export function findAutofocusTarget(container, selector = "[data-autofocus]") {
  if (!container?.querySelectorAll) return null;
  return [...container.querySelectorAll(selector)].find(isVisibleFocusTarget) || null;
}

export function restoreFocusTarget(candidates, { fallback } = {}) {
  for (const candidate of candidates) {
    const resolved = typeof candidate === "function" ? candidate() : candidate;
    if (isVisibleFocusTarget(resolved)) {
      resolved.focus({ preventScroll: true });
      return resolved;
    }
  }
  if (typeof fallback === "function") return fallback() ? true : null;
  if (isVisibleFocusTarget(fallback)) {
    fallback.focus({ preventScroll: true });
    return fallback;
  }
  return null;
}
