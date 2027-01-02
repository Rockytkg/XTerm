import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { attachRemoteKeyRelease } from "../src/utils/remoteKeyRelease.ts";

interface FakeEvent {
  type: string;
  target?: unknown;
  [key: string]: unknown;
}

class FakeDomEvent {
  constructor(type: string, init: object = {}) {
    Object.assign(this, { type }, init);
  }
}

function createFakeTarget() {
  const listeners = new Map<string, Set<(event: FakeEvent) => void>>();
  return {
    addEventListener(type: string, fn: (e: FakeEvent) => void, options?: { signal?: AbortSignal }) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
      options?.signal?.addEventListener("abort", () => set.delete(fn), { once: true });
    },
    dispatchEvent(event: FakeEvent) {
      if (event.target === undefined) event.target = this;
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
}

function setupHarness(t: TestContext) {
  const view = Object.assign(createFakeTarget(), {
    KeyboardEvent: FakeDomEvent,
    MouseEvent: FakeDomEvent,
  });
  const container = Object.assign(createFakeTarget(), { ownerDocument: { defaultView: view } });
  const canvas = Object.assign(createFakeTarget(), { ownerDocument: { defaultView: view } });
  const sent: FakeEvent[] = [];
  const origDispatch = canvas.dispatchEvent.bind(canvas);
  canvas.dispatchEvent = (event: FakeEvent) => (sent.push(event), origDispatch(event));
  const handle = attachRemoteKeyRelease(
    container as unknown as EventTarget & { ownerDocument: Document },
    () => canvas as unknown as EventTarget,
  );
  t.after(() => handle.stop());
  return {
    handle,
    view,
    keyDown: (key: string, code: string, target: unknown = canvas) =>
      container.dispatchEvent({ type: "keydown", target, key, code, location: 0 }),
    keyUp: (key: string, code: string) =>
      container.dispatchEvent({ type: "keyup", target: canvas, key, code }),
    mouse: (type: "mousedown" | "mouseup", button: number) =>
      container.dispatchEvent({ type, target: canvas, button, clientX: 10, clientY: 20 }),
    blurCanvas: () => container.dispatchEvent({ type: "focusout", target: canvas }),
    eventsOf: (type: string) => sent.filter((event) => event.type === type),
  };
}

test("canvas 失焦只补发仍按住且属于 canvas 的 keyup，鼠标逐键释放后补发剩余按钮且不重复补发", (t) => {
  const h = setupHarness(t);
  h.keyDown("Control", "ControlLeft");
  h.keyDown("Shift", "ShiftLeft");
  h.keyDown("KeyA", "KeyA");
  h.keyUp("Shift", "ShiftLeft");
  h.keyDown("KeyB", "KeyB", {}); // 非 canvas 目标不记录
  h.mouse("mousedown", 0);
  h.mouse("mousedown", 2);
  h.mouse("mouseup", 0);
  h.blurCanvas();
  assert.deepEqual(
    h
      .eventsOf("keyup")
      .map((e) => e.code)
      .sort(),
    ["ControlLeft", "KeyA"],
  );
  const ups = h.eventsOf("mouseup");
  assert.deepEqual(
    ups.map((e) => [e.button, e.clientX, e.clientY]),
    [[2, 10, 20]],
  );
  h.blurCanvas();
  assert.deepEqual([h.eventsOf("keyup").length, h.eventsOf("mouseup").length], [2, 1]);
});

test("窗口失焦不重复补发 keyup（noVNC 自处理）只释放鼠标，stop 后移除全部监听", (t) => {
  const h = setupHarness(t);
  h.keyDown("Shift", "ShiftLeft");
  h.mouse("mousedown", 0);
  h.view.dispatchEvent({ type: "blur" });
  assert.deepEqual([h.eventsOf("keyup").length, h.eventsOf("mouseup").length], [0, 1]);
  h.blurCanvas();
  assert.equal(h.eventsOf("keyup").length, 0);
  h.handle.stop();
  h.keyDown("Alt", "AltLeft");
  h.blurCanvas();
  h.view.dispatchEvent({ type: "blur" });
  assert.deepEqual([h.eventsOf("keyup").length, h.eventsOf("mouseup").length], [0, 1]);
});
