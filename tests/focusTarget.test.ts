import assert from "node:assert/strict";
import test from "node:test";
import {
  findAutofocusTarget,
  focusFirstTarget,
  isTextEntryTarget,
  isVisibleFocusTarget,
} from "../src/utils/focusTarget.ts";

function fakeElement({ tag = "input", type = "text", connected = true, visible = true } = {}) {
  const el: any = {
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    type,
    isConnected: connected,
    focused: 0,
    getClientRects: () => (visible ? [1] : []),
    closest(selector: string) {
      if (selector.includes("inert") || selector.includes("hidden")) return el.inert ? el : null;
      if (selector.includes("contenteditable")) return el.isContentEditable ? el : null;
      if (selector.includes("input") && tag === "input") return el;
      return null;
    },
    matches(selector: string) {
      return selector === ":disabled" ? !!el.disabled : false;
    },
    querySelectorAll() {
      return el.children || [];
    },
    focus() {
      this.focused += 1;
    },
  };
  return el;
}

test("isVisibleFocusTarget rejects detached, hidden, inert and disabled elements", () => {
  assert.equal(isVisibleFocusTarget(fakeElement()), true);
  assert.equal(isVisibleFocusTarget(fakeElement({ connected: false })), false);
  assert.equal(isVisibleFocusTarget(fakeElement({ visible: false })), false);
  const inertChild = fakeElement();
  inertChild.inert = true;
  assert.equal(isVisibleFocusTarget(inertChild), false);
  const disabled = fakeElement();
  disabled.disabled = true;
  assert.equal(isVisibleFocusTarget(disabled), false);
});

test("isTextEntryTarget covers text inputs, contenteditable and editors but not buttons", () => {
  assert.equal(isTextEntryTarget(fakeElement({ tag: "input", type: "text" })), true);
  assert.equal(isTextEntryTarget(fakeElement({ tag: "input", type: "password" })), true);
  assert.equal(isTextEntryTarget(fakeElement({ tag: "input", type: "checkbox" })), false);
  assert.equal(isTextEntryTarget(fakeElement({ tag: "button" })), false);
  assert.equal(isTextEntryTarget(fakeElement({ tag: "textarea" })), true);
  const editable = fakeElement({ tag: "div" });
  editable.isContentEditable = true;
  assert.equal(isTextEntryTarget(editable), true);
});

test("findAutofocusTarget only picks visible data-autofocus elements", () => {
  const preferred = fakeElement();
  const hidden = fakeElement({ visible: false });
  const container = fakeElement({ tag: "div" });
  container.querySelectorAll = (sel: string) =>
    sel === "[data-autofocus]" ? [hidden, preferred] : [];
  assert.equal(findAutofocusTarget(container), preferred);
  container.querySelectorAll = () => [];
  assert.equal(findAutofocusTarget(container), null);
});

test("focusFirstTarget skips invalid candidates and focuses the first valid one", () => {
  const detached = fakeElement({ connected: false });
  const button = fakeElement({ tag: "button" });
  const later = fakeElement();
  assert.equal(focusFirstTarget([null, () => detached, button, later]), true);
  assert.equal(button.focused, 1);
  assert.equal(later.focused, 0);

  assert.equal(focusFirstTarget([detached, null]), false);
});
