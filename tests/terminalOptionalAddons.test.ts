import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import type { Terminal } from "@xterm/xterm";
import { useTerminalOptionalAddons } from "../src/composables/useTerminalOptionalAddons.ts";

// 动态 import（@xterm/addon-webgl）与异步恢复链需要真实宏任务推进；只 mock setTimeout。
async function flushAsyncWork() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function createHarness(
  options: {
    detectRenderer?: () => Promise<{ renderer: string; software: boolean }>;
    loadAddonImpl?: () => void;
  } = {},
) {
  const warns: string[] = [];
  const terminal = {
    rows: 24,
    loadAddon: mock.fn((_addon: unknown) => options.loadAddonImpl?.()),
    dispose: () => {},
  };
  const context = {
    generation: 1,
    disposed: false,
    terminal: terminal as unknown as Terminal,
    terminalWebgl: true,
    terminalCustomGlyphs: false,
    isForegroundRuntime: true,
  };
  const addons = useTerminalOptionalAddons({
    logger: { info: () => {}, warn: (msg: string) => void warns.push(msg) },
    getContext: () => context,
    loadAddon: () => {},
    detectRenderer:
      options.detectRenderer ??
      (async () => ({ renderer: "ANGLE (NVIDIA GeForce RTX 4070)", software: false })),
  });
  return {
    addons,
    warns,
    terminal,
    loads: () => terminal.loadAddon.mock.callCount(),
    addonAt: (i: number) => terminal.loadAddon.mock.calls[i].arguments[0] as any,
  };
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

test("上下文丢失按 2s/5s/15s 退避恢复且不闩锁；退避未到期常规 sync 不抢跑；成功后常规 sync 不重复加载", async () => {
  let failRecovery = false;
  const h = createHarness({
    loadAddonImpl: () => {
      if (failRecovery) throw new Error("WebGL2 not supported");
    },
  });
  await h.addons.syncTerminalRenderer();
  assert.equal(h.loads(), 1);
  failRecovery = true;
  h.addonAt(0)._onContextLoss.fire();
  mock.timers.tick(1_999);
  await h.addons.syncTerminalRenderer();
  assert.equal(h.loads(), 1, "退避期内常规 sync 不得抢跑加载");
  for (const [ms, expected] of [
    [1, 2],
    [5_000, 3],
  ] as const) {
    mock.timers.tick(ms);
    await flushAsyncWork();
    assert.equal(h.loads(), expected);
  }
  failRecovery = false;
  mock.timers.tick(15_000);
  await flushAsyncWork();
  assert.equal(h.loads(), 4);
  await h.addons.syncTerminalRenderer();
  assert.equal(h.loads(), 4);
});

test("软件光栅识别后留在 DOM 并在当前 generation 闩锁不反复探测", async () => {
  const h = createHarness({
    detectRenderer: async () => ({
      renderer: "ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)",
      software: true,
    }),
  });
  await h.addons.syncTerminalRenderer();
  await h.addons.syncTerminalRenderer();
  assert.equal(h.loads(), 0);
  assert.equal(h.warns.length, 1);
});

test("30s 窗口内连续 3 次快速丢失停在 DOM 直到 reloadWebglRenderer 复位闩锁", async () => {
  const h = createHarness();
  await h.addons.syncTerminalRenderer();
  for (let loss = 0; loss < 3; loss++) {
    h.addonAt(loss)._onContextLoss.fire();
    if (loss < 2) {
      mock.timers.tick(2_000);
      await flushAsyncWork();
    }
  }
  assert.equal(h.loads(), 3);
  mock.timers.tick(15_000);
  await flushAsyncWork();
  await h.addons.syncTerminalRenderer();
  assert.equal(h.loads(), 3);
  await h.addons.reloadWebglRenderer();
  await flushAsyncWork();
  assert.equal(h.loads(), 4);
});
