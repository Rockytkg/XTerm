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

test("focusFirstTarget skips invalid candidates and verifies focus actually landed", () => {
  const doc = { activeElement: null as unknown };
  const detached = fakeElement({ connected: false });
  detached.ownerDocument = doc;
  const button = fakeElement({ tag: "button" });
  button.ownerDocument = doc;
  button.focus = () => {
    button.focused += 1;
    doc.activeElement = button;
  };
  // 模拟目标仍处 inert 或焦点被拒绝：focus() 不报错但 activeElement 未变化。
  const rejected = fakeElement();
  rejected.ownerDocument = doc;
  const later = fakeElement();
  later.ownerDocument = doc;
  later.focus = () => {
    later.focused += 1;
    doc.activeElement = later;
  };

  assert.equal(focusFirstTarget([null, () => detached, button, later]), true);
  assert.equal(button.focused, 1);
  assert.equal(later.focused, 0);

  assert.equal(focusFirstTarget([rejected, later]), true);
  assert.equal(rejected.focused, 1);
  assert.equal(later.focused, 1);

  assert.equal(focusFirstTarget([rejected, detached, null]), false);
});
