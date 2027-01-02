import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTEXT_MENU_LAYOUT,
  contextMenuAnchor,
  contextMenuHeight,
  contextMenuPosition,
  isContextMenuActivatable,
  isKeyboardContextMenuEvent,
  isContextMenuDangerItem,
  nextActivatableMenuIndex,
  normalizeContextMenuItems,
  typeaheadMenuIndex,
} from "../src/utils/contextMenu.ts";

test("danger menu items are detected by tone or delete-ish id", () => {
  assert.equal(isContextMenuDangerItem({ id: "sftp-delete" }), true);
  assert.equal(isContextMenuDangerItem({ id: "custom", tone: "danger" }), true);
  assert.equal(isContextMenuDangerItem({ id: "sftp-refresh" }), false);
  assert.equal(isContextMenuDangerItem(null), false);
  assert.equal(isContextMenuDangerItem(undefined), false);
});

test("normalize flattens nested arrays and drops empty entries", () => {
  const items = normalizeContextMenuItems([[{ id: "a" }], null, [{ id: "b" }]]);
  assert.deepEqual(
    items.map((item) => item.id),
    ["a", "b"],
  );
});

test("normalize keeps preserved disabled global edit items, drops other disabled items", () => {
  const items = normalizeContextMenuItems([
    { id: "global-paste", enabled: false },
    { id: "custom", enabled: false },
    { id: "visible" },
  ]);
  assert.deepEqual(
    items.map((item) => item.id),
    ["global-paste", "visible"],
  );
  assert.equal(items[0].enabled, false);
});

test("normalize collapses duplicate separators and trims edges", () => {
  const items = normalizeContextMenuItems([
    { type: "separator" },
    { id: "a" },
    { type: "separator" },
    { type: "separator" },
    { id: "b" },
    { type: "separator" },
  ]);
  assert.deepEqual(
    items.map((item) => item.type),
    ["item", "separator", "item"],
  );
});

test("normalize assigns fallback ids and defaults enabled to true", () => {
  const items = normalizeContextMenuItems([{ label: "x" }]);
  assert.equal(items[0].id, "item-0");
  assert.equal(items[0].enabled, true);
  assert.equal(items[0].type, "item");
});

test("menu height clamps to min and max", () => {
  assert.equal(contextMenuHeight([]), CONTEXT_MENU_LAYOUT.minHeight);
  const manyItems = Array.from({ length: 100 }, (_, index) => ({ id: `i-${index}` }));
  assert.equal(contextMenuHeight(manyItems), CONTEXT_MENU_LAYOUT.maxHeight);
});

test("menu height sums items and separators", () => {
  const height = contextMenuHeight([{ id: "a" }, { type: "separator" }, { id: "b" }]);
  assert.equal(
    height,
    CONTEXT_MENU_LAYOUT.verticalPadding +
      CONTEXT_MENU_LAYOUT.itemHeight * 2 +
      CONTEXT_MENU_LAYOUT.separatorHeight,
  );
});

test("activatable items exclude separators and disabled entries", () => {
  assert.equal(isContextMenuActivatable({ type: "item", enabled: true }), true);
  assert.equal(isContextMenuActivatable({ type: "item", enabled: false }), false);
  assert.equal(isContextMenuActivatable({ type: "separator" }), false);
  assert.equal(isContextMenuActivatable(null), false);
});

test("next activatable index skips disabled items and separators, wrapping around", () => {
  const items = [
    { type: "item", enabled: false },
    { type: "item" },
    { type: "separator" },
    { type: "item" },
  ];
  assert.equal(nextActivatableMenuIndex(items, -1, 1), 1);
  assert.equal(nextActivatableMenuIndex(items, 1, 1), 3);
  assert.equal(nextActivatableMenuIndex(items, 3, 1), 1);
  assert.equal(nextActivatableMenuIndex(items, 1, -1), 3);
  assert.equal(nextActivatableMenuIndex(items, items.length, -1), 3);
});

test("next activatable index returns -1 when nothing is activatable", () => {
  assert.equal(nextActivatableMenuIndex([], 0, 1), -1);
  assert.equal(
    nextActivatableMenuIndex([{ type: "item", enabled: false }, { type: "separator" }], 0, 1),
    -1,
  );
});

test("typeahead jumps to next item whose label starts with the char", () => {
  const items = [
    { type: "item", label: "Copy" },
    { type: "item", label: "Cut", enabled: false },
    { type: "item", label: "Paste" },
    { type: "item", label: "Clear" },
  ];
  // 大小写不敏感；禁用项（Cut）被跳过；从当前位置之后继续找并环绕。
  assert.equal(typeaheadMenuIndex(items, -1, "c"), 0);
  assert.equal(typeaheadMenuIndex(items, 0, "C"), 3);
  assert.equal(typeaheadMenuIndex(items, 3, "p"), 2);
  assert.equal(typeaheadMenuIndex(items, 0, "z"), -1);
});

test("menu position stays below-right of the pointer when space allows", () => {
  const { x, y } = contextMenuPosition({
    x: 100,
    y: 100,
    width: 180,
    height: 200,
    viewWidth: 1024,
    viewHeight: 768,
  });
  assert.equal(x, 100);
  assert.equal(y, 100);
});

