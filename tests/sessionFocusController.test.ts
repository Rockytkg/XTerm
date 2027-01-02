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
  const button = { isConnected: true, getClientRects: () => [1], matches: () => false };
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
