import assert from "node:assert/strict";
import test from "node:test";
import { releaseTerminalFocus } from "../src/utils/focusGuards.ts";
import { isEditableContextTarget } from "../src/utils/editableContext.ts";

test("releaseTerminalFocus only blurs session input for unhandled left clicks outside it", () => {
  let blurCalls = 0;
  const surface = { contains: () => false };
  const active = {
    closest: (s: string) => (s.includes("data-session-input") ? surface : null),
    blur: () => {
      blurCalls += 1;
    },
  };
  const currentTarget = { ownerDocument: { activeElement: active } as unknown as Document };
  const normalTarget = { closest: () => null };
  const tabTarget = {
    closest: (s: string) => (s.includes(".workspace-session-tab-item") ? {} : null),
  };
  const release = (e: Record<string, unknown> = {}, doc = currentTarget) =>
    releaseTerminalFocus({
      defaultPrevented: false,
      button: 0,
      target: normalTarget,
      currentTarget: doc,
      ...e,
    } as never);

  assert.equal(release({ target: tabTarget }), false);
  assert.equal(release({ defaultPrevented: true }), false);
  assert.equal(release({ button: 2 }), false);
  assert.equal(blurCalls, 0);

  assert.equal(release(), true);
  assert.equal(blurCalls, 1);

  const outsideDoc = {
    ownerDocument: {
      activeElement: { closest: () => null, blur: () => (blurCalls += 1) },
    } as unknown as Document,
  };
  assert.equal(release({}, outsideDoc), false);
  assert.equal(blurCalls, 1);
});

test("isEditableContextTarget recognizes input, contenteditable and CodeMirror targets", () => {
  assert.equal(isEditableContextTarget({ tagName: "input", closest: () => null }), true);
  assert.equal(
    isEditableContextTarget({ tagName: "div", isContentEditable: true, closest: () => null }),
    true,
  );
  const cmChild = {
    tagName: "span",
    isContentEditable: false,
    closest: (selector: string) => (selector.includes(".cm-editor") ? {} : null),
  };
  assert.equal(isEditableContextTarget(cmChild), true);
  assert.equal(isEditableContextTarget({ isContentEditable: false, closest: () => null }), false);
});
