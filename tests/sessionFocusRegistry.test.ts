import assert from "node:assert/strict";
import test from "node:test";
import {
  focusForegroundSessionInput,
  focusSessionInputSurface,
  registerSessionInputSurface,
} from "../src/services/sessionFocusRegistry.ts";

test("session input registry focuses by session id and cleans up on unregister", (t) => {
  const calls: unknown[] = [];
  const unregister = registerSessionInputSurface({
    sessionId: () => "front-1",
    focus: () => {
      calls.push("focus");
      return true;
    },
    isForeground: () => true,
  });
  t.after(unregister);

  assert.equal(focusSessionInputSurface("front-1"), true);
  assert.equal(focusSessionInputSurface("missing"), false);
  assert.deepEqual(calls, ["focus"]);

  unregister();
  assert.equal(focusSessionInputSurface("front-1"), false);
});

test("focusForegroundSessionInput focuses foreground surface directly and passes options once", (t) => {
  const calls: unknown[] = [];
  let foreground = false;
  const unregister = registerSessionInputSurface({
    sessionId: () => "bg-1",
    isForeground: () => false,
    focus: () => {
      calls.push("background");
      return true;
    },
  });
  const unregisterFg = registerSessionInputSurface({
    sessionId: () => "fg-1",
    isForeground: () => foreground,
    focus: (options) => {
      calls.push(["foreground", options]);
      return true;
    },
  });
  t.after(() => {
    unregister();
    unregisterFg();
  });

  assert.equal(focusForegroundSessionInput({ force: false }), false);
  assert.deepEqual(calls, ["background"].slice(1));

  foreground = true;
  assert.equal(focusForegroundSessionInput({ force: false }), true);
  assert.deepEqual(calls, [["foreground", { force: false }]]);
});

test("re-registering the same sessionId replaces the surface and old unregister keeps the new one", (t) => {
  const calls: unknown[] = [];
  const unregisterOld = registerSessionInputSurface({
    sessionId: () => "dup-session",
    isForeground: () => false,
    focus: () => {
      calls.push("old");
      return true;
    },
  });
  const unregisterNew = registerSessionInputSurface({
    sessionId: () => "dup-session",
    isForeground: () => false,
    focus: () => {
      calls.push("new");
      return true;
    },
  });
  t.after(() => {
    unregisterOld();
    unregisterNew();
  });

  assert.equal(focusSessionInputSurface("dup-session"), true);
  unregisterOld();
  assert.equal(focusSessionInputSurface("dup-session"), true);
  assert.deepEqual(calls, ["new", "new"]);
});
