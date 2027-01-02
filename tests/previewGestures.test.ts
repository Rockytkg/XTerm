import test from "node:test";
import assert from "node:assert/strict";
import { bindPreviewGestures, zoomAtPoint } from "../src/components/sftp/previewGestures.ts";

function preview(image = false) {
  const controller = new AbortController();
  const zoom = { value: 100 };
  const frames = new Map<() => void, () => void>();
  const win = Object.assign(new EventTarget(), {
    requestAnimationFrame(fn: () => void) {
      frames.set(fn, fn);
      return fn;
    },
    cancelAnimationFrame(fn: () => void) {
      frames.delete(fn);
    },
  });
  const pane = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: win },
    style: {},
    scrollLeft: 100,
    scrollTop: 80,
    scrollWidth: 900,
    clientWidth: 300,
    capture: null as number | null,
    scrollTo(x: number, y: number) {
      this.scrollLeft = x;
      this.scrollTop = y;
    },
    setPointerCapture(id: number) {
      this.capture = id;
    },
    hasPointerCapture(id: number) {
      return this.capture === id;
    },
    releasePointerCapture() {
      this.capture = null;
    },
  });
  bindPreviewGestures(pane as unknown as HTMLElement, {
    image,
    zoom,
    signal: controller.signal,
    apply(value) {
      zoom.value = value;
    },
  });
  function send(type: string, props: Record<string, unknown> = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: 50,
      clientY: 60,
      ...props,
    });
    pane.dispatchEvent(event);
    return event.defaultPrevented;
  }
  function flush() {
    for (const fn of frames.values()) fn();
    frames.clear();
  }
  return { pane, win, zoom, frames, send, flush, controller };
}

test("image wheel batches trackpad deltas, clamps zoom and cancels pending work on close", () => {
  const { send, flush, zoom, frames, controller } = preview(true);
  for (let i = 0; i < 10; i++) assert.ok(send("wheel", { deltaY: -10 }));
  assert.equal(frames.size, 1);
  flush();
  assert.equal(zoom.value, 120);
  for (const [deltaY, expected] of [
    [-3000, 400],
    [3000, 25],
  ]) {
    send("wheel", { deltaY });
    flush();
    assert.equal(zoom.value, expected);
  }
  send("wheel", { deltaY: -100 });
  controller.abort();
  assert.equal(frames.size, 0);
  assert.equal(send("wheel", { deltaY: -100 }), false);
});

test("documents preserve wheel scrolling and selection, modifier drag releases on blur", () => {
  const { send, pane, win, flush, zoom } = preview();
  assert.equal(send("wheel", { deltaY: 100 }), false);
  assert.equal(send("pointerdown"), false);
  assert.ok(send("wheel", { metaKey: true, deltaMode: 1, deltaY: 3 }));
  flush();
  assert.equal(zoom.value, 90);
  assert.ok(send("pointerdown", { ctrlKey: true }));
  send("pointermove", { clientX: 10, clientY: 20 });
  assert.deepEqual([pane.scrollLeft, pane.scrollTop], [140, 120]);
  win.dispatchEvent(new Event("blur"));
  assert.equal(pane.capture, null);
  send("pointermove");
  assert.equal(pane.scrollTop, 120);
});

test("zoom keeps the same image point under the cursor when centered margins disappear", () => {
  let left = 50;
  const content = { getBoundingClientRect: () => ({ left, top: 10 }) };
  const pane = {
    ...content,
    scrollBy(x: number, y: number) {
      assert.deepEqual([x, y], [100, 70]);
    },
  };
  zoomAtPoint(
    pane as unknown as HTMLElement,
    content as unknown as HTMLElement,
    2,
    { clientX: 200, clientY: 80 },
    () => {
      left = 0;
    },
  );
});
