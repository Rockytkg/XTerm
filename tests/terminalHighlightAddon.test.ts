import assert from "node:assert/strict";
import test from "node:test";
import type { Terminal } from "@xterm/xterm";
import { TerminalHighlightAddon } from "../src/utils/terminal/addons/highlight/TerminalHighlightAddon.ts";
import { compileTerminalHighlightRules } from "../src/utils/terminal/highlightRules.ts";

function createDisposable(dispose: () => void) {
  return { dispose };
}

function createTerminalHarness(initialText: string | string[] = "ERROR") {
  let lines = Array.isArray(initialText) ? [...initialText] : [initialText];
  let render: ((event: { start: number; end: number }) => void) | null | undefined;
  let scroll: (() => void) | null | undefined;
  let decorationDisposeCount = 0;
  const registeredDecorations: any[] = [];
  const registeredMarkers: any[] = [];
  const terminal = {
    cols: 32,
    rows: 1,
    buffer: {
      active: {
        baseY: 0,
        cursorY: 0,
        length: lines.length,
        viewportY: 0,
        getLine: (row: number) => ({
          getCell: (column: number) => ({
            getChars: () => lines[row]?.[column] || " ",
            getWidth: () => 1,
          }),
          translateToString: () => lines[row] || "",
        }),
      },
    },
    onRender: (handler: (event: { start: number; end: number }) => void) => {
      render = handler;
      return createDisposable(() => {
        if (render === handler) render = null;
      });
    },
    onResize: () => createDisposable(() => {}),
    onScroll: (handler: () => void) => {
      scroll = handler;
      return createDisposable(() => {
        if (scroll === handler) scroll = null;
      });
    },
    registerDecoration: (options: any) => {
      registeredDecorations.push(options);
      return createDisposable(() => {
        decorationDisposeCount += 1;
      });
    },
    registerMarker: (offset: number) => {
      const listeners = new Set<() => void>();
      const marker = {
        isDisposed: false,
        line: terminal.buffer.active.baseY + terminal.buffer.active.cursorY + offset,
        dispose() {
          if (marker.isDisposed) return;
          marker.isDisposed = true;
          for (const listener of [...listeners]) listener();
        },
        onDispose(listener: () => void) {
          listeners.add(listener);
          return createDisposable(() => listeners.delete(listener));
        },
      };
      registeredMarkers.push(marker);
      return marker;
    },
  };

  return {
    emitScroll: () => scroll?.(),
    emitRender: (event = { start: 0, end: 0 }) => render?.(event),
    get decorationDisposeCount() {
      return decorationDisposeCount;
    },
    registeredDecorations,
    registeredMarkers,
    setText: (value: string) => {
      lines[0] = value;
    },
    setLines: (value: string[]) => {
      lines = [...value];
      terminal.buffer.active.length = lines.length;
    },
    terminal: terminal as unknown as Terminal,
  };
}

function installAnimationFrameHarness() {
  const callbacks = new Map<number, () => void>();
  let nextId = 1;
  const previousRequest = globalThis.requestAnimationFrame;
  const previousCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: () => void) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  }) as unknown as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = (id: number) => callbacks.delete(id);
  return {
    flush() {
      while (callbacks.size > 0) {
        const batch = [...callbacks.values()];
        callbacks.clear();
        for (const callback of batch) callback();
      }
    },
    restore() {
      globalThis.requestAnimationFrame = previousRequest;
      globalThis.cancelAnimationFrame = previousCancel;
    },
  };
}

const RULE_SET = {
  hash: "error-rule",
  rules: [
    {
      caseSensitive: true,
      foregroundColor: "#ff0000",
      matchType: "text",
      pattern: "ERROR",
    },
  ],
};

