import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { prepareAndRevealMainWindow } from "../src/utils/mainWindowStartup.ts";

function deferred() {
  let resolve: (value?: unknown) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("reveals once in gate -> background -> reveal order without waiting for rAF", async () => {
  const calls: string[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  // 模拟隐藏 WebKitGTK 窗口：rAF 回调永远不会触发
  globalThis.requestAnimationFrame = () => 1;
  try {
    const outcome = await prepareAndRevealMainWindow({
      runGate: async () => {
        calls.push("gate");
      },
      onGateError: () => {
        calls.push("unexpected-gate-error");
      },
      syncWindowBackground: () => {
        calls.push("background");
      },
      revealWindow: async () => {
        calls.push("reveal");
      },
    });
    assert.deepEqual(calls, ["gate", "background", "reveal"]);
    assert.deepEqual(outcome, { backgroundError: null, revealError: null });
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
  }
});

test("gate error callback runs before reveal so the overlay is in the first visible frame", async () => {
  const failure = new Error("mount failed");
  const calls: string[] = [];
  const outcome = await prepareAndRevealMainWindow({
    runGate: async () => {
      throw failure;
    },
    onGateError: (timedOut, error) => {
      assert.equal(timedOut, false);
      assert.equal(error, failure);
      calls.push("overlay");
    },
    syncWindowBackground: () => calls.push("background"),
    revealWindow: async () => calls.push("reveal"),
  });
  assert.deepEqual(calls, ["overlay", "background", "reveal"]);
  assert.deepEqual(outcome, { backgroundError: null, revealError: null });
});

test("gate timeout reveals once and a late gate rejection never repeats error or reveal", async () => {
  const gate = deferred();
  const calls: string[] = [];
  const outcome = await prepareAndRevealMainWindow({
    runGate: () => gate.promise,
    onGateError: (timedOut) => {
      calls.push(`gate-error:${timedOut}`);
    },
    syncWindowBackground: () => {},
    revealWindow: async () => {
      calls.push("reveal");
    },
    gateTimeoutMs: 20,
  });
  assert.deepEqual(calls, ["gate-error:true", "reveal"]);
  assert.deepEqual(outcome, { backgroundError: null, revealError: null });

  gate.reject(new Error("late router failure"));
  await gate.promise.catch(() => {});
  assert.deepEqual(calls, ["gate-error:true", "reveal"]);
});

test("background and reveal failures are captured without skipping or repeating reveal", async () => {
  const backgroundFailure = new Error("style unavailable");
  const revealFailure = new Error("ipc unavailable");
  let revealCount = 0;
  const outcome = await prepareAndRevealMainWindow({
    runGate: async () => {},
    syncWindowBackground: () => {
      throw backgroundFailure;
    },
    revealWindow: async () => {
      revealCount++;
      throw revealFailure;
    },
  });
  assert.equal(outcome.backgroundError, backgroundFailure);
  assert.equal(outcome.revealError, revealFailure);
  assert.equal(revealCount, 1);
});

test("slow reveal IPC resolves without a competing frontend timeout", async () => {
  let revealFinished = false;
  const outcome = await prepareAndRevealMainWindow({
    runGate: async () => {},
    syncWindowBackground: () => {},
    revealWindow: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      revealFinished = true;
    },
  });
  assert.equal(revealFinished, true);
  assert.deepEqual(outcome, { backgroundError: null, revealError: null });
});

test("entry and index template keep no pre-reveal frame wait or hidden-window splash", () => {
  const root = new URL("../", import.meta.url);
  const mainSource = readFileSync(new URL("src/main.ts", root), "utf8");
  const html = readFileSync(new URL("index.html", root), "utf8");
  assert.doesNotMatch(mainSource, /requestAnimationFrame|getCurrentWindow/);
  assert.doesNotMatch(html, /startup-splash/);
});
