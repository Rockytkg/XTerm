import assert from "node:assert/strict";
import test from "node:test";
import { nextTick } from "vue";
import { createModalStack } from "../src/composables/modalStack.ts";
import type { TestContext } from "node:test";

interface FakeEl {
  id: string;
  isConnected: boolean;
  focused: number;
  hidden?: boolean;
  children?: FakeEl[];
  dialogEl?: FakeEl | null;
  getClientRects: () => number[];
  closest: (sel: string) => FakeEl | null;
  contains: (node: unknown) => boolean;
  querySelector: () => FakeEl | null;
  focus: () => void;
}

function makeEl(id: string, { visible = true }: { visible?: boolean } = {}): FakeEl {
  const el: FakeEl = {
    id,
    isConnected: true,
    focused: 0,
    getClientRects: () => (visible ? [1] : []),
    closest(sel: string) {
      if (sel.includes("[hidden]") && this.hidden) return this;
      return null;
    },
    contains(node: unknown) {
      return node === el || el.children!.includes(node as FakeEl);
    },
    querySelector() {
      return el.dialogEl || null;
    },
    focus() {
      this.focused += 1;
      setDocActiveElement(el);
    },
  };
  return el;
}

function setDocActiveElement(el: unknown) {
  (globalThis.document as unknown as { activeElement: unknown }).activeElement = el;
}

function setupManager(t: TestContext, focusForegroundInput: () => boolean = () => false) {
  const previousDoc = globalThis.document;
  const body = {};
  globalThis.document = {
    body,
    documentElement: {},
    activeElement: body,
  } as unknown as Document;
  t.after(() => {
    globalThis.document = previousDoc;
  });
  const stack = createModalStack({ focusForegroundInput });
  t.after(() => stack.dispose());

  function openLayer(
    id: string,
    {
      fallbackFocus = null,
      withDialog = false,
    }: { fallbackFocus?: FakeEl | (() => void) | null; withDialog?: boolean } = {},
  ) {
    const container = makeEl(`wrap-${id}`);
    if (withDialog) {
      container.dialogEl = makeEl(`dialog-${id}`);
      container.dialogEl.children = [];
    }
    stack.push(id, { getContainer: () => container as unknown as Element, fallbackFocus });
    return container;
  }

  function closeLayer(id: string, animate = true) {
    stack.remove(id, animate);
  }

  return {
    stack,
    globalDoc: globalThis.document as unknown as { activeElement: unknown },
    openLayer,
    closeLayer,
  };
}

test("弹窗 pop 在 post-flush 恢复父窗最后内层焦点，push 不触发 pop 回焦", async (t) => {
  const ctx = setupManager(t);
  const trigger = makeEl("trigger");
  setDocActiveElement(trigger);
  const parentWrap = ctx.openLayer("parent", { withDialog: true });
  await nextTick();
  assert.equal(trigger.focused, 0); // push 由挂载自动聚焦负责，不抢焦

  const inner = makeEl("inner");
  parentWrap.children = [inner];
  ctx.stack.noteInnerFocus("parent", inner);

  ctx.openLayer("child");
  await nextTick();
  ctx.stack.remove("child");
  await nextTick();
  assert.equal(inner.focused, 1);
  assert.equal(trigger.focused, 0);
});

test("顶层关闭依次按 returnTarget、显式 fallbackFocus、前台输入面回焦", async (t) => {
  let fallbackCalls = 0;
  const foreground = makeEl("fg");
  const ctx = setupManager(t, () => {
    fallbackCalls += 1;
    foreground.focus();
    return true;
  });

  // 1. returnTarget 可用时直接用 returnTarget，不碰 fallbackFocus 与前台输入面
  const trigger = makeEl("trigger");
  setDocActiveElement(trigger);
  ctx.openLayer("m1", {
    fallbackFocus: () => {
      fallbackCalls += 1;
    },
  });
  setDocActiveElement(globalThis.document.body);
  ctx.stack.remove("m1");
  await nextTick();
  assert.equal(trigger.focused, 1);
  assert.equal(fallbackCalls, 0);

  // 2. returnTarget 已不可见时走显式 fallbackFocus
  const trigger2 = makeEl("trigger2");
  setDocActiveElement(trigger2);
  const fb = makeEl("fb");
  ctx.openLayer("m2", { fallbackFocus: fb });
  trigger2.getClientRects = () => [];
  setDocActiveElement(globalThis.document.body);
  ctx.stack.remove("m2");
  await nextTick();
  assert.equal(fb.focused, 1);
  assert.equal(trigger2.focused, 0);

  // 3. 两者都不可用才调用前台输入面
  const trigger3 = makeEl("trigger3");
  setDocActiveElement(trigger3);
  ctx.openLayer("m3");
  trigger3.isConnected = false;
  ctx.stack.remove("m3");
  await nextTick();
  assert.equal(fallbackCalls, 1);
  assert.equal(foreground.focused, 1);
});

test("关闭非栈顶层不触发回焦，同一拍关闭后重开取消陈旧恢复", async (t) => {
  const ctx = setupManager(t);
  const trigger = makeEl("trigger");
  ctx.globalDoc.activeElement = trigger;
  const wrapA = ctx.openLayer("a");
  const innerA = makeEl("innerA");
  wrapA.children = [innerA];
  ctx.stack.noteInnerFocus("a", innerA);
  ctx.openLayer("b");
  ctx.stack.remove("a"); // 非栈顶 a 被销毁，b 仍在栈顶
  await nextTick();
  assert.equal(innerA.focused, 0);
  assert.equal(trigger.focused, 0);

  // b 关闭并在同一拍立即重开：不执行关闭回焦
  ctx.stack.remove("b");
  ctx.openLayer("b2");
  await nextTick();
  assert.equal(trigger.focused, 0);
  assert.equal(innerA.focused, 0);
});

test("父窗 innerFocus 不可见时回退到父弹窗容器", async (t) => {
  const ctx = setupManager(t);
  const wrap = ctx.openLayer("parent", { withDialog: true });
  const hiddenInner = makeEl("inner", { visible: false });
  wrap.children = [hiddenInner];
  ctx.stack.noteInnerFocus("parent", hiddenInner);
  ctx.openLayer("child");
  ctx.stack.remove("child");
  await nextTick();
  assert.equal(hiddenInner.focused, 0);
  assert.equal(wrap.dialogEl!.focused, 1);
});

test("同一拍连续弹出多层优先回到外窗触发元素而非内窗已失效焦点", async (t) => {
  const ctx = setupManager(t);
  const outerTrigger = makeEl("outer-trigger");
  ctx.globalDoc.activeElement = outerTrigger;
  const outer = ctx.openLayer("outer");
  const innerTrigger = makeEl("inner-trigger");
  outer.children = [innerTrigger];
  ctx.globalDoc.activeElement = innerTrigger;
  ctx.openLayer("inner");

  // 同一拍先关 inner（栈顶）再关 outer（此时成为栈顶）
  ctx.stack.remove("inner");
  ctx.stack.remove("outer");
  await nextTick();

  assert.equal(outerTrigger.focused, 1);
  assert.equal(innerTrigger.focused, 0);
});
