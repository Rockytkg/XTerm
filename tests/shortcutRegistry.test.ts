import assert from "node:assert/strict";
import test from "node:test";
import { modalStack } from "../src/composables/modalStack.ts";
import { createShortcutRegistry, isAppShortcutAllowed } from "../src/utils/shortcutRegistry.ts";
import type { ShortcutListenerTarget } from "../src/utils/shortcutRegistry.ts";

function keydownEvent({
  key,
  ctrlKey = false,
  shiftKey = false,
  altKey = false,
  metaKey = false,
  target = null,
}: {
  key: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  target?: unknown;
}) {
  return {
    type: "keydown",
    key,
    code: key === " " ? "Space" : key,
    ctrlKey,
    shiftKey,
    altKey,
    metaKey,
    target,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
}

function targetInChain(selectors: string[] = [], extra: Record<string, unknown> = {}) {
  const chain = new Set(selectors);
  return {
    nodeType: 1,
    tagName: "DIV",
    closest(selector: string) {
      const parts = selector.split(",").map((part: string) => part.trim());
      for (const part of parts) {
        if (chain.has(part)) return this;
      }
      return null;
    },
    ...extra,
  };
}

test("matched shortcut runs the handler and consumes the event", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "copy",
    shortcut: "Ctrl+Shift+C",
    stopPropagation: true,
    run: () => calls.push("copy"),
  });

  const event = keydownEvent({ key: "c", ctrlKey: true, shiftKey: true });
  assert.equal(registry.handleEvent(event), false);
  assert.deepEqual(calls, ["copy"]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
});

test("unmatched events continue without side effects", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({ id: "copy", shortcut: "Ctrl+Shift+C", run: () => calls.push("copy") });

  const event = keydownEvent({ key: "v", ctrlKey: true });
  assert.equal(registry.handleEvent(event), true);
  assert.deepEqual(calls, []);
  assert.equal(event.defaultPrevented, false);
});

test("when-guard declines the match and keeps the event flowing", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "search",
    shortcut: () => "Ctrl+F",
    when: () => false,
    run: () => calls.push("search"),
  });

  const event = keydownEvent({ key: "f", ctrlKey: true });
  assert.equal(registry.handleEvent(event), true);
  assert.deepEqual(calls, []);
});

test("dynamic shortcut getters are evaluated per event", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  let shortcut = "Ctrl+F";
  registry.register({
    id: "search",
    shortcut: () => shortcut,
    run: () => calls.push("search"),
  });

  assert.equal(registry.handleEvent(keydownEvent({ key: "f", ctrlKey: true })), false);
  shortcut = "Ctrl+G";
  assert.equal(registry.handleEvent(keydownEvent({ key: "f", ctrlKey: true })), true);
  assert.equal(registry.handleEvent(keydownEvent({ key: "g", ctrlKey: true })), false);
  assert.deepEqual(calls, ["search", "search"]);
});

test("empty shortcut (removed default) never matches", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({ id: "devtools", shortcut: () => "", run: () => calls.push("devtools") });

  assert.equal(registry.handleEvent(keydownEvent({ key: "F12" })), true);
  assert.deepEqual(calls, []);
});

test("disabled contexts do not match until enabled", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "terminal.copy",
    context: "terminal",
    shortcut: "Ctrl+Shift+C",
    run: () => calls.push("copy"),
  });

  const event = keydownEvent({ key: "c", ctrlKey: true, shiftKey: true });
  assert.equal(registry.handleEvent(event), true);

  registry.enableContext("terminal");
  assert.equal(registry.handleEvent(event), false);
  assert.deepEqual(calls, ["copy"]);

  registry.disableContext("terminal");
  assert.equal(
    registry.handleEvent(keydownEvent({ key: "c", ctrlKey: true, shiftKey: true })),
    true,
  );
});

test("consume:false runs the handler but lets the event continue", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "escape",
    shortcut: "Escape",
    preventDefault: false,
    consume: false,
    run: () => calls.push("escape"),
  });

  const event = keydownEvent({ key: "Escape" });
  assert.equal(registry.handleEvent(event), true);
  assert.deepEqual(calls, ["escape"]);
  assert.equal(event.defaultPrevented, false);
});

