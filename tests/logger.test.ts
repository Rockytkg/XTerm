import assert from "node:assert/strict";
import test from "node:test";
import {
  createLogger,
  isLogLevelEnabled,
  setGlobalLogLevel,
  summarizeValue,
} from "../src/utils/logger.ts";

// node --test 环境下 import.meta.env 为 undefined，logger 处于生产模式
// （DEV_CONSOLE_ENABLED=false），console 输出关闭，error/warn 仅在存在
// window 时转发后端——此处验证纯函数与级别门控逻辑。

test("setGlobalLogLevel accepts known levels", () => {
  assert.equal(setGlobalLogLevel("debug"), "debug");
  assert.equal(setGlobalLogLevel("trace"), "trace");
});

test("setGlobalLogLevel falls back to the default for unknown levels", () => {
  // 非 DEV 环境默认级别为 error
  assert.equal(setGlobalLogLevel("constructor"), "error");
  assert.equal(setGlobalLogLevel("verbose"), "error");
  assert.equal(setGlobalLogLevel(""), "error");
  assert.equal(setGlobalLogLevel(undefined), "error");
});

test("production log filtering follows the configured level", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    setGlobalLogLevel("error");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete (globalThis as { window?: Window }).window;
  });
  globalThis.window = {} as unknown as Window & typeof globalThis;
  setGlobalLogLevel("error");
  assert.equal(isLogLevelEnabled("warn"), false);
  setGlobalLogLevel("warn");
  assert.equal(isLogLevelEnabled("warn"), true);
  assert.equal(isLogLevelEnabled("info"), false);
});

test("summarizeValue truncates long strings", () => {
  const long = "x".repeat(500);
  const summary = summarizeValue(long) as string;
  assert.equal(summary.length, 160);
  assert.ok(summary.endsWith("..."));
});

test("summarizeValue truncates strings without splitting surrogate pairs", () => {
  const summary = summarizeValue(`${"a".repeat(156)}🙂xxx`) as string;
  assert.equal(summary.isWellFormed(), true);
  assert.ok(summary.length <= 160);
  assert.equal(summary, `${"a".repeat(156)}...`);
});

test("summarizeValue summarizes errors structurally", () => {
  const summary = summarizeValue(new TypeError("boom"));
  assert.deepEqual(summary, {
    name: "TypeError",
    message: "boom",
    code: undefined,
    detail: undefined,
  });
});

test("summarizeValue is cycle-safe", () => {
  const value: { self: unknown } = { self: null };
  value.self = value;
  const summary = summarizeValue(value) as Record<string, unknown>;
  assert.equal(summary.self, "[Circular]");
});

test("summarizeValue caps arrays and object keys", () => {
  const arraySummary = summarizeValue([1, 2, 3, 4, 5, 6, 7]) as unknown[];
  assert.equal(arraySummary.length, 6);
  assert.equal(arraySummary[5], "...(2 more)");

  const objectSummary = summarizeValue(
    Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, index])),
  ) as Record<string, unknown>;
  assert.equal(Object.keys(objectSummary).length, 9);
  assert.equal(objectSummary.__truncated, "4 more keys");
});

test("summarizeValue bounds nesting depth", () => {
  const summary = summarizeValue({ a: { b: { c: { d: 1 } } } }) as { a: { b: unknown } };
  assert.equal(summary.a.b, "[Object]");
});

test("scoped logger children extend the parent scope", () => {
  const parent = createLogger("frontend.test");
  const child = parent.child("child-scope");
  assert.equal(child.scope, "frontend.test.child-scope");
  const contextual = parent.withContext({ requestId: "r1" });
  assert.equal(contextual.scope, "frontend.test");
  assert.equal(contextual.context.requestId, "r1");
});

test("emit in non-DEV without window does not throw or forward", () => {
  const logger = createLogger("frontend.test.emit");
  setGlobalLogLevel("error");
  assert.equal(isLogLevelEnabled("error"), false);
  assert.equal(isLogLevelEnabled("warn"), false);
  assert.equal(isLogLevelEnabled("info"), false);
  logger.error("event.failed", { detail: "x" });
  logger.warn("event.degraded");
  logger.info("event.invisible");
});
