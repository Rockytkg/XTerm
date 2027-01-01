import assert from "node:assert/strict";
import test from "node:test";
import {
  focusForegroundSessionInput,
  focusSessionInputSurface,
  hasSessionInputSurface,
  registerSessionInputSurface,
} from "../src/services/sessionFocusRegistry.js";

test("session input registry focuses by frontend session id and cleans up on unregister", (t) => {
  const calls = [];
  let foreground = true;
  const unregister = registerSessionInputSurface(() => "front-1", {
    focus: (options) => {
      calls.push(options);
      return true;
    },
    isForeground: () => foreground,
    getElement: () => null,
  });
  t.after(unregister);

  assert.equal(hasSessionInputSurface("front-1"), true);
  assert.equal(hasSessionInputSurface("back-1"), false);
  assert.equal(focusSessionInputSurface("front-1", { recover: true }), true);
  assert.deepEqual(calls, [{ recover: true }]);

  foreground = false;
  assert.equal(focusForegroundSessionInput({ recover: false }), false);
  foreground = true;
  assert.equal(focusForegroundSessionInput({ recover: true }), true);

  unregister();
  assert.equal(focusSessionInputSurface("front-1"), false);
});

test("session input registry isolates throwing handlers and returns focus false", (t) => {
  const unregister = registerSessionInputSurface("s2", {
    focus: () => {
      throw new Error("destroyed");
    },
    isForeground: () => true,
    getElement: () => null,
  });
  t.after(unregister);
  assert.equal(focusSessionInputSurface("s2"), false);
  assert.equal(focusForegroundSessionInput(), false);
});
