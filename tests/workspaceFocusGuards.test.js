import assert from "node:assert/strict";
import test from "node:test";
import { releaseTerminalFocus } from "../src/utils/focusGuards.js";
import { isEditableContextTarget } from "../src/utils/editableContext.js";
import { createTerminalKeyHandler } from "../src/utils/terminal/createTerminalKeyHandler.js";

function fakeKeyEvent(overrides = {}) {
  return {
    type: "keydown",
    key: "c",
    code: "KeyC",
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...overrides,
  };
}

test("releaseTerminalFocus respects mousedown defaultPrevented and tab exclusions", () => {
  let blurCalls = 0;
  const active = {
    closest: (selector) => (selector.includes("data-session-input") ? surface : null),
    blur: () => {
      blurCalls += 1;
    },
  };
  const surface = { contains: () => false };
  const currentTarget = { ownerDocument: { activeElement: active } };
  const normalTarget = { closest: () => null };
  const tabTarget = {
    closest: (selector) => (selector.includes(".workspace-session-tab-item") ? {} : null),
  };

  assert.equal(
    releaseTerminalFocus({ defaultPrevented: false, button: 0, target: tabTarget, currentTarget }),
    false,
  );
  assert.equal(
    releaseTerminalFocus({
      defaultPrevented: true,
      button: 0,
      target: normalTarget,
      currentTarget,
    }),
    false,
  );
  assert.equal(
    releaseTerminalFocus({
      defaultPrevented: false,
      button: 2,
      target: normalTarget,
      currentTarget,
    }),
    false,
  );
  assert.equal(blurCalls, 0);

  assert.equal(
    releaseTerminalFocus({
      defaultPrevented: false,
      button: 0,
      target: normalTarget,
      currentTarget,
    }),
    true,
  );
  assert.equal(blurCalls, 1);
});

test("isEditableContextTarget recognizes CodeMirror and contenteditable ancestors", () => {
  const previousInput = globalThis.HTMLInputElement;
  const previousTextarea = globalThis.HTMLTextAreaElement;
  globalThis.HTMLInputElement = class HTMLInputElement {};
  globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {};
  try {
    const cmChild = {
      isContentEditable: false,
      closest: (selector) => (selector.includes(".cm-editor") ? {} : null),
    };
    assert.equal(isEditableContextTarget(cmChild), true);
    assert.equal(isEditableContextTarget({ isContentEditable: false, closest: () => null }), false);
  } finally {
    if (previousInput === undefined) delete globalThis.HTMLInputElement;
    else globalThis.HTMLInputElement = previousInput;
    if (previousTextarea === undefined) delete globalThis.HTMLTextAreaElement;
    else globalThis.HTMLTextAreaElement = previousTextarea;
  }
});

test("xterm custom key handler handles terminal combos and skips already prevented events", () => {
  const calls = [];
  const handler = createTerminalKeyHandler({
    useBsBackspace: () => true,
    copySelection: () => calls.push("copy"),
    hasSelection: () => true,
    pasteClipboard: () => calls.push("paste"),
    sendInput: (data) => calls.push(`input:${data}`),
    canOpenSearch: () => true,
    openSearch: () => calls.push("search"),
    searchShortcut: "Ctrl+Shift+F",
    isMac: false,
  });

  const ctrlC = fakeKeyEvent({ key: "c", ctrlKey: true });
  assert.equal(handler(ctrlC), false);
  assert.equal(ctrlC.defaultPrevented, true);
  assert.deepEqual(calls, ["copy"]);

  calls.length = 0;
  const alreadyHandled = fakeKeyEvent({ key: "c", ctrlKey: true, defaultPrevented: true });
  assert.equal(handler(alreadyHandled), true);
  assert.deepEqual(calls, []);

  const backspace = fakeKeyEvent({ key: "Backspace", code: "Backspace", ctrlKey: false });
  assert.equal(handler(backspace), false);
  assert.equal(backspace.defaultPrevented, true);
  assert.deepEqual(calls, ["input:\b"]);
});
