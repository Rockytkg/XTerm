import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { DIALOG_EXIT_MS, useDialogExitTeardown } from "../src/composables/useDialogExitTeardown.ts";

// node --test 环境没有 window；用委托 stub 让 composable 走 mock.timers 替换后的全局函数。
globalThis.window = {
  setTimeout: (...args: any[]) => (setTimeout as (...a: any[]) => any)(...args),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
} as unknown as Window & typeof globalThis;
mock.timers.enable({ apis: ["setTimeout"] });

test("退场清理在动画窗口后执行一次，重开取消旧清理且重复调度只保留最新回调", () => {
  const { scheduleExitTeardown, cancelExitTeardown } = useDialogExitTeardown();
  const order: string[] = [];
  scheduleExitTeardown(() => order.push("first"));
  mock.timers.tick(DIALOG_EXIT_MS - 1);
  assert.equal(order.length, 0);
  mock.timers.tick(1);
  assert.deepEqual(order, ["first"]);
  scheduleExitTeardown(() => order.push("stale"));
  scheduleExitTeardown(() => order.push("fresh"));
  mock.timers.tick(DIALOG_EXIT_MS + 100);
  assert.deepEqual(order, ["first", "fresh"]);
  scheduleExitTeardown(() => order.push("cancelled"));
  cancelExitTeardown();
  mock.timers.tick(DIALOG_EXIT_MS + 100);
  assert.deepEqual(order, ["first", "fresh"]);
});
