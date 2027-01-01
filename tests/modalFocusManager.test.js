import assert from "node:assert/strict";
import test from "node:test";
import { nextTick } from "vue";
import { createModalStack } from "../src/composables/modalStack.js";
import { createModalFocusManager } from "../src/services/modalFocusManager.js";

function makeEl(id, { visible = true } = {}) {
  const el = {
    id,
    isConnected: true,
    focused: 0,
    getClientRects: () => (visible ? [1] : []),
    closest(sel) {
      if (sel.includes("[hidden]") && this.hidden) return this;
      return null;
    },
    contains(node) {
      return node === el || el.children.includes(node);
    },
    querySelector() {
      return el.dialogEl || null;
    },
    focus() {
      this.focused += 1;
    },
  };
  return el;
}

function setupManager(t, focusForegroundInput = () => false) {
  const stack = createModalStack();
  const previousDoc = globalThis.document;
  const body = {};
  globalThis.document = { body, documentElement: {}, activeElement: body };
  t.after(() => {
    globalThis.document = previousDoc;
  });
  const manager = createModalFocusManager({ stack, focusForegroundInput });
  t.after(() => manager.dispose());

  function openLayer(id, { fallbackFocus = null, withDialog = false } = {}) {
    const container = makeEl(`wrap-${id}`);
    if (withDialog) {
      container.dialogEl = makeEl(`dialog-${id}`);
      container.dialogEl.children = [];
    }
    stack.active.value && records.get(stack.active.value);
    manager.layerOpened(id, { getContainer: () => container, fallbackFocus });
    stack.push(id);
    return container;
  }

  const records = new Map();
  function closeLayer(id, animate = true) {
    manager.layerClosed(id);
    stack.remove(id, animate);
  }

  return { stack, manager, globalDoc: globalThis.document, openLayer, closeLayer, records };
}

test("弹窗 pop 在 post-flush 恢复父窗最后内层焦点，push 不触发 pop 回焦", async (t) => {
  const ctx = setupManager(t);
  const trigger = makeEl("trigger");
  globalThis.document.activeElement = trigger;
  const parentWrap = ctx.openLayer("parent", { withDialog: true });
  await nextTick();
  assert.equal(trigger.focused, 0); // push 由挂载自动聚焦负责，不抢焦

  const inner = makeEl("inner");
  parentWrap.children = [inner];
  ctx.manager.noteInnerFocus("parent", inner);

  ctx.openLayer("child");
  await nextTick();
  ctx.closeLayer("child");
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
  globalThis.document.activeElement = trigger;
  ctx.openLayer("m1", {
    fallbackFocus: () => {
      fallbackCalls += 1;
    },
  });
  globalThis.document.activeElement = globalThis.document.body;
  ctx.closeLayer("m1");
  await nextTick();
  assert.equal(trigger.focused, 1);
  assert.equal(fallbackCalls, 0);

  // 2. returnTarget 已不可见时走显式 fallbackFocus
  const trigger2 = makeEl("trigger2");
  globalThis.document.activeElement = trigger2;
  const fb = makeEl("fb");
  ctx.openLayer("m2", { fallbackFocus: fb });
  trigger2.getClientRects = () => [];
  globalThis.document.activeElement = globalThis.document.body;
  ctx.closeLayer("m2");
  await nextTick();
  assert.equal(fb.focused, 1);
  assert.equal(trigger2.focused, 0);

  // 3. 两者都不可用才调用前台输入面
  const trigger3 = makeEl("trigger3");
  globalThis.document.activeElement = trigger3;
  ctx.openLayer("m3");
  trigger3.isConnected = false;
  ctx.closeLayer("m3");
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
  ctx.manager.noteInnerFocus("a", innerA);
  ctx.openLayer("b");
  ctx.closeLayer("a"); // 非栈顶 a 被销毁，b 仍在栈顶
  await nextTick();
  assert.equal(innerA.focused, 0);
  assert.equal(trigger.focused, 0);

  // b 关闭并在同一拍立即重开：不执行关闭回焦
  ctx.closeLayer("b");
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
  ctx.manager.noteInnerFocus("parent", hiddenInner);
  ctx.openLayer("child");
  ctx.closeLayer("child");
  await nextTick();
  assert.equal(hiddenInner.focused, 0);
  assert.equal(wrap.dialogEl.focused, 1);
});