test("attach/detach wires a single keydown listener to the target", () => {
  const listeners = new Map<string, (event: ReturnType<typeof keydownEvent>) => void>();
  const target = {
    addEventListener: (type: string, listener: (event: ReturnType<typeof keydownEvent>) => void) =>
      listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({ id: "copy", shortcut: "Ctrl+Shift+C", run: () => calls.push("copy") });

  const listenerTarget = target as unknown as ShortcutListenerTarget;
  registry.attach(listenerTarget);
  registry.attach(listenerTarget);
  assert.equal(listeners.size, 1);

  listeners.get("keydown")!(keydownEvent({ key: "c", ctrlKey: true, shiftKey: true }));
  assert.deepEqual(calls, ["copy"]);

  registry.detach();
  assert.equal(listeners.size, 0);
});

test("组合输入按键不触发全局快捷键", () => {
  const registry = createShortcutRegistry();
  const run = () => assert.fail("IME key was consumed");
  registry.register({ id: "search", shortcut: "Ctrl+F", run, stopPropagation: true });
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = Object.assign(keydownEvent({ key: "f", ctrlKey: true }), flags);
    assert.equal(registry.handleEvent(event), true);
    assert.equal(event.defaultPrevented, false);
    assert.equal(event.propagationStopped, false);
  }
});

test("defaultPrevented events are skipped, and continue lets next entry run", () => {
  const registry = createShortcutRegistry();
  const calls: string[] = [];
  registry.register({
    id: "first",
    shortcut: "Ctrl+Alt+B",
    run: () => {
      calls.push("first");
      return "continue";
    },
  });
  registry.register({
    id: "second",
    shortcut: "Ctrl+Alt+B",
    run: () => calls.push("second"),
  });

  const handled = keydownEvent({ key: "b", ctrlKey: true, altKey: true });
  handled.preventDefault();
  assert.equal(registry.handleEvent(handled), true);
  assert.deepEqual(calls, []);

  const fresh = keydownEvent({ key: "b", ctrlKey: true, altKey: true });
  assert.equal(registry.handleEvent(fresh), false);
  assert.deepEqual(calls, ["first", "second"]);
});

test("AltGraph modifier state bypasses Ctrl+Alt shortcuts", () => {
  const registry = createShortcutRegistry();
  const run = () => assert.fail("AltGraph shortcut must not run");
  registry.register({ id: "baud", shortcut: "Ctrl+Alt+B", run });
  registry.register({ id: "record", shortcut: "Ctrl+Alt+R", run });

  for (const key of ["b", "r"]) {
    const event = Object.assign(keydownEvent({ key, ctrlKey: true, altKey: true }), {
      getModifierState: (name: string) => name === "AltGraph",
    });
    assert.equal(registry.handleEvent(event), true);
    assert.equal(event.defaultPrevented, false);
  }
});

test("preventDefault and stopPropagation run before handler even if handler throws", () => {
  const registry = createShortcutRegistry();
  registry.register({
    id: "boom",
    shortcut: "Ctrl+Shift+X",
    stopPropagation: true,
    run: () => {
      throw new Error("boom");
    },
  });
  const event = keydownEvent({ key: "X", ctrlKey: true, shiftKey: true });
  assert.throws(() => registry.handleEvent(event), /boom/);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
});

test("isAppShortcutAllowed checks modal stack, menus, dialogs and editable targets", () => {
  const plainTarget = targetInChain();
  const insideModal = (fn: () => unknown) => {
    modalStack.push("test-modal");
    try {
      return fn();
    } finally {
      modalStack.remove("test-modal", false);
    }
  };

  assert.equal(isAppShortcutAllowed({ defaultPrevented: true, target: plainTarget }), false);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: plainTarget }), true);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: null }), true);

  insideModal(() => {
    assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: plainTarget }), false);
    assert.equal(
      isAppShortcutAllowed(
        { defaultPrevented: false, target: plainTarget },
        { allowInModal: true },
      ),
      true,
    );
  });

  const inMenu = targetInChain(["[role='menu']"]);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: inMenu }), false);
  const inMenuRoot = targetInChain(["[data-context-menu-root]"]);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: inMenuRoot }), false);

  const inDialog = targetInChain(["[role='dialog']"]);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: inDialog }), false);
  assert.equal(
    isAppShortcutAllowed({ defaultPrevented: false, target: inDialog }, { allowInModal: true }),
    true,
  );

  const inputTarget = targetInChain([], { tagName: "INPUT", type: "text" });
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: inputTarget }), false);
  assert.equal(
    isAppShortcutAllowed(
      { defaultPrevented: false, target: inputTarget },
      { allowInEditable: true },
    ),
    true,
  );

  const codeMirrorTarget = targetInChain([".cm-editor"]);
  assert.equal(isAppShortcutAllowed({ defaultPrevented: false, target: codeMirrorTarget }), false);
});

test("isAppShortcutAllowed honors an injected isModalOpen predicate", () => {
  const plainTarget = targetInChain();
  assert.equal(
    isAppShortcutAllowed(
      { defaultPrevented: false, target: plainTarget },
      { isModalOpen: () => true },
    ),
    false,
  );
  assert.equal(
    isAppShortcutAllowed(
      { defaultPrevented: false, target: plainTarget },
      { isModalOpen: () => false },
    ),
    true,
  );
});
