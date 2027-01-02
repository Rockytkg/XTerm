import assert from "node:assert/strict";
import test from "node:test";
import {
  createLogger,
  isLogLevelEnabled,
  setGlobalLogLevel,
  summarizeValue,
} from "../src/utils/logger.ts";

// node --test 下 import.meta.env 为 undefined（非 DEV）：console 输出关闭，
// error/warn 仅在存在 window 时转发后端。

test("setGlobalLogLevel normalizes levels and gates production forwarding", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    setGlobalLogLevel("error");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete (globalThis as { window?: Window }).window;
  });
  globalThis.window = {} as unknown as Window & typeof globalThis;
  assert.equal(setGlobalLogLevel("debug"), "debug");
  assert.equal(setGlobalLogLevel("trace"), "trace");
  for (const bad of ["constructor", "verbose", "", undefined]) {
    assert.equal(setGlobalLogLevel(bad), "error");
  }
  setGlobalLogLevel("warn");
  assert.equal(isLogLevelEnabled("warn"), true);
  assert.equal(isLogLevelEnabled("info"), false);
  setGlobalLogLevel("error");
  assert.equal(isLogLevelEnabled("warn"), false);
});

test("summarizeValue truncates strings safely and bounds errors, cycles, collections and depth", () => {
  const long = summarizeValue("x".repeat(500)) as string;
  assert.equal(long.length, 160);
  assert.ok(long.endsWith("..."));
  const surrogate = summarizeValue(`${"a".repeat(156)}🙂xxx`) as string;
  assert.ok(surrogate.isWellFormed() && surrogate.length <= 160);
  assert.deepEqual(summarizeValue(new TypeError("boom")), {
    name: "TypeError",
    message: "boom",
    code: undefined,
    detail: undefined,
  });
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.deepEqual(summarizeValue(cyclic), { self: "[Circular]" });
  assert.deepEqual(summarizeValue([1, 2, 3, 4, 5, 6, 7]), [1, 2, 3, 4, 5, "...(2 more)"]);
  const objectSummary = summarizeValue(
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i])),
  ) as Record<string, unknown>;
  assert.equal(Object.keys(objectSummary).length, 9);
  assert.equal(objectSummary.__truncated, "4 more keys");
  assert.deepEqual(summarizeValue({ a: { b: { c: { d: 1 } } } }), { a: { b: "[Object]" } });
});

test("scoped logger children extend scope and emit is safe without window", () => {
  const parent = createLogger("frontend.test");
  assert.equal(parent.child("child-scope").scope, "frontend.test.child-scope");
  const contextual = parent.withContext({ requestId: "r1" });
  assert.equal(contextual.scope, "frontend.test");
  assert.equal(contextual.context.requestId, "r1");
  delete (globalThis as { window?: Window }).window;
  setGlobalLogLevel("error");
  assert.equal(isLogLevelEnabled("error"), false);
  assert.doesNotThrow(() => {
    contextual.error("event.failed", { detail: "x" });
    contextual.warn("event.degraded");
    contextual.info("event.invisible");
  });
});
