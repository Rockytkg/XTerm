import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockSftpServiceLoader.mjs", import.meta.url);

const { isSftpShortcutInScope } = await import("../src/composables/useSftpBrowser.js");

function elementTarget({
  tagName = "DIV",
  type = "",
  matches = [],
  isContentEditable = false,
} = {}) {
  const set = new Set(matches);
  return {
    nodeType: 1,
    tagName,
    type,
    isContentEditable,
    closest(selector) {
      const parts = selector.split(",").map((part) => part.trim());
      return parts.some((part) => set.has(part)) ? this : null;
    },
  };
}

function scope(overrides = {}, options) {
  return isSftpShortcutInScope(
    {
      event: { target: elementTarget() },
      visible: true,
      routeActive: true,
      activeTab: "sftp",
      modalOpen: false,
      contextMenuOpen: false,
      insidePanel: true,
      ...overrides,
    },
    options,
  );
}

test("SFTP shortcuts only run on workspace route with sftp tab visible and inside panel", () => {
  assert.equal(scope(), true);
  assert.equal(scope({ visible: false }), false);
  assert.equal(scope({ routeActive: false }), false);
  assert.equal(scope({ activeTab: "shell" }), false);
  assert.equal(scope({ insidePanel: false }), false);
  assert.equal(scope({ insidePanel: false, event: { target: elementTarget() } }), false);
});

test("SFTP shortcuts yield to open modals, context menus, dialogs and menu targets", () => {
  assert.equal(scope({ modalOpen: true }), false);
  assert.equal(scope({ contextMenuOpen: true }), false);
  for (const selector of ["[role='dialog']", "[role='alertdialog']", "[role='menu']"]) {
    const target = elementTarget({ matches: [selector] });
    assert.equal(scope({ event: { target } }), false, selector);
  }
});

test("SFTP shortcuts never fire inside inputs, contenteditable or CodeMirror targets", () => {
  const targets = [
    elementTarget({ tagName: "INPUT", type: "text" }),
    elementTarget({ tagName: "TEXTAREA" }),
    elementTarget({ tagName: "SELECT" }),
    elementTarget({ isContentEditable: true }),
    elementTarget({ matches: [".cm-editor"] }),
    elementTarget({ matches: ['[contenteditable]:not([contenteditable="false"])'] }),
  ];
  for (const target of targets) {
    assert.equal(scope({ event: { target } }), false);
    assert.equal(scope({ event: { target } }, { allowInTextEditor: true }), true);
  }
});

test("SFTP shortcuts tolerate null or plain object event targets", () => {
  assert.equal(scope({ event: null, insidePanel: true }), true);
  assert.equal(scope({ event: { target: null } }), true);
  assert.equal(scope({ event: { target: {} } }), true);
});
