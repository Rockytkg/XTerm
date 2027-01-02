import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { attachRemoteKeyRelease } from "../src/utils/remoteKeyRelease.ts";

interface FakeEvent {
  type: string;
  target?: unknown;
  [key: string]: unknown;
}

interface FakeTarget {
  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    options?: { signal?: AbortSignal },
  ): void;
  dispatchEvent(event: FakeEvent): boolean;
  ownerDocument?: { defaultView: unknown };
}

class FakeKeyEvent {
  constructor(type: string, init?: object) {
    Object.assign(this, { type }, init);
  }
}

class FakeMouseEvent {
  constructor(type: string, init?: object) {
    Object.assign(this, { type }, init);
  }
}

function createFakeTarget(): FakeTarget {
  const listeners = new Map<string, Set<(event: FakeEvent) => void>>();
  return {
    addEventListener(type, fn, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
      options?.signal?.addEventListener("abort", () => listeners.get(type)?.delete(fn), {
        once: true,
      });
    },
    dispatchEvent(event) {
      if (event.target === undefined) event.target = this;
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
}

function setupHarness(t: TestContext) {
  const view = Object.assign(createFakeTarget(), {
    KeyboardEvent: FakeKeyEvent,
    MouseEvent: FakeMouseEvent,
  });
  const container: FakeTarget = Object.assign(createFakeTarget(), {
    ownerDocument: { defaultView: view },
  });
  const canvas = createFakeTarget();
  canvas.ownerDocument = { defaultView: view };
  const sent: FakeEvent[] = [];
  const origDispatch = canvas.dispatchEvent;
  canvas.dispatchEvent = (event) => {
    sent.push(event);
    return origDispatch(event);
  };
  const handle = attachRemoteKeyRelease(
    container as unknown as EventTarget & { ownerDocument: Document },
    () => canvas as unknown as EventTarget,
  );
  t.after(() => handle.stop());
  return {
    handle,
    view,
    container,
    canvas,
    sent,
    keyDown: (key: string, code: string, target: unknown = canvas) =>
      container.dispatchEvent({ type: "keydown", target, key, code, location: 0 }),
    keyUp: (key: string, code: string, target: unknown = canvas) =>
      container.dispatchEvent({ type: "keyup", target, key, code }),
    mouseDown: (button: number) =>
      container.dispatchEvent({
        type: "mousedown",
        target: canvas,
        button,
        clientX: 10,
        clientY: 20,
      }),
    mouseUp: (button: number) =>
      container.dispatchEvent({ type: "mouseup", target: canvas, button }),
    blurCanvas: () => container.dispatchEvent({ type: "focusout", target: canvas }),
    eventsOf: (type: string) => sent.filter((event) => event.type === type),
  };
}

test("canvas 失焦补发按住的 keyup，keyup 已释放或非 canvas 目标不补发", (t) => {
  const h = setupHarness(t);
  h.keyDown("Control", "ControlLeft");
  h.keyDown("Shift", "ShiftLeft");
  h.keyDown("KeyA", "KeyA");
  h.keyUp("Shift", "ShiftLeft");
  h.keyDown("KeyB", "KeyB", {}); // 非 canvas 目标不记录

  h.blurCanvas();
  const keyUps = h.eventsOf("keyup");
  assert.deepEqual(keyUps.map((e) => e.code).sort(), ["ControlLeft", "KeyA"]);

  h.blurCanvas();
  assert.equal(h.eventsOf("keyup").length, 2);
});

test("鼠标按多键逐键释放，失焦补发剩余按钮 mouseup", (t) => {
  const h = setupHarness(t);
  h.mouseDown(0);
  h.mouseDown(2);
  h.mouseUp(0);
  h.blurCanvas();

  const ups = h.eventsOf("mouseup");
  assert.equal(ups.length, 1);
  assert.equal(ups[0].button, 2);
  assert.equal(ups[0].clientX, 10);

  h.blurCanvas();
  assert.equal(h.eventsOf("mouseup").length, 1);
});

test("窗口失焦只清键表并释放鼠标，stop 后不再监听任何事件", (t) => {
  const h = setupHarness(t);
  h.keyDown("Shift", "ShiftLeft");
  h.mouseDown(0);
  h.view.dispatchEvent({ type: "blur" });
  assert.equal(h.eventsOf("keyup").length, 0);
  assert.equal(h.eventsOf("mouseup").length, 1);

  h.blurCanvas();
  assert.equal(h.eventsOf("keyup").length, 0);

  h.handle.stop();
  h.keyDown("Alt", "AltLeft");
  h.blurCanvas();
  assert.equal(h.eventsOf("keyup").length, 0);
});
