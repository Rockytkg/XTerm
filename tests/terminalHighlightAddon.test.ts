import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";
import { TerminalHighlightAddon } from "../src/utils/terminal/addons/highlight/TerminalHighlightAddon.ts";

const RULE_SET = {
  hash: "error-rule",
  rules: [{ caseSensitive: true, foregroundColor: "#ff0000", matchType: "text", pattern: "ERROR" }],
};

function createEmitter() {
  const handlers = new Set<(arg: any) => void>();
  return {
    on: (fn: (arg: any) => void) => {
      handlers.add(fn);
      return { dispose: () => void handlers.delete(fn) };
    },
    emit: (arg?: unknown) => {
      for (const fn of [...handlers]) fn(arg);
    },
  };
}

function mountHighlight(
  t: TestContext,
  initialText: string[],
  getEnabled: () => boolean = () => true,
) {
  const lines = [...initialText];
  const render = createEmitter();
  const scroll = createEmitter();
  let disposedCount = 0;
  const decorations: any[] = [];
  const markers: Array<{ line: number }> = [];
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
          getCell: (col: number) => ({
            getChars: () => lines[row]?.[col] || " ",
            getWidth: () => 1,
          }),
          translateToString: () => lines[row] || "",
        }),
      },
    },
    onRender: render.on,
    onResize: () => ({ dispose: () => {} }),
    onScroll: scroll.on,
    registerDecoration: (options: any) => {
      decorations.push(options);
      return { dispose: () => disposedCount++ };
    },
    registerMarker: (offset: number) => {
      const onDispose = createEmitter();
      const marker = {
        isDisposed: false,
        line: offset,
        dispose() {
          if (!marker.isDisposed) {
            marker.isDisposed = true;
            onDispose.emit();
          }
        },
        onDispose: onDispose.on,
      };
      markers.push(marker);
      return marker;
    },
  };
  const rafCallbacks = new Map<number, () => void>();
  let nextId = 1;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: () => void) => {
    rafCallbacks.set(nextId, cb);
    return nextId++;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) =>
    void rafCallbacks.delete(id)) as typeof cancelAnimationFrame;
  const addon = new TerminalHighlightAddon({ getEnabled });
  addon.activate(terminal as unknown as Terminal);
  addon.setRules(RULE_SET);
  t.after(() => {
    addon.dispose();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  });
  return {
    decorations,
    markers,
    terminal,
    addon,
    emitRender: () => render.emit({ start: 0, end: 0 }),
    get disposed() {
      return disposedCount;
    },
    flush() {
      while (rafCallbacks.size) {
        const batch = [...rafCallbacks.values()];
        rafCallbacks.clear();
        for (const cb of batch) cb();
      }
    },
    setLines(value: string[]) {
      lines.splice(0, lines.length, ...value);
      terminal.buffer.active.length = lines.length;
    },
    scrollTo(y: number) {
      terminal.buffer.active.viewportY = y;
      scroll.emit();
    },
  };
}

test("onRender 脏行信号按匹配区间刷新高亮位置与宽度，不依赖 writeParsed 通知", (t) => {
  const h = mountHighlight(t, ["xx ERROR"]);
  h.flush();
  assert.deepEqual([h.decorations[0].x, h.decorations[0].width], [3, 5]);
  h.setLines(["prefix ERROR two"]);
  // xterm 在脏行提交后才触发 onRender，插件不在 onWriteParsed 扫描解析器切片。
  h.emitRender();
  h.flush();
  assert.equal(h.disposed, 1);
});

test("滚动在 overscan 内保留装饰，滚远释放并在滚回时重建（避免长会话 decoration 无界累积）", (t) => {
  const h = mountHighlight(t, ["ERROR first", ...Array(9).fill("plain"), "ERROR last"]);
  h.flush();
  assert.equal(h.decorations.length, 1);
  h.scrollTo(1);
  h.flush();
  assert.deepEqual([h.disposed, h.decorations.length], [0, 1]);
  h.scrollTo(10);
  h.flush();
  assert.deepEqual([h.disposed, h.decorations.length], [1, 2]);
  h.scrollTo(0);
  h.flush();
  assert.deepEqual([h.disposed, h.decorations.length], [2, 3]);
});

test("快速滚动只保留最新视口装饰；scrollback 裁剪重排 marker 行号而不重建 decoration", (t) => {
  const fast = mountHighlight(t, [...Array(99).fill("plain"), "ERROR current"]);
  fast.scrollTo(99); // 初始 viewport 0 尚未 flush，直接切到末尾
  fast.flush();
  assert.deepEqual(
    fast.decorations.map((d) => d.marker.line),
    [99],
  );
  const trim = mountHighlight(t, [
    "discarded",
    "plain",
    "plain",
    "plain",
    "plain",
    "ERROR survives",
  ]);
  trim.flush();
  trim.setLines(["plain", "plain", "plain", "plain", "ERROR survives"]);
  trim.markers[0].line = 4;
  trim.scrollTo(4);
  trim.flush();
  assert.deepEqual([trim.decorations.length, trim.disposed], [1, 0]);
});

test("后台暂停扫描不销毁现有装饰，移除规则清空装饰并在恢复规则后重建", (t) => {
  let enabled = true;
  const h = mountHighlight(t, ["ERROR"], () => enabled);
  h.flush();
  enabled = false;
  h.addon.setRules(RULE_SET);
  assert.equal(h.disposed, 0);
  enabled = true;
  h.addon.setRules({ hash: "disabled", rules: [] });
  assert.equal(h.disposed, 1);
  h.addon.setRules(RULE_SET);
  h.flush();
  assert.equal(h.decorations.length, 2);
});
