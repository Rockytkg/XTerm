import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { TerminalScrollbarAutoHideAddon } from "../src/utils/terminal/addons/scrollbar/TerminalScrollbarAutoHideAddon.ts";
import type { Terminal } from "@xterm/xterm";

const HIDDEN_CLASS = "xterm-addon-scrollbar-idle-hidden";

function mountScrollbar(t: TestContext, withElement = true) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const classes = new Set<string>();
  const element = new EventTarget() as EventTarget & { classList: unknown };
  element.classList = {
    add: (name: string) => classes.add(name),
    remove: (name: string) => classes.delete(name),
    contains: (name: string) => classes.has(name),
  };
  let scrollListener: (() => void) | null = null;
  const terminal = {
    element: withElement ? element : null,
    onScroll: (listener: () => void) => {
      scrollListener = listener;
      return {
        dispose() {
          scrollListener = null;
        },
      };
    },
  };
  const addon = new TerminalScrollbarAutoHideAddon({ idleTimeout: 1000 });
  addon.activate(terminal as unknown as Terminal);
  t.after(() => addon.dispose());
  return {
    addon,
    element,
    hidden: () => classes.has(HIDDEN_CLASS),
    hasScrollListener: () => scrollListener !== null,
    emitScroll: () => scrollListener?.(),
    fire: (type: string, props: Record<string, unknown> = {}) =>
      element.dispatchEvent(Object.assign(new Event(type), props)),
  };
}

test("闲置后隐藏、活动与内容滚动唤醒；dispose 移除隐藏态与全部监听并支持无根 DOM 安全退出", (t) => {
  const h = mountScrollbar(t);
  t.mock.timers.tick(999);
  assert.equal(h.hidden(), false);
  t.mock.timers.tick(1);
  assert.equal(h.hidden(), true);
  h.fire("mousemove");
  assert.equal(h.hidden(), false);
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
  h.emitScroll();
  assert.equal(h.hidden(), false);
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
  h.addon.dispose();
  assert.equal(h.hidden(), false);
  assert.equal(h.hasScrollListener(), false);
  h.fire("mousemove");
  t.mock.timers.tick(2000);
  assert.equal(h.hidden(), false);
  const empty = new TerminalScrollbarAutoHideAddon();
  assert.doesNotThrow(() => empty.activate({ element: null } as unknown as Terminal));
  assert.doesNotThrow(() => empty.dispose());
});

test("按住鼠标不动保持可见；窗口外漏发 mouseup 时由 buttons=0 移动与 blur 收尾", (t) => {
  const h = mountScrollbar(t);
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
  h.fire("mousedown");
  t.mock.timers.tick(5000);
  assert.equal(h.hidden(), false);
  h.fire("mousemove", { buttons: 1 });
  t.mock.timers.tick(5000);
  assert.equal(h.hidden(), false);
  h.fire("mousemove", { buttons: 0 });
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
  h.fire("mousedown");
  t.mock.timers.tick(5000);
  h.fire("blur");
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
});

test("多指按下按 pointerId 分别跟踪，全部抬起或 pointercancel 后才进入闲置隐藏", (t) => {
  const previousPointerEvent = globalThis.PointerEvent;
  globalThis.PointerEvent = class PointerEvent {} as unknown as typeof PointerEvent;
  t.after(() => {
    if (previousPointerEvent === undefined)
      delete (globalThis as { PointerEvent?: unknown }).PointerEvent;
    else globalThis.PointerEvent = previousPointerEvent;
  });
  const h = mountScrollbar(t);
  h.fire("pointerdown", { pointerId: 1 });
  h.fire("pointerdown", { pointerId: 2 });
  t.mock.timers.tick(5000);
  assert.equal(h.hidden(), false);
  h.fire("pointerup", { pointerId: 1 });
  t.mock.timers.tick(5000);
  assert.equal(h.hidden(), false);
  h.fire("pointercancel", { pointerId: 2 });
  t.mock.timers.tick(1000);
  assert.equal(h.hidden(), true);
});
