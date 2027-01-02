import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

test("菜单关闭回焦只在持有焦点的关闭路径执行一次，不覆盖动作主动聚焦的新控件", async (t) => {
  class FakeElement {
    inMenu: boolean;
    isConnected = true;
    focused = 0;
    doc: { activeElement: FakeElement | null } | null = null;
    constructor(inMenu = false) {
      this.inMenu = inMenu;
    }
    closest(sel: string) {
      return sel.includes("data-context-menu-root") && this.inMenu ? this : null;
    }
    getClientRects = () => [1];
    focus() {
      this.focused += 1;
      if (this.doc) this.doc.activeElement = this;
    }
  }
  const body = new FakeElement(false);
  const doc = Object.assign(new EventTarget(), {
    body,
    documentElement: new FakeElement(false),
    activeElement: body as FakeElement | null,
  });
  const globals = {
    document: doc,
    window: new EventTarget(),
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
  const openWithFocusInMenu = async () => {
    const trigger = new FakeElement(false);
    trigger.doc = doc;
    doc.activeElement = trigger;
    await menu.openContextMenu(null, { items, suppressDefaultEditItems: true });
    const menuMain = new FakeElement(true);
    menuMain.doc = doc;
    doc.activeElement = menuMain;
    return { trigger };
  };
  const first = await openWithFocusInMenu();
  const escape = new Event("keydown", { cancelable: true });
  Object.assign(escape, { key: "Escape", keyCode: 0 });
  doc.dispatchEvent(escape);
  assert.equal(menu.contextMenuState.visible, false);
  menu.restoreDismissedMenuFocus();
  menu.restoreDismissedMenuFocus();
  assert.equal(first.trigger.focused, 1);
  await openWithFocusInMenu();
  const action = menu.activateContextMenuItem("m1");
  const otherField = new FakeElement(false);
  otherField.doc = doc;
  doc.activeElement = otherField;
  menu.restoreDismissedMenuFocus();
  await action;
  assert.equal(otherField.focused, 0);
  const third = await openWithFocusInMenu();
  menu.dismissContextMenu();
  doc.activeElement = body;
  menu.restoreDismissedMenuFocus();
  assert.equal(third.trigger.focused, 0);
});
