import assert from "node:assert/strict";
import test from "node:test";
import { eventShortcut, normalizeShortcut } from "../src/utils/shortcuts.ts";

test("normalizeShortcut aliases, sorts modifiers and keeps + as main key", () => {
  assert.equal(normalizeShortcut("Ctrl+Shift+C"), "c+ctrl+shift");
  assert.equal(normalizeShortcut("Command+K"), "k+meta");
  assert.equal(normalizeShortcut(""), "");
  assert.equal(normalizeShortcut(null), "");
  assert.equal(normalizeShortcut("+"), "+");
  assert.equal(
    normalizeShortcut("Ctrl++"),
    eventShortcut({ key: "+", code: "Equal", ctrlKey: true }),
  );
});

test("eventShortcut aligns space, function keys and modifier-only keys with normalization", () => {
  assert.equal(
    eventShortcut({ key: " ", code: "Space", ctrlKey: true }),
    normalizeShortcut("Ctrl+Space"),
  );
  assert.equal(eventShortcut({ key: "F12", code: "F12" }), normalizeShortcut("F12"));
  assert.equal(eventShortcut({ key: "Control", code: "ControlLeft", ctrlKey: true }), "ctrl");
});
