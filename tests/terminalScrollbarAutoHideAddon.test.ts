import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { TerminalScrollbarAutoHideAddon } from "../src/utils/terminal/addons/scrollbar/TerminalScrollbarAutoHideAddon.ts";
import type { Terminal } from "@xterm/xterm";

type FakeListener = (event: { type: string; [key: string]: unknown }) => void;

class FakeClassList {
  _classes: Set<string>;

  constructor() {
    this._classes = new Set();
  }

  add(className: string) {
    this._classes.add(className);
  }

  remove(className: string) {
    this._classes.delete(className);
  }

  contains(className: string) {
    return this._classes.has(className);
  }
}

class FakeElement {
  classList: FakeClassList;
  _listeners: Map<string, Set<FakeListener>>;

  constructor() {
    this.classList = new FakeClassList();
    this._listeners = new Map();
  }

  addEventListener(type: string, listener: FakeListener) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: FakeListener) {
    this._listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, props: Record<string, unknown> = {}) {
    for (const listener of this._listeners.get(type) ?? []) {
      listener({ type, ...props });
    }
  }
}

interface FakeTerminal {
  element: FakeElement;
  _scrollListener: ((pos: number) => void) | null;
  onScroll?: (listener: (pos: number) => void) => { dispose(): void };
}

function createFakeTerminal(): FakeTerminal {
  const element = new FakeElement();
  const terminal: FakeTerminal = { element, _scrollListener: null };
  terminal.onScroll = (listener) => {
    terminal._scrollListener = listener;
    return {
      dispose() {
        terminal._scrollListener = null;
      },
    };
  };
  return terminal;
}

function withPointerEvents(run: () => void) {
  const previous = globalThis.PointerEvent;
  globalThis.PointerEvent = class PointerEvent {} as unknown as typeof PointerEvent;
  try {
    run();
  } finally {
    if (previous === undefined) {
      delete (globalThis as { PointerEvent?: unknown }).PointerEvent;
    } else {
      globalThis.PointerEvent = previous;
    }
  }
}

const HIDDEN_CLASS = "xterm-addon-scrollbar-idle-hidden";

mock.timers.enable({ apis: ["setTimeout", "Date"] });

test("hides the scrollbar after inactivity and reveals it on activity", () => {
  const terminal = createFakeTerminal();
  const terminalElement = terminal.element;
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

  addon.activate(terminal as unknown as Terminal);
  mock.timers.tick(999);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  mock.timers.tick(1);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  // xterm.js 渲染时可能替换滚动条节点的 className；插件状态挂在终端根节点上所以不受影响
  terminalElement.dispatch("keydown");
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  terminalElement.dispatch("mousemove");
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  addon.dispose();
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);
});

test("keeps the scrollbar visible while a press is held and hides after release", () => {
  const terminal = createFakeTerminal();
  const terminalElement = terminal.element;
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

  addon.activate(terminal as unknown as Terminal);
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  terminalElement.dispatch("mousedown");
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  // 按住不动不会触发活动事件，滚动条必须保持可见
  mock.timers.tick(5000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  terminalElement.dispatch("mouseup");
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  addon.dispose();
});

test("tracks pointer presses per pointerId and honors pointercancel", () => {
  withPointerEvents(() => {
    const terminal = createFakeTerminal();
    const terminalElement = terminal.element;
    const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

    addon.activate(terminal as unknown as Terminal);
    terminalElement.dispatch("pointerdown", { pointerId: 1 });
    terminalElement.dispatch("pointerdown", { pointerId: 2 });
    mock.timers.tick(5000);
    assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

    // 一个指针松开但另一个仍按住：仍未进入空闲状态
    terminalElement.dispatch("pointerup", { pointerId: 1 });
    mock.timers.tick(5000);
    assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

    terminalElement.dispatch("pointercancel", { pointerId: 2 });
    mock.timers.tick(1000);
    assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

    addon.dispose();
  });
});

test("reconciles a missed release when the pointer moves without buttons", () => {
  const terminal = createFakeTerminal();
  const terminalElement = terminal.element;
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

  addon.activate(terminal as unknown as Terminal);
  terminalElement.dispatch("mousedown");
  terminalElement.dispatch("mousemove", { buttons: 1 });
  mock.timers.tick(5000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  // 在窗口外松开时 mouseup 到不了插件，但下一次 buttons === 0 的移动会结束按压并重新启用空闲隐藏
  terminalElement.dispatch("mousemove", { buttons: 0 });
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  addon.dispose();
});

test("window blur ends an in-flight press", () => {
  const terminal = createFakeTerminal();
  const terminalElement = terminal.element;
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

  addon.activate(terminal as unknown as Terminal);
  terminalElement.dispatch("mousedown");
  mock.timers.tick(5000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  terminalElement.dispatch("blur");
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  addon.dispose();
});

test("reveals the scrollbar when the terminal content scrolls", () => {
  const terminal = createFakeTerminal();
  const terminalElement = terminal.element;
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });

  addon.activate(terminal as unknown as Terminal);
  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  terminal._scrollListener?.(10);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), false);

  mock.timers.tick(1000);
  assert.equal(terminalElement.classList.contains(HIDDEN_CLASS), true);

  addon.dispose();
  assert.equal(terminal._scrollListener, null);
});

test("does not fail when xterm.js has no root DOM", () => {
  const addon = new TerminalScrollbarAutoHideAddon();
  assert.doesNotThrow(() => addon.activate({ element: null } as unknown as Terminal));
  assert.doesNotThrow(() => addon.dispose());
});
