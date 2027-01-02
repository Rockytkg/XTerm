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
    focus() {
      this.focused += 1;
    },
  };
  return el;
}

test("焦点可见性与文本输入目标判定排除无效元素/非文本输入，autofocus 只挑可见项", () => {
  assert.equal(isVisibleFocusTarget(fakeElement()), true);
  for (const el of [fakeElement({ connected: false }), fakeElement({ visible: false })]) {
    assert.equal(isVisibleFocusTarget(el), false);
  }
  const inert = Object.assign(fakeElement(), { inert: true });
  const disabled = Object.assign(fakeElement(), { matches: (s: string) => s === ":disabled" });
  assert.equal(isVisibleFocusTarget(inert), false);
  assert.equal(isVisibleFocusTarget(disabled), false);
  for (const [el, expected] of [
    [fakeElement({ type: "text" }), true],
    [fakeElement({ type: "password" }), true],
    [fakeElement({ type: "checkbox" }), false],
    [fakeElement({ tag: "button" }), false],
    [fakeElement({ tag: "textarea" }), true],
  ] as const) {
    assert.equal(isTextEntryTarget(el), expected);
  }
  const preferred = fakeElement();
  const container = { querySelectorAll: () => [fakeElement({ visible: false }), preferred] };
  assert.equal(findAutofocusTarget(container), preferred);
  assert.equal(findAutofocusTarget({ querySelectorAll: () => [] }), null);
});

test("focusFirstTarget 跳过无效候选并核对 activeElement 真正落地后才停止", () => {
  const doc = { activeElement: null as unknown };
  const withDoc = (el: any) => Object.assign(el, { ownerDocument: doc });
  const landing = (el: any) => {
    el.focus = () => {
      el.focused += 1;
      doc.activeElement = el;
    };
    return el;
  };
  const button = withDoc(landing(fakeElement({ tag: "button" })));
  const later = withDoc(landing(fakeElement()));
  const rejected = withDoc(fakeElement()); // focus() 不报错但 activeElement 不变（如仍处 inert）
  const detached = withDoc(fakeElement({ connected: false }));
  assert.equal(focusFirstTarget([null, () => detached, button, later]), true);
  assert.deepEqual([button.focused, later.focused], [1, 0]);
  assert.equal(focusFirstTarget([rejected, later]), true);
  assert.deepEqual([rejected.focused, later.focused], [1, 1]);
  assert.equal(focusFirstTarget([rejected, detached, null]), false);
});
