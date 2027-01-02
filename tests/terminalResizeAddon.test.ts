import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import { TerminalResizeAddon } from "../src/utils/terminal/addons/resize/TerminalResizeAddon.ts";
import type { TerminalResizeAddonOptions } from "../src/utils/terminal/addons/resize/TerminalResizeAddon.ts";
import type { Terminal } from "@xterm/xterm";

type BackendSnapshot = Parameters<TerminalResizeAddonOptions["onBackendResize"]>[0];

globalThis.window = {
  getComputedStyle: () => ({
    getPropertyValue: (name: string) =>
      ({ "--terminal-mount-inset-inline": "4px", "--terminal-mount-inset-block": "4px" })[name] ||
      "0px",
  }),
} as unknown as Window & typeof globalThis;
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function createAddon(
  t: TestContext,
  onBackendResize: TerminalResizeAddonOptions["onBackendResize"] = () => true,
) {
  const state = { enabled: true, sessionId: "session-1" };
  const terminal = {
    cols: 80,
    rows: 24,
    dimensions: { css: { cell: { width: 10, height: 5 } } },
    element: {},
    resizeCalls: [] as Array<{ cols: number; rows: number }>,
    onResize: () => ({ dispose: () => {} }),
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.resizeCalls.push({ cols, rows });
    },
  };
  const mount = {
    clientWidth: 100,
    clientHeight: 50,
    getBoundingClientRect: () => ({ width: mount.clientWidth, height: mount.clientHeight }),
  };
  const addon = new TerminalResizeAddon({
    getMount: () => mount as unknown as HTMLElement,
    getSessionId: () => state.sessionId,
    onFrontendResize: () => {},
    onBackendResize,
    canSyncBackend: () => true,
    isEnabled: () => state.enabled,
    isDisposed: () => false,
  });
  addon.activate(terminal as unknown as Terminal);
  t.after(() => addon.dispose());
  return { addon, mount, terminal, state };
}

function pixelView(snapshots: BackendSnapshot[]) {
  return snapshots.map(({ cols, rows, widthPx, heightPx }) => ({ cols, rows, widthPx, heightPx }));
}

test("fitIfNeeded 扣除内缩且去重未变几何，禁用时不 fit；激活后首次 fit 同步可见几何", (t) => {
  const snapshots: BackendSnapshot[] = [];
  const { addon, terminal, state } = createAddon(t, (size) => (snapshots.push(size), true));
  assert.equal(addon.fitIfNeeded(), true);
  assert.deepEqual(terminal.resizeCalls, [{ cols: 9, rows: 8 }]); // (100-8)/10=9, (50-8)/5=8
  assert.equal(addon.fitIfNeeded(), false);
  state.enabled = false;
  assert.equal(addon.fitIfNeeded(), false);
  assert.equal(terminal.resizeCalls.length, 1);
  state.enabled = true;
  terminal.cols = 1;
  terminal.rows = 1;
  addon.fitIfNeeded();
  addon.queueBackendSync(null, { immediate: true });
  assert.deepEqual(pixelView(snapshots), [{ cols: 9, rows: 8, widthPx: 100, heightPx: 50 }]);
});

test("后端同步包含像素级变化且去重未变快照，切换会话绑定后丢弃旧会话排队的 resize", (t) => {
  const snapshots: BackendSnapshot[] = [];
  const { addon, state } = createAddon(t, (size) => (snapshots.push(size), true));
  addon._lastObservedSize = { width: 100, height: 50 };
  addon.queueBackendSync({ cols: 80, rows: 24 }, { immediate: true });
  addon._lastObservedSize = { width: 120, height: 50 };
  addon.queueBackendSync({ cols: 80, rows: 24 }, { immediate: true });
  addon.queueBackendSync({ cols: 80, rows: 24 }, { immediate: true });
  assert.deepEqual(pixelView(snapshots), [
    { cols: 80, rows: 24, widthPx: 100, heightPx: 50 },
    { cols: 80, rows: 24, widthPx: 120, heightPx: 50 },
  ]);
  addon.queueBackendSync({ cols: 90, rows: 30 });
  state.sessionId = "session-2";
  addon._flushBackendSync();
  assert.equal(snapshots.length, 2);
});

test("仅计划重排（非挂载尺寸观测变化）不同步像素；观测到尺寸变化才同步像素", (t) => {
  const snapshots: BackendSnapshot[] = [];
  const { addon } = createAddon(t, (size) => (snapshots.push(size), true));
  addon._lastObservedSize = { width: 100, height: 50 };
  addon.scheduleFit();
  addon._flushFit();
  addon._flushBackendSync();
  assert.equal(snapshots.length, 0);
  addon.handleObservedResize({ width: 120, height: 50 });
  addon._flushFit();
  addon._flushBackendSync();
  assert.deepEqual(pixelView(snapshots), [{ cols: 9, rows: 8, widthPx: 120, heightPx: 50 }]);
});

test("标签隐藏取消在途尺寸防抖，切回可见时使用当前面板尺寸", (t) => {
  const snapshots: BackendSnapshot[] = [];
  const { addon, mount, state } = createAddon(t, (size) => (snapshots.push(size), true));
  addon.observe();
  addon.queueBackendSync({ cols: 60, rows: 10 });
  state.enabled = false;
  addon.observe();
  state.enabled = true;
  mount.clientWidth = 800;
  mount.clientHeight = 400;
  addon.observe();
  addon._flushBackendSync();
  assert.equal(snapshots.length, 0);
  addon.queueBackendSync(null, { immediate: true });
  assert.deepEqual(
    snapshots.map((s) => [s.widthPx, s.heightPx]),
    [[800, 400]],
  );
});
