import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { nextTick } from "vue";
import { createModalStack } from "../src/composables/modalStack.ts";

function setupManager(t: TestContext, focusForegroundInput: () => boolean = () => false) {
  const previousDoc = globalThis.document;
  const doc = { body: {}, documentElement: {}, activeElement: null as unknown };
  globalThis.document = doc as unknown as Document;
  t.after(() => {
    globalThis.document = previousDoc;
  });
  function makeEl(visible = true, withDialog = false) {
    const el: any = {
      isConnected: true,
      focused: 0,
      children: [] as any[],
      dialogEl: null as any,
      getClientRects: () => (visible ? [1] : []),
      contains: (node: unknown) => node === el || el.children.includes(node),
      querySelector: () => el.dialogEl || null,
      focus: () => {
        el.focused += 1;
        doc.activeElement = el;
      },
    };
    if (withDialog) el.dialogEl = makeEl(visible, false);
    return el;
  }
  const stack = createModalStack({ focusForegroundInput });
  t.after(() => stack.dispose());
  doc.activeElement = doc.body;
  return {
    stack,
    doc,
    makeEl,
    closeLayer: async (id: string, animate = true) => {
      stack.remove(id, animate);
      await nextTick();
    },
    openLayer(id: string, options: { fallbackFocus?: unknown; withDialog?: boolean } = {}) {
      const container = makeEl(true, options.withDialog);
      stack.push(id, {
        getContainer: () => container as unknown as Element,
        fallbackFocus: options.fallbackFocus,
      });
      return container;
    },
  };
}

test("弹窗 pop 在 post-flush 恢复父窗内层焦点（push 不抢焦），内层不可见回退父弹窗容器", async (t) => {
  const ctx = setupManager(t);
  const trigger = ctx.makeEl();
  ctx.doc.activeElement = trigger;
  const parent = ctx.openLayer("parent", { withDialog: true });
  await nextTick();
  assert.equal(trigger.focused, 0);
  const inner = ctx.makeEl();
  parent.children = [inner];
  ctx.stack.noteInnerFocus("parent", inner);
  ctx.openLayer("child");
  await ctx.closeLayer("child");
  assert.deepEqual([inner.focused, trigger.focused], [1, 0]);
  inner.getClientRects = () => [];
  ctx.openLayer("child2");
  await ctx.closeLayer("child2");
  assert.deepEqual([inner.focused, parent.dialogEl.focused], [1, 1]);
});

test("顶层关闭依次按 returnTarget、显式 fallbackFocus、前台输入面回焦", async (t) => {
  const fg = { focused: 0 };
  let fallbackCalls = 0;
  const ctx = setupManager(t, () => {
    fallbackCalls += 1;
    fg.focused += 1;
    return true;
  });
  const t1 = ctx.makeEl();
  ctx.doc.activeElement = t1;
  ctx.openLayer("m1", { fallbackFocus: () => fallbackCalls++ });
  ctx.doc.activeElement = ctx.doc.body;
  await ctx.closeLayer("m1");
  assert.deepEqual([t1.focused, fallbackCalls], [1, 0]);
  const t2 = ctx.makeEl();
  ctx.doc.activeElement = t2;
  const fb = ctx.makeEl();
  ctx.openLayer("m2", { fallbackFocus: fb });
  t2.getClientRects = () => [];
  ctx.doc.activeElement = ctx.doc.body;
  await ctx.closeLayer("m2");
  assert.deepEqual([fb.focused, t2.focused, fallbackCalls], [1, 0, 0]);
  const t3 = ctx.makeEl();
  ctx.doc.activeElement = t3;
  ctx.openLayer("m3");
  t3.isConnected = false;
  await ctx.closeLayer("m3");
  assert.deepEqual([fg.focused, fallbackCalls], [1, 1]);
});

test("关闭非栈顶层不回焦且同拍重开取消陈旧恢复；同拍连关多层优先外窗触发元素", async (t) => {
  const ctx = setupManager(t);
  const trigger = ctx.makeEl();
  ctx.doc.activeElement = trigger;
  const wrapA = ctx.openLayer("a");
  const innerA = ctx.makeEl();
  wrapA.children = [innerA];
  ctx.stack.noteInnerFocus("a", innerA);
  ctx.openLayer("b");
  await ctx.closeLayer("a");
  ctx.stack.remove("b");
  ctx.openLayer("b2");
  await nextTick();
  assert.deepEqual([innerA.focused, trigger.focused], [0, 0]);
});

test("同一拍连续弹出多层优先回到外窗触发元素而非内窗已失效焦点", async (t) => {
  const ctx = setupManager(t);
  const outerTrigger = ctx.makeEl();
  ctx.doc.activeElement = outerTrigger;
  const outer = ctx.openLayer("outer");
  const innerTrigger = ctx.makeEl();
  outer.children = [innerTrigger];
  ctx.doc.activeElement = innerTrigger;
  ctx.openLayer("inner");
  ctx.stack.remove("inner");
  ctx.stack.remove("outer");
  await nextTick();
  assert.deepEqual([outerTrigger.focused, innerTrigger.focused], [1, 0]);
});

test("exiting 只留给最后一层退场动画，父层仍打开时移除子层直接回到父层", () => {
  const stack = createModalStack();
  stack.push("logs");
  stack.push("confirm");
  stack.remove("confirm");
  assert.deepEqual([stack.active.value, stack.exiting.value], ["logs", null]);
  stack.remove("logs");
  assert.equal(stack.exiting.value, "logs");
  stack.push("logs");
  assert.equal(stack.exiting.value, null);
  stack.remove("logs", false);
  assert.deepEqual([stack.active.value, stack.exiting.value], [null, null]);
  stack.push("parent");
  stack.push("editor");
  stack.push("confirm");
  stack.remove("editor", false);
  assert.equal(stack.active.value, "confirm");
  stack.remove("confirm");
  assert.deepEqual([stack.active.value, stack.exiting.value], ["parent", null]);
});
