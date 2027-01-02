import assert from "node:assert/strict";
import test from "node:test";
import { releaseTerminalFocus } from "../src/utils/focusGuards.ts";
import { isEditableContextTarget } from "../src/utils/editableContext.ts";
import { createTerminalKeyHandler } from "../src/utils/terminal/createTerminalKeyHandler.ts";

function fakeKeyEvent(overrides: Record<string, unknown> = {}) {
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
    preventDefault(this: { defaultPrevented: boolean }) {
      this.defaultPrevented = true;
    },
    stopPropagation(this: { propagationStopped: boolean }) {
      this.propagationStopped = true;
    },
    ...overrides,
  } as unknown as KeyboardEvent;
}

test("releaseTerminalFocus respects mousedown defaultPrevented and tab exclusions", () => {
  let blurCalls = 0;
  const active = {
    closest: (selector: string) => (selector.includes("data-session-input") ? surface : null),
    blur: () => {
      blurCalls += 1;
    },
  };
  const surface = { contains: () => false };
  const currentTarget = { ownerDocument: { activeElement: active } as unknown as Document };
  const normalTarget = { closest: () => null };
  const tabTarget = {
    closest: (selector: string) =>
      selector.includes(".workspace-session-tab-item") ? ({} as Element) : null,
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
  // 当前焦点不在会话输入面内时不触发 blur。
  assert.equal(
    releaseTerminalFocus({
      currentTarget: {
        ownerDocument: {
          activeElement: {
            closest: () => null,
            blur: () => {
              blurCalls += 1;
            },
          },
        },
      } as unknown as HTMLElement,
      target: normalTarget,
      button: 0,
      defaultPrevented: false,
    }),
    false,
  );
  assert.equal(blurCalls, 1);
});

test("isEditableContextTarget recognizes CodeMirror and contenteditable ancestors", () => {
  const previousInput = globalThis.HTMLInputElement;
  const previousTextarea = globalThis.HTMLTextAreaElement;
  globalThis.HTMLInputElement = class HTMLInputElement {} as unknown as typeof HTMLInputElement;
  globalThis.HTMLTextAreaElement =
    class HTMLTextAreaElement {} as unknown as typeof HTMLTextAreaElement;
  try {
    const cmChild = {
      isContentEditable: false,
      closest: (selector: string) => (selector.includes(".cm-editor") ? {} : null),
    };
    assert.equal(isEditableContextTarget(cmChild), true);
    assert.equal(isEditableContextTarget({ isContentEditable: false, closest: () => null }), false);
  } finally {
    if (previousInput === undefined)
      delete (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement;
    else globalThis.HTMLInputElement = previousInput;
    if (previousTextarea === undefined)
      delete (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement;
    else globalThis.HTMLTextAreaElement = previousTextarea;
  }
});

test("xterm custom key handler handles terminal combos and skips already prevented events", () => {
  const calls: string[] = [];
  const handler = createTerminalKeyHandler({
    useBsBackspace: () => true,
    copySelection: () => calls.push("copy"),
    hasSelection: () => true,
    pasteClipboard: () => calls.push("paste"),
    sendInput: (data: string) => calls.push(`input:${data}`),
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
