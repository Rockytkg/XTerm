import assert from "node:assert/strict";
import test from "node:test";
import {
  attachRemoteKeyRelease,
  createRemoteKeyReleaseTracker,
  keyTrackId,
} from "../src/utils/remoteKeyRelease.js";

function createFakeTarget() {
  const listeners = new Map();
  const dispatched = [];
  return {
    dispatched,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      if (event.target === undefined) event.target = this;
      dispatched.push(event);
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
}

function createAdapterHarness() {
  const view = createFakeTarget();
  const container = createFakeTarget();
  const canvas = createFakeTarget();
  container.ownerDocument = { defaultView: view };
  let currentCanvas = canvas;
  const handle = attachRemoteKeyRelease({
    container,
    getCanvas: () => currentCanvas,
    createKeyUpEvent: (entry) => ({
      type: "keyup",
      key: entry.key,
      code: entry.code,
      location: entry.location,
      keyCode: entry.keyCode,
    }),
    createMouseUpEvent: (init) => ({ type: "mouseup", ...init }),
  });
  const canvasEvents = (type) => canvas.dispatched.filter((event) => event.type === type);
  return {
    view,
    container,
    canvas,
    handle,
    canvasEvents,
    setCanvas: (next) => {
      currentCanvas = next;
    },
    blurCanvas: () => container.dispatchEvent({ type: "focusout", target: currentCanvas }),
  };
}

test("keyTrackId prefers code and falls back to key", () => {
  assert.equal(keyTrackId({ code: "KeyA", key: "a" }), "KeyA");
  assert.equal(keyTrackId({ code: "", key: "UnidentifiedChar" }), "UnidentifiedChar");
  assert.equal(keyTrackId({}), "");
});

test("多键按下部分释放后只补发剩余键，blur 清空后重复释放不再发送", () => {
  const tracker = createRemoteKeyReleaseTracker();
  tracker.trackDown({ key: "Control", code: "ControlLeft", location: 1, keyCode: 17 });
  tracker.trackDown({ key: "a", code: "KeyA", location: 0, keyCode: 65 });
  tracker.trackDown({ key: "Shift", code: "ShiftRight", location: 2, keyCode: 16 });

  assert.equal(tracker.trackUp("KeyA"), true);
  assert.equal(tracker.trackUp({ code: "KeyA", key: "A" }), false);
  assert.equal(tracker.size(), 2);

  const released = [];
  assert.equal(
    tracker.releaseAll((entry) => released.push(entry.code)),
    2,
  );
  assert.deepEqual(released, ["ControlLeft", "ShiftRight"]);
  assert.equal(tracker.size(), 0);

  const second = [];
  assert.equal(
    tracker.releaseAll((entry) => second.push(entry)),
    0,
  );
  assert.deepEqual(second, []);
});

test("keyup 后不再补发，重复 keydown 不覆盖首次记录", () => {
  const tracker = createRemoteKeyReleaseTracker();
  tracker.trackDown({ key: "a", code: "KeyA", keyCode: 65 });
  tracker.trackDown({ key: "A", code: "KeyA", keyCode: 65 });
  tracker.trackDown({ key: "Meta", code: "MetaLeft", keyCode: 91 });
  tracker.trackUp({ code: "MetaLeft" });

  const released = [];
  tracker.releaseAll((entry) => released.push(entry));
  assert.deepEqual(released, [{ key: "a", code: "KeyA", location: 0, keyCode: 65 }]);
});

test("适配层忽略非 canvas 来源按键，keyup 后 canvas blur 不重复补发", () => {
  const { container, canvas, canvasEvents, blurCanvas } = createAdapterHarness();

  container.dispatchEvent({
    type: "keydown",
    target: { tagName: "INPUT" },
    code: "KeyX",
    key: "x",
  });
  container.dispatchEvent({ type: "keydown", target: canvas, code: "KeyB", key: "b", keyCode: 66 });
  container.dispatchEvent({ type: "keydown", target: canvas, code: "ShiftLeft", key: "Shift" });
  container.dispatchEvent({ type: "keyup", target: canvas, code: "KeyB", key: "b" });

  blurCanvas();
  assert.deepEqual(
    canvasEvents("keyup").map((event) => event.code),
    ["ShiftLeft"],
  );

  blurCanvas();
  assert.equal(canvasEvents("keyup").length, 1);
});

test("适配层派发真实 keyup 语义对象让 noVNC 清理内部列表，并在失焦时释放鼠标键", () => {
  const { view, container, canvas, canvasEvents, blurCanvas } = createAdapterHarness();

  container.dispatchEvent({ type: "keydown", target: canvas, code: "AltLeft", key: "Alt" });
  container.dispatchEvent({
    type: "mousedown",
    target: canvas,
    button: 0,
    buttons: 1,
    clientX: 120,
    clientY: 80,
  });
  blurCanvas();

  assert.deepEqual(
    canvasEvents("keyup").map((event) => ({ type: event.type, code: event.code })),
    [{ type: "keyup", code: "AltLeft" }],
  );
  const mouseUps = canvasEvents("mouseup");
  assert.equal(mouseUps.length, 1);
  assert.equal(mouseUps[0].buttons, 0);
  assert.equal(mouseUps[0].clientX, 120);
  assert.ok(view.dispatched.some((event) => event.type === "mouseup" && event.buttons === 0));
});

test("window blur 只清空键表不合成 keyup，后续 canvas blur 不重复释放", () => {
  const { view, container, canvas, canvasEvents } = createAdapterHarness();

  container.dispatchEvent({ type: "keydown", target: canvas, code: "ControlLeft", key: "Control" });
  view.dispatchEvent({ type: "blur" });

  assert.equal(canvasEvents("keyup").length, 0);
  assert.equal(
    container.dispatchEvent({
      type: "keydown",
      target: canvas,
      code: "ShiftLeft",
      key: "Shift",
    }),
    true,
  );
  // window 尚未 focus 时即便漏来 canvas blur 也不合成 keyup。
  container.dispatchEvent({ type: "focusout", target: canvas });
  assert.equal(canvasEvents("keyup").length, 0);

  view.dispatchEvent({ type: "focus" });
  container.dispatchEvent({ type: "keydown", target: canvas, code: "MetaLeft", key: "Meta" });
  container.dispatchEvent({ type: "focusout", target: canvas });
  assert.deepEqual(
    canvasEvents("keyup").map((event) => event.code),
    ["MetaLeft"],
  );
});

test("releaseInputs 显式调用与 detach 清理监听", () => {
  const { container, canvas, canvasEvents, handle } = createAdapterHarness();

  container.dispatchEvent({ type: "keydown", target: canvas, code: "KeyC", key: "c" });
  handle.releaseInputs();
  assert.deepEqual(
    canvasEvents("keyup").map((event) => event.code),
    ["KeyC"],
  );

  handle.detach();
  container.dispatchEvent({ type: "keydown", target: canvas, code: "KeyD", key: "d" });
  handle.releaseInputs();
  assert.equal(canvasEvents("keyup").length, 1);
});