test("menu position flips to the other side of the pointer near viewport edges", () => {
  const { x, y } = contextMenuPosition({
    x: 1000,
    y: 740,
    width: 180,
    height: 200,
    viewWidth: 1024,
    viewHeight: 768,
  });
  assert.equal(x, 1000 - 180);
  assert.equal(y, 740 - 200);
});

test("menu position clamps into the safe margin on tiny viewports", () => {
  const { x, y } = contextMenuPosition({
    x: 5,
    y: 5,
    width: 180,
    height: 540,
    viewWidth: 150,
    viewHeight: 300,
  });
  assert.equal(x, CONTEXT_MENU_LAYOUT.screenMargin);
  assert.equal(y, CONTEXT_MENU_LAYOUT.screenMargin);
});

test("菜单只在打开时监听外部交互，卸载服务后释放全部监听", async (t) => {
  const { register } = await import("node:module");
  const { getEventListeners } = await import("node:events");
  register("./helpers/mockSftpServiceLoader.ts", import.meta.url);
  const menu = await import("../src/services/contextMenu.ts");
  const globals = {
    document: new EventTarget(),
    window: new EventTarget(),
    Element: class {},
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) delete (globalThis as Record<string, any>)[key];
  });
  const dispose = menu.initializeContextMenuService();
  const counts = () => [
    ...["keydown", "pointerdown", "scroll", "contextmenu", "click"].map(
      (type) => getEventListeners(document, type).length,
    ),
    getEventListeners(window, "blur").length,
    getEventListeners(window, "resize").length,
  ];
  const idle = [1, 1, 0, 1, 1, 0, 0];
  assert.deepEqual(counts(), idle);
  const open = (preserveFocus = false) =>
    menu.openContextMenu(null, { items: [{ id: "test" }], preserveFocus });
  const pressKey = (key: string, extra: Record<string, unknown> = {}) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
      isComposing: false,
      keyCode: 0,
      ...extra,
    });
    document.dispatchEvent(event);
    return event;
  };
  await open();
  await open();
  assert.deepEqual(counts(), [2, 2, 1, 1, 1, 1, 1]);
  pressKey("ArrowDown");
  assert.equal(menu.contextMenuState.visible, true);
  assert.equal(pressKey("Tab").defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, false);

  // preserveFocus：方向键与 Enter 由菜单消费且不关闭，打字/组合键关闭并放行给终端。
  const forwarded: string[] = [];
  const unregister = menu.registerContextMenuKeyHandler((event) => {
    forwarded.push(event.key);
    return true;
  });
  await open(true);
  const arrow = pressKey("ArrowDown");
  assert.equal(arrow.defaultPrevented, true);
  assert.deepEqual(forwarded, ["ArrowDown"]);
  assert.equal(menu.contextMenuState.visible, true);
  assert.equal(pressKey("a").defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, false);
  await open(true);
  assert.equal(pressKey("c", { ctrlKey: true }).defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, false);

  // Escape 关闭并拦截防穿透，IME 组合输入中的 Escape 交给输入法。
  await open(true);
  const escape = pressKey("Escape");
  assert.equal(escape.defaultPrevented, true);
  assert.equal(menu.contextMenuState.visible, false);
  await open(true);
  assert.equal(pressKey("Escape", { isComposing: true }).defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, true);
  unregister();

  // 键盘唤出（坐标 0,0）强制菜单接管焦点。
  (document as unknown as { activeElement: unknown }).activeElement = null;
  window.innerWidth = 1024;
  window.innerHeight = 768;
  await menu.openContextMenu(
    {
      type: "contextmenu",
      detail: 0,
      clientX: 0,
      clientY: 0,
      preventDefault() {},
      stopPropagation() {},
    },
    { items: [{ id: "kbd" }], preserveFocus: true },
  );
  assert.equal(menu.contextMenuState.preserveFocus, false);
  assert.notDeepEqual([menu.contextMenuState.x, menu.contextMenuState.y], [0, 0]);
  menu.dismissContextMenu();
  assert.deepEqual(counts(), idle);

  await open();
  window.dispatchEvent(new Event("blur"));
  assert.equal(menu.contextMenuState.visible, false);
  assert.deepEqual(counts(), idle);
  await open();
  dispose();
  assert.deepEqual(
    counts(),
    idle.map(() => 0),
  );
});

test("键盘唤出菜单事件与锚点贴当前焦点元素下缘，鼠标事件用指针坐标", () => {
  const active = {
    getBoundingClientRect: () =>
      ({ left: 40, top: 50, bottom: 72, width: 20, height: 22 }) as unknown as DOMRect,
  };
  const fallback = { x: 200, y: 200 };
  assert.equal(
    isKeyboardContextMenuEvent({ type: "contextmenu", clientX: 10, clientY: 20 }),
    false,
  );
  assert.equal(isKeyboardContextMenuEvent({ detail: 0, clientX: 0, clientY: 0 }), true);
  assert.equal(isKeyboardContextMenuEvent({ type: "keydown", clientX: 100, clientY: 100 }), true);

  assert.deepEqual(
    contextMenuAnchor({ type: "contextmenu", clientX: 10, clientY: 20 }, active, fallback),
    { x: 10, y: 20 },
  );
  assert.deepEqual(
    contextMenuAnchor({ type: "contextmenu", detail: 0, clientX: 0, clientY: 0 }, active, fallback),
    { x: 40, y: 72 },
  );
  assert.deepEqual(
    contextMenuAnchor({ type: "keydown", key: "F10" } as { type: string }, null, fallback),
    fallback,
  );
});
