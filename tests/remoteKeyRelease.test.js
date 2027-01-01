import assert from "node:assert/strict";
import test from "node:test";
import { attachRemoteKeyRelease } from "../src/utils/remoteKeyRelease.js";

class FakeKeyEvent {
  constructor(type, init) {
    Object.assign(this, { type }, init);
  }
}

class FakeMouseEvent {
  constructor(type, init) {
    Object.assign(this, { type }, init);
  }
}

function createFakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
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

function setupHarness(t) {
  const view = Object.assign(createFakeTarget(), {
    KeyboardEvent: FakeKeyEvent,
    MouseEvent: FakeMouseEvent,
  });
  const container = Object.assign(createFakeTarget(), {
    ownerDocument: { defaultView: view },
  });
  const canvas = createFakeTarget();
  canvas.ownerDocument = { defaultView: view };
  const sent = [];
  const origDispatch = canvas.dispatchEvent;
  canvas.dispatchEvent = (event) => {
    sent.push(event);
    return origDispatch(event);
  };
  const handle = attachRemoteKeyRelease(container, () => canvas);
  t.after(() => handle.stop());
  return {
    handle,
    view,
    container,
    canvas,
    sent,
    keyDown: (key, code, target = canvas) =>
      container.dispatchEvent({ type: "keydown", target, key, code, location: 0 }),
    keyUp: (key, code, target = canvas) =>
      container.dispatchEvent({ type: "keyup", target, key, code }),
    mouseDown: (button) =>
      container.dispatchEvent({
        type: "mousedown",
        target: canvas,
        button,
        clientX: 10,
        clientY: 20,
      }),
    mouseUp: (button) => container.dispatchEvent({ type: "mouseup", target: canvas, button }),
    blurCanvas: () => container.dispatchEvent({ type: "focusout", target: canvas }),
    eventsOf: (type) => sent.filter((event) => event.type === type),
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
