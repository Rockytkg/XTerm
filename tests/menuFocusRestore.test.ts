import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

test("菜单关闭回焦只在持有焦点的关闭路径执行一次，不覆盖动作主动聚焦的新控件", async (t) => {
  class FakeElement {
    inMenu: boolean;
    isConnected: boolean;
    focused: number;
    doc: { activeElement: FakeElement | null } | null;
    constructor(inMenu = false) {
      this.inMenu = inMenu;
      this.isConnected = true;
      this.focused = 0;
      this.doc = null;
    }
    closest(sel: string) {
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
  const doc = new EventTarget() as EventTarget & {
    body: FakeElement;
    documentElement: FakeElement;
    activeElement: FakeElement | null;
  };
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
  register("./helpers/mockSftpServiceLoader.ts", import.meta.url);
  const menu = await import("../src/services/contextMenu.ts");
  Object.assign(globalThis, globals);
  t.after(() => {
    menu.dismissContextMenu();
    for (const key of Object.keys(globals)) delete (globalThis as Record<string, any>)[key];
  });

  const items = [{ id: "m1", label: "Item", enabled: true, action() {} }];
  const pressEscape = () => {
    const event = new Event("keydown", { cancelable: true });
    Object.assign(event, { key: "Escape", keyCode: 0 });
    doc.dispatchEvent(event);
  };
  const openWithFocusInMenu = async () => {
    const trigger = new FakeElement(false);
    trigger.doc = doc;
    doc.activeElement = trigger;
    await menu.openContextMenu(null, { items, suppressDefaultEditItems: true });
    const menuMain = new FakeElement(true);
    menuMain.doc = doc;
    doc.activeElement = menuMain;
    return { trigger, menuMain };
  };

  // 1. Esc 关闭菜单：卸载回焦到打开前元素，且只执行一次
  const first = await openWithFocusInMenu();
  pressEscape();
  assert.equal(menu.contextMenuState.visible, false);
  menu.restoreDismissedMenuFocus();
  assert.equal(first.trigger.focused, 1);
  menu.restoreDismissedMenuFocus();
  assert.equal(first.trigger.focused, 1);

  // 2. 菜单项激活关闭，但动作主动聚焦了其它控件：不覆盖新焦点
  const second = await openWithFocusInMenu();
  const action = menu.activateContextMenuItem("m1");
  const otherField = new FakeElement(false);
  otherField.doc = doc;
  doc.activeElement = otherField;
  menu.restoreDismissedMenuFocus();
  await action;
  assert.equal(otherField.focused, 0);
  assert.equal(second.trigger.focused, 0);

  // 3. 外部代码普通关闭（非主动回焦路径）不回焦
  await openWithFocusInMenu();
  menu.dismissContextMenu();
  doc.activeElement = body;
  menu.restoreDismissedMenuFocus();
  assert.equal(second.trigger.focused, 0);
});
