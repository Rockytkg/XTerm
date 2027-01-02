import assert from "node:assert/strict";
import test from "node:test";
import { createSessionFocusController } from "../src/services/sessionFocusController.ts";
import type { SessionFocusElement } from "../src/services/sessionFocusController.ts";

function makeHarness({
  foreground = true,
  modalOpen = false,
}: { foreground?: boolean; modalOpen?: boolean } = {}) {
  const doc: { body: object; activeElement: unknown; hasFocus: () => boolean } = {
    body: {},
    activeElement: null,
    hasFocus: () => true,
  };
  doc.activeElement = doc.body;
  const input = {
    isConnected: true,
    focused: 0,
    blurred: 0,
    ownerDocument: doc,
    getClientRects: () => [1],
    closest: () => null,
    matches: () => false,
    contains: (n: unknown) => n === input,
    focus() {
      this.focused += 1;
      doc.activeElement = this;
    },
    blur() {
      this.blurred += 1;
      if (doc.activeElement === this) doc.activeElement = doc.body;
    },
  };
  let fg = foreground;
  let modal = modalOpen;
  const ctrl = createSessionFocusController({
    getElement: () => input as unknown as SessionFocusElement,
    isForeground: () => fg,
    isModalOpen: () => modal,
  });
  return {
    input,
    ctrl,
    setForeground: (v: boolean) => {
      fg = v;
    },
    setModal: (v: boolean) => {
      modal = v;
    },
  };
}

test("KeepAlive deactivate/activate 幂等切换并恢复前台输入面焦点", () => {
  const h = makeHarness({ foreground: true });
  h.ctrl.activate(); // 已处于 active 的重复调用不触发首次聚焦（首聚焦由挂载 sync 负责）
  assert.equal(h.input.focused, 0);

  h.ctrl.sync();
  assert.equal(h.input.focused, 1);
  assert.equal(h.input.ownerDocument.activeElement, h.input);

  h.ctrl.deactivate();
  assert.equal(h.input.blurred, 1);
  h.ctrl.deactivate(); // 幂等：不重复 blur
  assert.equal(h.input.blurred, 1);

  h.ctrl.activate();
  assert.equal(h.input.focused, 2);
});

test("重新进入前台时覆盖可见导航按钮焦点，弹窗与窗口失焦仍拦截", () => {
  const h = makeHarness({ foreground: false });
  h.ctrl.sync();
  const button = {
    isConnected: true,
    focus() {},
    closest: () => null,
    getClientRects: () => [1],
    matches: () => false,
  };
  h.input.ownerDocument.activeElement = button;

  h.setForeground(true);
  h.ctrl.sync();
  assert.equal(h.input.ownerDocument.activeElement, h.input);
  assert.equal(h.input.focused, 1);

  h.setForeground(false);
  h.ctrl.sync();
  h.setForeground(true);
  h.setModal(true);
  h.ctrl.sync();
  assert.notEqual(h.input.ownerDocument.activeElement, h.input);
  assert.equal(h.input.focused, 1);
});

test("模态打开时不聚焦，后台时松开自身焦点且取消挂起的窗口恢复", () => {
  const h = makeHarness({ foreground: true });
  h.ctrl.sync();
  assert.equal(h.input.focused, 1);

  h.setForeground(false);
  h.ctrl.sync();
  assert.equal(h.input.blurred, 1);

  h.setForeground(true);
  h.setModal(true);
  assert.equal(h.ctrl.focus(), false);
  h.setModal(false);
  assert.equal(h.ctrl.focus(), true);
});

test("dispose 后忽略所有事件与聚焦请求", () => {
  const h = makeHarness({ foreground: true });
  h.ctrl.dispose();
  assert.equal(h.ctrl.focus(), false);
  h.ctrl.windowFocus();
  h.ctrl.activate();
  h.ctrl.sync();
  assert.equal(h.input.focused, 0);
});

test("窗口 focus 事件早于 hasFocus 就绪时不丢失弱恢复意图，后续核对完成恢复", () => {
  const h = makeHarness({ foreground: true });
  let windowHasFocus = true;
  h.input.ownerDocument.hasFocus = () => windowHasFocus;
  h.ctrl.sync();
  assert.equal(h.input.focused, 1);

  windowHasFocus = false;
  h.ctrl.windowBlur();
  h.input.ownerDocument.activeElement = h.input.ownerDocument.body;
  // WebKit 在 window focus 回调内 hasFocus 仍为 false，且之后不再发第二个 focus 事件。
  h.ctrl.windowFocus();
  assert.equal(h.input.focused, 1);

  windowHasFocus = true;
  h.ctrl.sync();
  assert.equal(h.input.ownerDocument.activeElement, h.input);
  assert.equal(h.input.focused, 2);
});

test("窗口回焦弱恢复在 html 持焦时可恢复，遇到其它可见控件时不抢焦且不重试", () => {
  const h = makeHarness({ foreground: true });
  const doc = h.input.ownerDocument as unknown as {
    activeElement: unknown;
    body: unknown;
    documentElement: unknown;
  };
  doc.documentElement = { isConnected: true, getClientRects: () => [1] };
  h.ctrl.sync();

  h.ctrl.windowBlur();
  doc.activeElement = doc.documentElement;
  h.ctrl.windowFocus();
  assert.equal(doc.activeElement, h.input);

  const button = {
    isConnected: true,
    focus() {},
    closest: () => null,
    getClientRects: () => [1],
    matches: () => false,
  };
  h.ctrl.windowBlur();
  doc.activeElement = button;
  h.ctrl.windowFocus();
  h.ctrl.sync();
  assert.equal(doc.activeElement, button);
});

test("DOM 暂时拒绝 focus() 时不误记为已聚焦，解除后核对继续交付", () => {
  const h = makeHarness({ foreground: false });
  h.input.isConnected = true;
  let acceptFocus = false;
  h.input.focus = () => {
    if (acceptFocus) h.input.ownerDocument.activeElement = h.input;
  };

  h.setForeground(true);
  h.ctrl.sync();
  assert.notEqual(h.input.ownerDocument.activeElement, h.input);

  acceptFocus = true;
  h.ctrl.sync();
  assert.equal(h.input.ownerDocument.activeElement, h.input);

  h.input.ownerDocument.activeElement = h.input.ownerDocument.body;
  h.input.focus = () => {};
  assert.equal(h.ctrl.focus(), false);
});

test("模态接管焦点时取消待交付意图，模态关闭不越过弹窗栈抢焦点", () => {
  let modal = true;
  const h = makeHarness({ foreground: true, modalOpen: true });
  const ctrl = createSessionFocusController({
    getElement: () => h.input as unknown as SessionFocusElement,
    isForeground: () => true,
    isModalOpen: () => modal,
  });
  ctrl.sync();
  assert.equal(h.input.focused, 0);

  modal = false;
  h.input.ownerDocument.activeElement = h.input.ownerDocument.body;
  ctrl.sync();
  assert.equal(h.input.focused, 0);
});

test("前台切换早于输入面实例创建时保留强聚焦意图，实例就绪后一次核对即聚焦", () => {
  const h = makeHarness({ foreground: false });
  let target: unknown = null;
  const ctrl = createSessionFocusController({
    getElement: () => target as SessionFocusElement | null,
    isForeground: () => true,
  });
  // 初始 getElement 尚未就绪（composable immediate watch 早于组件 onMounted 创建实例）
  ctrl.sync();
  assert.equal(h.input.focused, 0);
  target = h.input;
  ctrl.sync();
  assert.equal(h.input.ownerDocument.activeElement, h.input);
});