test("rendered rows refresh highlights without a parser notification", () => {
  const frames = installAnimationFrameHarness();
  try {
    const harness = createTerminalHarness("ERROR one");
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    harness.setText("prefix ERROR two");
    // xterm 在脏行提交后才触发 onRender；插件有意不在 onWriteParsed 时扫描，
    // 因为解析器切片并不等同于渲染器的脏行范围
    harness.emitRender?.({ start: 0, end: 0 });
    frames.flush();

    assert.equal(harness.decorationDisposeCount, 1);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("scrolling within the overscan window keeps existing decorations", () => {
  const frames = installAnimationFrameHarness();
  try {
    const harness = createTerminalHarness(["ERROR first", ...Array(9).fill("plain")]);
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    (harness.terminal.buffer.active as { viewportY: number }).viewportY = 1;
    harness.emitScroll();
    frames.flush();

    assert.equal(harness.decorationDisposeCount, 0);
    assert.equal(harness.registeredDecorations.length, 1);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("scrolling far outside the scan window releases decorations and restores them on scroll back", () => {
  // decoration 注册后本会一直存活到 scrollback 裁剪；只在扫描窗口内保留可避免
  // 长会话里无界累积（增删会触发按行刷新，装饰层还会遍历全部条目）。
  const frames = installAnimationFrameHarness();
  try {
    const harness = createTerminalHarness(["ERROR first", ...Array(9).fill("plain"), "ERROR last"]);
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    // 滚到远端：窗口外的 row 0 释放，窗口内的 row 10 新建。
    (harness.terminal.buffer.active as { viewportY: number }).viewportY = 10;
    harness.emitScroll();
    frames.flush();

    assert.equal(harness.decorationDisposeCount, 1);
    assert.equal(harness.registeredDecorations.length, 2);

    // 滚回来：row 0 按行文本重建，row 10 释放。
    (harness.terminal.buffer.active as { viewportY: number }).viewportY = 0;
    harness.emitScroll();
    frames.flush();

    assert.equal(harness.registeredDecorations.length, 3);
    assert.equal(harness.decorationDisposeCount, 2);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("a fast scroll replaces stale queued viewport work", () => {
  const frames = installAnimationFrameHarness();
  try {
    const lines = Array(100).fill("plain");
    lines[99] = "ERROR current viewport";
    const harness = createTerminalHarness(lines);
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);

    (harness.terminal.buffer.active as { viewportY: number }).viewportY = 99;
    harness.emitScroll();
    frames.flush();

    assert.equal(harness.registeredDecorations.length, 1);
    assert.equal(harness.registeredDecorations[0].marker.line, 99);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("scrollback trimming reindexes a surviving marker without recreating its decoration", () => {
  const frames = installAnimationFrameHarness();
  try {
    const harness = createTerminalHarness([
      "discarded",
      "plain",
      "plain",
      "plain",
      "plain",
      "ERROR survives",
    ]);
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    harness.setLines(["plain", "plain", "plain", "plain", "ERROR survives"]);
    harness.registeredMarkers[0].line = 4;
    (harness.terminal.buffer.active as { viewportY: number }).viewportY = 4;
    harness.emitScroll();
    frames.flush();

    assert.equal(harness.registeredDecorations.length, 1);
    assert.equal(harness.decorationDisposeCount, 0);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("pausing scans for an inactive tab preserves existing decorations", () => {
  const frames = installAnimationFrameHarness();
  try {
    let enabled = true;
    const harness = createTerminalHarness();
    const addon = new TerminalHighlightAddon({ getEnabled: () => enabled });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    enabled = false;
    addon.setRules(RULE_SET);
    assert.equal(harness.decorationDisposeCount, 0);

    enabled = true;
    addon.setRules(RULE_SET);
    frames.flush();
    assert.equal(harness.decorationDisposeCount, 0);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("removing the configured rules clears stale decorations", () => {
  const frames = installAnimationFrameHarness();
  try {
    const harness = createTerminalHarness();
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(RULE_SET);
    frames.flush();

    addon.setRules({ hash: "disabled", rules: [] });

    assert.equal(harness.decorationDisposeCount, 1);
    addon.dispose();
  } finally {
    frames.restore();
  }
});

test("IPv4 endpoint rule highlights the address and attached port as one span", () => {
  const frames = installAnimationFrameHarness();
  try {
    const compiledRules = compileTerminalHighlightRules([
      {
        caseSensitive: false,
        color: "#40c4e8",
        effect: "foreground",
        matchType: "regex",
        pattern:
          "(?<![A-Za-z0-9.])(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}(?:(?:/(?:3[0-2]|[12]?\\d))|(?::(?:6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]?\\d{1,4})))?(?![A-Za-z0-9.:])",
      },
    ]);
    const harness = createTerminalHarness("target=172.20.200.254:23; startup negotiation timeout");
    const addon = new TerminalHighlightAddon({ getEnabled: () => true });
    addon.activate(harness.terminal);
    addon.setRules(compiledRules);
    frames.flush();

    const endpointDecoration = harness.registeredDecorations.find(
      (decoration) => decoration.x === 7,
    );
    assert.equal(endpointDecoration?.width, "172.20.200.254:23".length);
    assert.equal(endpointDecoration?.foregroundColor, "#40c4e8");
    addon.dispose();
  } finally {
    frames.restore();
  }
});
