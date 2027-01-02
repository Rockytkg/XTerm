import assert from "node:assert/strict";
import test from "node:test";
import { modalStack } from "../src/composables/modalStack.ts";
import { createShortcutRegistry, isAppShortcutAllowed } from "../src/utils/shortcutRegistry.ts";
import type { ShortcutEventLike, ShortcutListenerTarget } from "../src/utils/shortcutRegistry.ts";

function keydownEvent(key: string, mods: Record<string, unknown> = {}) {
  return {
    type: "keydown",
    key,
    code: key === " " ? "Space" : key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: null,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...mods,
  };
}

function targetInChain(selectors: string[] = [], extra: Record<string, unknown> = {}) {
  const chain = new Set(selectors);
  return {
    tagName: "DIV",
    closest(selector: string) {
      return selector.split(",").some((part) => chain.has(part.trim())) ? this : null;
    },
    ...extra,
  };
}

test("快捷键匹配、动态 shortcut/when、空快捷键与 consume:false 语义", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "copy",
    shortcut: "Ctrl+Shift+C",
    stopPropagation: true,
    run: () => calls.push("copy"),
  });
  const matched = keydownEvent("c", { ctrlKey: true, shiftKey: true });
  assert.equal(registry.handleEvent(matched), false);
  assert.deepEqual(
    [calls, matched.defaultPrevented, matched.propagationStopped],
    [["copy"], true, true],
  );
  assert.equal(registry.handleEvent(keydownEvent("v", { ctrlKey: true })), true);

  let shortcut = "Ctrl+F";
  registry.register({ id: "search", shortcut: () => shortcut, run: () => calls.push("search") });
  assert.equal(registry.handleEvent(keydownEvent("f", { ctrlKey: true })), false);
  shortcut = "Ctrl+G";
  assert.equal(registry.handleEvent(keydownEvent("f", { ctrlKey: true })), true);
  assert.equal(registry.handleEvent(keydownEvent("g", { ctrlKey: true })), false);

  registry.register({ id: "devtools", shortcut: () => "", run: () => calls.push("devtools") });
  registry.register({
    id: "guard",
    shortcut: "Ctrl+K",
    when: () => false,
    run: () => calls.push("guard"),
  });
  assert.equal(registry.handleEvent(keydownEvent("F12")), true);
  assert.equal(registry.handleEvent(keydownEvent("k", { ctrlKey: true })), true);

  registry.register({
    id: "esc",
    shortcut: "Escape",
    preventDefault: false,
    consume: false,
    run: () => calls.push("esc"),
  });
  const esc = keydownEvent("Escape");
  assert.equal(registry.handleEvent(esc), true);
  assert.deepEqual([esc.defaultPrevented, calls], [false, ["copy", "search", "search", "esc"]]);
});

test("continue 传递、跳过 defaultPrevented/IME/AltGraph，handler 抛错前已拦截默认行为", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "first",
    shortcut: "Ctrl+Alt+B",
    run: () => (calls.push("first"), "continue"),
  });
  registry.register({ id: "second", shortcut: "Ctrl+Alt+B", run: () => calls.push("second") });
  const handled = keydownEvent("b", { ctrlKey: true, altKey: true });
  handled.preventDefault();
  assert.equal(registry.handleEvent(handled), true);
  assert.deepEqual(calls, []);
  assert.equal(registry.handleEvent(keydownEvent("b", { ctrlKey: true, altKey: true })), false);
  assert.deepEqual(calls, ["first", "second"]);

  for (const flags of [
    { isComposing: true },
    { keyCode: 229 },
    { getModifierState: (n: string) => n === "AltGraph" },
  ]) {
    const event = keydownEvent("b", { ctrlKey: true, altKey: true, ...flags });
    assert.equal(registry.handleEvent(event), true);
    assert.equal(event.defaultPrevented, false);
  }

  registry.register({
    id: "boom",
    shortcut: "Ctrl+Shift+X",
    stopPropagation: true,
    run: () => {
      throw new Error("boom");
    },
  });
  const boom = keydownEvent("X", { ctrlKey: true, shiftKey: true });
  assert.throws(() => registry.handleEvent(boom), /boom/);
  assert.deepEqual([boom.defaultPrevented, boom.propagationStopped], [true, true]);
});

test("attach/detach 只挂一个监听，dispose 清空注册", () => {
  const listeners = new Map<string, (event: ShortcutEventLike) => void>();
  const target = {
    addEventListener: (type: string, fn: (event: ShortcutEventLike) => void) =>
      listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({ id: "copy", shortcut: "Ctrl+Shift+C", run: () => calls.push("copy") });
  const listenerTarget = target as unknown as ShortcutListenerTarget;
  registry.attach(listenerTarget);
  registry.attach(listenerTarget);
  assert.equal(listeners.size, 1);
  listeners.get("keydown")!(keydownEvent("c", { ctrlKey: true, shiftKey: true }));
  assert.deepEqual(calls, ["copy"]);
  registry.dispose();
  assert.equal(listeners.size, 0);
});

test("isAppShortcutAllowed 检查弹窗栈、菜单、对话框、输入目标与自定义弹窗判定", () => {
  const plain = targetInChain();
  modalStack.push("test-modal");
  try {
    assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: plain }), false);
    assert.equal(
      isAppShortcutAllowed({ defaultPrevented: false, target: plain }, { allowInModal: true }),
      true,
    );
  } finally {
    modalStack.remove("test-modal", false);
  }
  const blocked: unknown[] = [
    { defaultPrevented: true, target: plain },
    ...["[role='menu']", "[data-context-menu-root]", ".cm-editor", "[role='dialog']"].map(
      (sel) => ({ defaultPrevented: false, target: targetInChain([sel]) }),
    ),
    { defaultPrevented: false, target: targetInChain([], { tagName: "INPUT", type: "text" }) },
  ];
  for (const event of blocked)
    assert.equal(isAppShortcutAllowed(event as ShortcutEventLike), false);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: null }), true);
  const dialog = { defaultPrevented: false, target: targetInChain(["[role='dialog']"]) };
  assert.equal(isAppShortcutAllowed(dialog, { allowInModal: true }), true);
  const input = {
    defaultPrevented: false,
    target: targetInChain([], { tagName: "INPUT", type: "text" }),
  };
  assert.equal(isAppShortcutAllowed(input, { allowInEditable: true }), true);
  assert.equal(
    isAppShortcutAllowed({ defaultPrevented: false, target: plain }, { isModalOpen: () => true }),
    false,
  );
});
