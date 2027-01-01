import assert from "node:assert/strict";
import test from "node:test";
import {
  canApplyAsyncClipboardEdit,
  isKeyboardContextMenuEvent,
  resolveContextMenuAnchor,
  resolveContextMenuKeyAction,
  shouldRestoreMenuTarget,
} from "../src/utils/contextMenuKeys.js";

function keyEvent(key, extra = {}) {
  return { key, isComposing: false, keyCode: 0, ...extra };
}

test("键盘唤出右键菜单识别：ContextMenu 键、Shift+F10 合成 contextmenu 与鼠标区分", () => {
  assert.equal(
    isKeyboardContextMenuEvent({ type: "contextmenu", detail: 0, clientX: 0, clientY: 0 }),
    true,
  );
  assert.equal(
    isKeyboardContextMenuEvent({ type: "contextmenu", detail: 1, clientX: 0, clientY: 0 }),
    false,
  );
  assert.equal(
    isKeyboardContextMenuEvent({ type: "keydown", key: "ContextMenu", clientX: 0, clientY: 0 }),
    true,
  );

  class FakeKeyboardEvent {
    constructor() {
      this.type = "contextmenu";
      this.detail = 0;
      this.clientX = 10;
      this.clientY = 10;
    }
  }
  const previous = globalThis.KeyboardEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    assert.equal(isKeyboardContextMenuEvent(new FakeKeyboardEvent()), true);
  } finally {
    if (previous === undefined) delete globalThis.KeyboardEvent;
    else globalThis.KeyboardEvent = previous;
  }
});

test("菜单锚点定位：键盘来源贴焦点 rect 下缘，缺失时回退视口内偏移而非 (0,0)", () => {
  const activeElement = {
    getBoundingClientRect: () => ({
      left: 120,
      right: 135,
      bottom: 240,
      top: 220,
      width: 15,
      height: 20,
    }),
  };
  assert.deepEqual(resolveContextMenuAnchor({ detail: 0, clientX: 0, clientY: 0 }, activeElement), {
    x: 120,
    y: 240,
  });
  assert.deepEqual(resolveContextMenuAnchor({ detail: 0, clientX: 0, clientY: 0 }, null), {
    x: 24,
    y: 24,
  });
  assert.deepEqual(
    resolveContextMenuAnchor(
      { type: "keydown", key: "ContextMenu", clientX: 0, clientY: 0 },
      null,
      { fallbackX: 80, fallbackY: 90 },
    ),
    { x: 80, y: 90 },
  );
  assert.deepEqual(
    resolveContextMenuAnchor(
      { type: "contextmenu", detail: 1, clientX: 33, clientY: 44 },
      activeElement,
    ),
    { x: 33, y: 44 },
  );
});

test("IME 组合输入中的 Escape 直接忽略，不关闭也不拦截", () => {
  for (const event of [
    keyEvent("Escape", { isComposing: true }),
    keyEvent("Escape", { keyCode: 229 }),
  ]) {
    assert.deepEqual(resolveContextMenuKeyAction(event, { preserveFocus: true }), {
      type: "ignore",
    });
    assert.deepEqual(resolveContextMenuKeyAction(event, { preserveFocus: false }), {
      type: "ignore",
    });
  }
});

test("Escape 消费一次用于关闭菜单，Tab 关闭但放行浏览器默认焦点移动", () => {
  assert.deepEqual(resolveContextMenuKeyAction(keyEvent("Escape"), { preserveFocus: true }), {
    type: "dismiss-escape",
  });
  assert.deepEqual(resolveContextMenuKeyAction(keyEvent("Escape"), { preserveFocus: false }), {
    type: "dismiss-escape",
  });
  assert.deepEqual(resolveContextMenuKeyAction(keyEvent("Tab"), { preserveFocus: true }), {
    type: "dismiss-tab",
  });
});

test("preserveFocus 未持焦时导航键转发菜单，打字与修饰键组合关闭后透传给终端", () => {
  for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Enter"]) {
    assert.deepEqual(resolveContextMenuKeyAction(keyEvent(key), { preserveFocus: true }), {
      type: "navigate-preserve",
    });
  }
  for (const event of [
    keyEvent("c"),
    keyEvent(" "),
    keyEvent("C", { ctrlKey: true }),
    keyEvent("c", { metaKey: true }),
    keyEvent("F5"),
    keyEvent("Shift"),
  ]) {
    assert.deepEqual(resolveContextMenuKeyAction(event, { preserveFocus: true }), {
      type: "dismiss-and-pass",
    });
  }
});

test("preserveFocus 已持焦或普通模式下导航与字符键交给面板自身处理，避免双重移动", () => {
  assert.deepEqual(
    resolveContextMenuKeyAction(keyEvent("ArrowDown"), { preserveFocus: true, menuHasFocus: true }),
    { type: "ignore" },
  );
  assert.deepEqual(resolveContextMenuKeyAction(keyEvent("ArrowDown"), { preserveFocus: false }), {
    type: "ignore",
  });
  assert.deepEqual(resolveContextMenuKeyAction(keyEvent("c"), { preserveFocus: false }), {
    type: "ignore",
  });
});

test("剪贴板异步编辑守卫：目标断开或用户已切入其它文本输入框时拒绝注入", () => {
  const inputLike = { tagName: "INPUT", type: "text", closest: () => null };
  const isTextEntry = (node) => node === inputLike;
  assert.equal(canApplyAsyncClipboardEdit(null, null), false);
  assert.equal(canApplyAsyncClipboardEdit({ isConnected: false }, null), false);
  const target = { isConnected: true };
  assert.equal(canApplyAsyncClipboardEdit(target, target, isTextEntry), true);
  assert.equal(canApplyAsyncClipboardEdit(target, { tagName: "BODY" }, isTextEntry), true);
  assert.equal(canApplyAsyncClipboardEdit(target, inputLike, isTextEntry), false);
});

test("菜单卸载回焦条件：焦点仍在菜单内或已掉到 body/null 时回焦", () => {
  const body = {};
  assert.equal(shouldRestoreMenuTarget(null, body), true);
  assert.equal(shouldRestoreMenuTarget(body, body), true);
  assert.equal(
    shouldRestoreMenuTarget(
      { closest: (sel) => (sel.includes("data-context-menu-root") ? {} : null) },
      body,
    ),
    true,
  );
  assert.equal(shouldRestoreMenuTarget({ closest: () => null }, body), false);
});
