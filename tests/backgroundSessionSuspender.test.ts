import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundSessionSuspender } from "../src/utils/terminal/backgroundSessionSuspender.ts";

function createSuspenderHarness(background = true) {
  const timers = new Map<number, () => void>();
  let nextHandle = 1;
  let isBackground = background;
  const calls: string[] = [];
  const suspender = createBackgroundSessionSuspender({
    isBackground: () => isBackground,
    suspend: () => calls.push("suspend"),
    resume: () => calls.push("resume"),
    setTimer: (callback) => {
      const handle = nextHandle++;
      timers.set(handle, callback);
      return handle;
    },
    clearTimer: (handle) => void timers.delete(Number(handle)),
  });
  return {
    suspender,
    calls,
    timers,
    setBackground: (value: boolean) => {
      isBackground = value;
    },
    fireAll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const callback of pending) callback();
    },
  };
}

test("后台延迟挂起：提前回前台取消、快速切换不叠定时器、回前台只恢复一次", () => {
  const h = createSuspenderHarness();
  h.suspender.sync(false);
  h.suspender.sync(true);
  h.fireAll();
  assert.deepEqual(h.calls, []);
  h.suspender.sync(false);
  h.suspender.sync(true);
  h.suspender.sync(false);
  h.suspender.sync(false);
  assert.equal(h.timers.size, 1);
  h.fireAll();
  assert.deepEqual([...h.calls, h.suspender.suspended], ["suspend", true]);
  h.suspender.sync(true);
  h.suspender.sync(true);
  assert.deepEqual([...h.calls, h.suspender.suspended], ["suspend", "resume", false]);
});

test("计时期间已非后台或 dispose 时不触发挂起", () => {
  const silent = createSuspenderHarness();
  silent.suspender.sync(false);
  silent.setBackground(false);
  silent.fireAll();
  assert.deepEqual(silent.calls, []);
  const disposed = createSuspenderHarness();
  disposed.suspender.sync(false);
  disposed.suspender.dispose();
  disposed.fireAll();
  assert.deepEqual(disposed.calls, []);
});
