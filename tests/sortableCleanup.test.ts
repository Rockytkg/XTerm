import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { createSortableCleanup } from "../src/utils/sortableCleanup.ts";

test("拖拽监听只在选中期间存在，正常释放不扫描文档，异常中断只清理一次", (t) => {
  const win = new EventTarget() as EventTarget & { PointerEvent?: unknown };
  win.PointerEvent = Event;
  const doc = new EventTarget() as any;
  const remove = t.mock.fn();
  doc.querySelectorAll = () => [{ classList: { remove } }];
  globalThis.window = win as unknown as Window & typeof globalThis;
  globalThis.document = doc as Document;
  t.after(() => {
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const onReset = t.mock.fn();
  const cleanup = createSortableCleanup({ classNames: ["ghost"], onReset });
  function checkListeners(count: number) {
    for (const type of ["pointerup", "pointercancel", "blur"]) {
      assert.equal(getEventListeners(win, type).length, count);
    }
    assert.equal(getEventListeners(doc, "visibilitychange").length, count);
  }

  checkListeners(0);
  cleanup.begin();
  checkListeners(1);
  win.dispatchEvent(new Event("pointerup"));
  cleanup.finish();
  checkListeners(0);
  cleanup.begin();
  t.mock.timers.tick(200);
  checkListeners(1);
  assert.equal(remove.mock.callCount(), 0);

  win.dispatchEvent(new Event("pointercancel"));
  t.mock.timers.tick(200);
  checkListeners(0);
  assert.equal(remove.mock.callCount(), 1);

  cleanup.begin();
  win.dispatchEvent(new Event("blur"));
  cleanup.finish();
  checkListeners(0);
  assert.equal(remove.mock.callCount(), 2);
  assert.equal(onReset.mock.callCount(), 3);
});
