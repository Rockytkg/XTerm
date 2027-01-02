import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { register } from "node:module";
import test from "node:test";
import {
  CONTEXT_MENU_LAYOUT,
  contextMenuAnchor,
  contextMenuHeight,
  contextMenuPosition,
  isContextMenuActivatable,
  isContextMenuDangerItem,
  isKeyboardContextMenuEvent,
  nextActivatableMenuIndex,
  normalizeContextMenuItems,
  typeaheadMenuIndex,
} from "../src/utils/contextMenu.ts";

const pos = (x: number, y: number, width = 180, height = 200, viewWidth = 1024, viewHeight = 768) =>
  contextMenuPosition({ x, y, width, height, viewWidth, viewHeight });
const anchor = (
  e: Record<string, unknown>,
  active: unknown = null,
  fallback = { x: 200, y: 200 },
) => contextMenuAnchor(e, active as { getBoundingClientRect?: () => DOMRect } | null, fallback);

test("菜单项规整、危险项/可激活判定、高度与键盘导航", () => {
  const items = normalizeContextMenuItems([
    { type: "separator" },
    [{ id: "global-paste", enabled: false }],
    { id: "custom", enabled: false },
    { label: "x" },
    { type: "separator" },
    { type: "separator" },
    { id: "b" },
    { type: "separator" },
  ]);
  const shape = items.map((i) => (i.type === "separator" ? "sep" : `${i.id}:${i.enabled}`));
  assert.deepEqual(shape, ["global-paste:false", "item-1:true", "sep", "b:true"]);
  assert.deepEqual(
    normalizeContextMenuItems([[{ id: "a" }], null, [{ id: "b" }]]).map((i) => i.id),
    ["a", "b"],
  );

  assert.equal(isContextMenuDangerItem({ id: "sftp-delete" }), true);
  assert.equal(isContextMenuDangerItem({ id: "c", tone: "danger" }), true);
  assert.equal(isContextMenuDangerItem({ id: "sftp-refresh" }), false);
  assert.equal(isContextMenuDangerItem(null), false);
  assert.equal(isContextMenuActivatable({ type: "item", enabled: true }), true);
  assert.equal(isContextMenuActivatable({ type: "item", enabled: false }), false);
  assert.equal(isContextMenuActivatable({ type: "separator" }), false);
  assert.equal(isContextMenuActivatable(null), false);

  const layout = CONTEXT_MENU_LAYOUT;
  assert.equal(contextMenuHeight([]), layout.minHeight);
  assert.equal(
    contextMenuHeight(Array.from({ length: 100 }, (_, i) => ({ id: `i-${i}` }))),
    layout.maxHeight,
  );
  assert.equal(
    contextMenuHeight([{ id: "a" }, { type: "separator" }, { id: "b" }]),
    layout.verticalPadding + layout.itemHeight * 2 + layout.separatorHeight,
  );

  const nav = [
    { type: "item", enabled: false },
    { type: "item", label: "Copy" },
    { type: "separator" },
    { type: "item", label: "Paste" },
  ];
  assert.deepEqual(
    [nextActivatableMenuIndex(nav, -1, 1), nextActivatableMenuIndex(nav, 1, 1)],
    [1, 3],
  );
  assert.deepEqual(
    [nextActivatableMenuIndex(nav, 3, 1), nextActivatableMenuIndex(nav, 1, -1)],
    [1, 3],
  );
  assert.equal(nextActivatableMenuIndex([], 0, 1), -1);
  assert.equal(nextActivatableMenuIndex([nav[0], nav[2]], 0, 1), -1);
  assert.deepEqual(
    [
      typeaheadMenuIndex(nav, -1, "c"),
      typeaheadMenuIndex(nav, 1, "P"),
      typeaheadMenuIndex(nav, 3, "copy"),
      typeaheadMenuIndex(nav, 1, "z"),
    ],
    [1, 3, 1, -1],
  );
});

test("菜单定位、键盘事件判定与锚点", () => {
  assert.deepEqual(pos(100, 100), { x: 100, y: 100 });
  assert.deepEqual(pos(1000, 740), { x: 820, y: 540 });
  const margin = CONTEXT_MENU_LAYOUT.screenMargin;
  assert.deepEqual(pos(5, 5, 180, 540, 150, 300), { x: margin, y: margin });

  const active = {
    getBoundingClientRect: () => ({ left: 40, bottom: 72, width: 20, height: 22 }) as DOMRect,
  };
  assert.equal(
    isKeyboardContextMenuEvent({ type: "contextmenu", clientX: 10, clientY: 20 }),
    false,
  );
  assert.equal(isKeyboardContextMenuEvent({ detail: 0, clientX: 0, clientY: 0 }), true);
  assert.equal(isKeyboardContextMenuEvent({ type: "keydown", clientX: 100, clientY: 100 }), true);
  assert.deepEqual(anchor({ type: "contextmenu", clientX: 10, clientY: 20 }, active), {
    x: 10,
    y: 20,
  });
  assert.deepEqual(
    anchor({ type: "contextmenu", detail: 0, clientX: 0, clientY: 0 }, active, { x: 0, y: 0 }),
    { x: 40, y: 72 },
  );
  assert.deepEqual(anchor({ type: "keydown" }), { x: 200, y: 200 });
});

test("菜单只在打开时监听外部交互，卸载服务后释放全部监听", async (t) => {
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

  // preserveFocus：导航键由菜单消费且不关闭，打字/组合键关闭并放行；Escape 拦截防穿透但 IME 内放行。
  const forwarded: string[] = [];
  const unregister = menu.registerContextMenuKeyHandler(
    (event) => (forwarded.push(event.key), true),
  );
  await open(true);
  assert.equal(pressKey("ArrowDown").defaultPrevented, true);
  assert.deepEqual([forwarded, menu.contextMenuState.visible], [["ArrowDown"], true]);
  assert.equal(pressKey("a").defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, false);
  await open(true);
  assert.equal(pressKey("c", { ctrlKey: true }).defaultPrevented, false);
  await open(true);
  assert.equal(pressKey("Escape").defaultPrevented, true);
  assert.equal(menu.contextMenuState.visible, false);
  await open(true);
  assert.equal(pressKey("Escape", { isComposing: true }).defaultPrevented, false);
  assert.equal(menu.contextMenuState.visible, true);
  unregister();

  // 键盘唤出（坐标 0,0）强制菜单接管焦点；blur 关闭菜单并恢复空闲监听。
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
  assert.deepEqual([menu.contextMenuState.visible, ...counts()], [false, ...idle]);
  await open();
  dispose();
  assert.deepEqual(
    counts(),
    idle.map(() => 0),
  );
});
