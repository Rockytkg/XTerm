import assert from "node:assert/strict";
import test from "node:test";
import { prepareAndRevealMainWindow } from "../src/utils/mainWindowStartup.ts";

test("门控后按 gate -> background -> reveal 显窗一次不等隐藏窗口 rAF，慢显窗无竞争超时", async () => {
  const calls: string[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 1; // 隐藏 WebKitGTK 窗口中 rAF 永不回调
  try {
    const outcome = await prepareAndRevealMainWindow({
      runGate: async () => void calls.push("gate"),
      onGateError: () => calls.push("unexpected-gate-error"),
      syncWindowBackground: () => void calls.push("background"),
      revealWindow: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        calls.push("reveal");
      },
    });
    assert.deepEqual(calls, ["gate", "background", "reveal"]);
    assert.deepEqual(outcome, { backgroundError: null, revealError: null });
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
  }
});

test("门控失败回调先于显窗以呈现首帧错误浮层；背景与显窗异常被捕获且显窗只尝试一次", async () => {
  const failure = new Error("mount failed");
  const calls: string[] = [];
  await prepareAndRevealMainWindow({
    runGate: async () => {
      throw failure;
    },
    onGateError: (timedOut, error) => {
      assert.deepEqual([timedOut, error], [false, failure]);
      calls.push("overlay");
    },
    syncWindowBackground: () => void calls.push("background"),
    revealWindow: async () => void calls.push("reveal"),
  });
  assert.deepEqual(calls, ["overlay", "background", "reveal"]);
  const bgErr = new Error("style unavailable");
  const revealErr = new Error("ipc unavailable");
  let revealCount = 0;
  const outcome = await prepareAndRevealMainWindow({
    runGate: async () => {},
    syncWindowBackground: () => {
      throw bgErr;
    },
    revealWindow: async () => {
      revealCount++;
      throw revealErr;
    },
  });
  assert.deepEqual(outcome, { backgroundError: bgErr, revealError: revealErr });
  assert.equal(revealCount, 1);
});

test("门控超时只显窗一次并报告 timedOut，迟到的门控拒绝不再重复报错或显窗", async () => {
  const gate = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const outcome = await prepareAndRevealMainWindow({
    runGate: () => gate.promise,
    onGateError: (timedOut) => void calls.push(`gate-error:${timedOut}`),
    syncWindowBackground: () => {},
    revealWindow: async () => void calls.push("reveal"),
    gateTimeoutMs: 20,
  });
  assert.deepEqual(calls, ["gate-error:true", "reveal"]);
  assert.deepEqual(outcome, { backgroundError: null, revealError: null });
  gate.reject(new Error("late router failure"));
  await gate.promise.catch(() => {});
  assert.deepEqual(calls, ["gate-error:true", "reveal"]);
});
