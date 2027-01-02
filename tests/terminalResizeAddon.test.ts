import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { TerminalResizeAddon } from "../src/utils/terminal/addons/resize/TerminalResizeAddon.ts";
import type { TerminalResizeAddonOptions } from "../src/utils/terminal/addons/resize/TerminalResizeAddon.ts";
import type { Terminal } from "@xterm/xterm";

type BackendSnapshot = Parameters<TerminalResizeAddonOptions["onBackendResize"]>[0];

function createAddon({
  enabled = true,
  onBackendResize = () => true,
}: {
  enabled?: boolean;
  onBackendResize?: TerminalResizeAddonOptions["onBackendResize"];
} = {}) {
  const terminal = {
    cols: 80,
    rows: 24,
    dimensions: { css: { cell: { width: 10, height: 5 } } },
    element: {},
    resizeCalls: [] as Array<{ cols: number; rows: number }>,
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.resizeCalls.push({ cols, rows });
    },
  };
  const mount = {
    clientWidth: 100,
    clientHeight: 50,
    getBoundingClientRect: () => ({ width: 100, height: 50 }),
  };
  const addon = new TerminalResizeAddon({
    getMount: () => mount as unknown as HTMLElement,
    getSessionId: () => "session-1",
    onFrontendResize: () => {},
    onBackendResize,
    canSyncBackend: () => true,
    isEnabled: () => enabled,
    isDisposed: () => false,
  });
  addon._terminal = terminal as unknown as Terminal;
  return { addon, mount, terminal };
}

function withWindow(callback: () => void) {
  const previousWindow = globalThis.window;
  globalThis.window = {
    getComputedStyle: () => ({
      getPropertyValue: (name: string) =>
        ({
          "padding-left": "0px",
          "padding-right": "0px",
          "padding-top": "0px",
          "padding-bottom": "0px",
          "--terminal-mount-inset-inline": "4px",
          "--terminal-mount-inset-block": "4px",
        })[name] || "",
    }),
  } as unknown as Window & typeof globalThis;
  try {
    return callback();
  } finally {
    if (previousWindow === undefined) delete (globalThis as Record<string, any>).window;
    else globalThis.window = previousWindow;
  }
}

test("fit uses public xterm dimensions and subtracts the terminal content inset", () => {
  withWindow(() => {
    const { addon, terminal } = createAddon();

    assert.equal(addon.fitIfNeeded(), true);
    assert.deepEqual(terminal.resizeCalls, [{ cols: 9, rows: 8 }]);
  });
});

test("a background terminal never applies a queued fit", () => {
  withWindow(() => {
    const { addon, terminal } = createAddon({ enabled: false });

    assert.equal(addon.fitIfNeeded(), false);
    assert.deepEqual(terminal.resizeCalls, []);
  });
});

test("backend synchronization includes pixel-only changes", () => {
  const snapshots: BackendSnapshot[] = [];
  const { addon } = createAddon({
    onBackendResize: (snapshot) => {
      snapshots.push(snapshot);
      return true;
    },
  });

  addon._lastObservedSize = { width: 100, height: 50 };
  addon.queueBackendSync({ cols: 80, rows: 24 }, { immediate: true });
  addon._lastObservedSize = { width: 120, height: 50 };
  addon.queueBackendSync({ cols: 80, rows: 24 }, { immediate: true });

  assert.deepEqual(
    snapshots.map(({ cols, rows, widthPx, heightPx }) => ({ cols, rows, widthPx, heightPx })),
    [
      { cols: 80, rows: 24, widthPx: 100, heightPx: 50 },
      { cols: 80, rows: 24, widthPx: 120, heightPx: 50 },
    ],
  );
});

test("scheduled refits do not sync pixels without an observed mount resize", () => {
  withWindow(() => {
    const snapshots: BackendSnapshot[] = [];
    const { addon } = createAddon({
      onBackendResize: (snapshot) => {
        snapshots.push(snapshot);
        return true;
      },
    });

    addon._lastObservedSize = { width: 100, height: 50 };
    addon._pendingPixelBackendSync = false;
    addon._flushFit();

    assert.deepEqual(snapshots, []);
  });
});

