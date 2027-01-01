import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

test("菜单卸载回焦只执行一次且不覆盖菜单动作已聚焦的新控件", async (t) => {
  class FakeElement {
    constructor(inMenu = false) {
      this.inMenu = inMenu;
      this.isConnected = true;
      this.focused = 0;
      this.doc = null;
    }
    closest(sel) {
      if (sel.includes("data-context-menu-root")) return this.inMenu ? this : null;
      return null;
    }
    getClientRects() {
      return [1];
    }
    focus() {
      this.focused += 1;
      if (this.doc) this.doc.activeElement = this;
    }
  }

  const body = new FakeElement(false);
  const doc = new EventTarget();
  doc.body = body;
  doc.documentElement = new FakeElement(false);
  doc.activeElement = body;
  const win = new EventTarget();
  const globals = {
    document: doc,
    window: win,
    Element: FakeElement,
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
  };
  register("./helpers/mockSftpServiceLoader.mjs", import.meta.url);
  const menu = await import("../src/services/contextMenu.js");
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) delete globalThis[key];
  });

  const items = [{ id: "m1", label: "Item", enabled: true, action() {} }];

  // 1. 菜单持焦关闭：卸载时焦点仍指向菜单内元素 -> 回焦到打开前元素一次
  const trigger = new FakeElement(false);
  trigger.doc = doc;
  doc.activeElement = trigger;
  await menu.openContextMenu(null, { items, suppressDefaultEditItems: true });
  const menuMain = new FakeElement(true);
  menuMain.doc = doc;
  doc.activeElement = menuMain;
  menu.dismissContextMenu({ restoreFocus: true });
  menu.restoreDismissedMenuFocus();
  assert.equal(trigger.focused, 1);
  menu.restoreDismissedMenuFocus();
  assert.equal(trigger.focused, 1);

  // 2. 菜单动作已主动把焦点放到别的输入控件上 -> 不覆盖
  const otherField = new FakeElement(false);
  otherField.doc = doc;
  doc.activeElement = trigger;
  await menu.openContextMenu(null, { items, suppressDefaultEditItems: true });
  doc.activeElement = menuMain;
  // 非 preserveFocus 菜单用菜单自身关闭接口（内部走 restoreFocus: true）
  menu.dismissContextMenu({ restoreFocus: true });
  doc.activeElement = otherField;
  menu.restoreDismissedMenuFocus();
  assert.equal(otherField.focused, 0);
  assert.equal(trigger.focused, 1);

  // 3. 外部点击可交互目标（restoreFocus: false）-> 不做菜单回焦
  doc.activeElement = trigger;
  await menu.openContextMenu(null, { items, suppressDefaultEditItems: true });
  doc.activeElement = menuMain;
  menu.dismissContextMenu({ restoreFocus: false });
  doc.activeElement = otherField;
  menu.restoreDismissedMenuFocus();
  assert.equal(trigger.focused, 1);
  assert.equal(otherField.focused, 0);
});