test("delayed refit settling does not enable pixel synchronization", () => {
  withWindow(() => {
    const previousRequestAnimationFrame = globalThis.requestAnimationFrame;
    const previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { addon } = createAddon();
      addon.scheduleFit();
      mock.timers.tick(48);

      assert.equal(addon._pendingPixelBackendSync, false);
      addon.reset();
    } finally {
      mock.timers.reset();
      if (previousRequestAnimationFrame === undefined)
        delete (globalThis as Record<string, any>).requestAnimationFrame;
      else globalThis.requestAnimationFrame = previousRequestAnimationFrame;
      if (previousCancelAnimationFrame === undefined)
        delete (globalThis as Record<string, any>).cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = previousCancelAnimationFrame;
    }
  });
});

test("observed mount resize still synchronizes pixel-only changes", () => {
  withWindow(() => {
    const previousRequestAnimationFrame = globalThis.requestAnimationFrame;
    const previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    try {
      const snapshots: BackendSnapshot[] = [];
      const { addon, mount, terminal } = createAddon({
        onBackendResize: (snapshot) => {
          snapshots.push(snapshot);
          return true;
        },
      });

      mount.clientWidth = 809;
      mount.clientHeight = 128;
      addon._lastObservedSize = { width: 808, height: 128 };
      addon._lastProposedGeometry = { cols: 80, rows: 24 };
      terminal.cols = 80;
      terminal.rows = 24;
      addon.handleObservedResize({ width: 809, height: 128 });
      addon._flushFit();
      addon._flushBackendSync();

      assert.deepEqual(
        snapshots.map(({ cols, rows, widthPx, heightPx }) => ({ cols, rows, widthPx, heightPx })),
        [{ cols: 80, rows: 24, widthPx: 809, heightPx: 128 }],
      );
      addon.reset();
    } finally {
      if (previousRequestAnimationFrame === undefined)
        delete (globalThis as Record<string, any>).requestAnimationFrame;
      else globalThis.requestAnimationFrame = previousRequestAnimationFrame;
      if (previousCancelAnimationFrame === undefined)
        delete (globalThis as Record<string, any>).cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = previousCancelAnimationFrame;
    }
  });
});

test("fit before activation sync uses the visible mount geometry", () => {
  withWindow(() => {
    const snapshots: BackendSnapshot[] = [];
    const { addon, terminal } = createAddon({
      onBackendResize: (snapshot) => {
        snapshots.push(snapshot);
        return true;
      },
    });

    addon._lastProposedGeometry = { cols: 0, rows: 0 };
    terminal.cols = 1;
    terminal.rows = 1;
    addon.fitIfNeeded();
    addon.queueBackendSync(null, { immediate: true });

    assert.deepEqual(terminal.resizeCalls, [{ cols: 9, rows: 8 }]);
    assert.deepEqual(
      snapshots.map(({ cols, rows }) => ({ cols, rows })),
      [{ cols: 9, rows: 8 }],
    );
  });
});

test("标签隐藏后取消在途尺寸防抖，切回时使用当前面板尺寸", (t) => {
  const snapshots: BackendSnapshot[] = [];
  const { addon, mount } = createAddon({ onBackendResize: (size) => snapshots.push(size) });
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    if (cancel) globalThis.cancelAnimationFrame = cancel;
    else delete (globalThis as Record<string, any>).cancelAnimationFrame;
  });
  let foreground = true;
  addon._isEnabled = () => foreground;
  addon._resizeObserver = { observe() {}, disconnect() {} } as unknown as ResizeObserver;
  addon.observe();
  addon._lastObservedSize = { width: 600, height: 300 };
  addon.queueBackendSync({ cols: 60, rows: 10 });
  foreground = false;
  addon.observe();
  foreground = true;
  mount.getBoundingClientRect = () => ({ width: 800, height: 400 });
  addon.observe();
  addon._flushBackendSync();
  assert.deepEqual(snapshots, []);
  addon.queueBackendSync(null, { immediate: true });
  const syncedSnapshots = snapshots as BackendSnapshot[];
  assert.equal(syncedSnapshots[0].widthPx, 800);
  assert.equal(syncedSnapshots[0].heightPx, 400);
});

test("旧会话排队的 resize 不发给新绑定", () => {
  const { addon } = createAddon({ onBackendResize: () => assert.fail("stale resize") });
  addon.queueBackendSync();
  addon._getSessionId = () => "session-2";
  addon._flushBackendSync();
});
