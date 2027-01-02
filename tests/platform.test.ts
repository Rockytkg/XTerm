import assert from "node:assert/strict";
import test from "node:test";
import { isLinuxWebKitPlatform, isMacPlatform, isPrimaryModifier } from "../src/utils/platform.ts";
import { createTerminalKeyHandler } from "../src/utils/terminal/createTerminalKeyHandler.ts";
import type { TerminalKeyHandlerOptions } from "../src/utils/terminal/createTerminalKeyHandler.ts";

const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36";
const LINUX_WK_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Version/60.5 Safari/605.1.15";

function withNavigator(value: unknown, fn: () => void) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value });
  try {
    fn();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete (globalThis as { navigator?: Navigator }).navigator;
  }
}

test("platform 检测覆盖 UA 变体、userAgentData.platform 与主修饰键判定", () => {
  const cases: Array<[unknown, boolean, boolean, boolean]> = [
    // [navigator, isMac, isLinuxWebKit, ctrlPrimary]
    [undefined, false, false, true],
    [{ userAgent: MAC_UA }, true, false, false],
    [{ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)" }, true, false, false],
    [{ userAgent: WIN_UA }, false, false, true],
    [{ userAgent: `${WIN_UA} Linux Chrome/124` }, false, false, true],
    [{ userAgent: "" }, false, false, true],
    [{ userAgent: LINUX_WK_UA }, false, true, true],
    [{ userAgent: MAC_UA, userAgentData: { platform: "Linux" } }, false, false, true],
    [{ userAgent: WIN_UA, userAgentData: { platform: "macOS" } }, true, false, false],
  ];
  for (const [nav, mac, linuxWebKit, ctrlPrimary] of cases) {
    withNavigator(nav, () => {
      assert.deepEqual([isMacPlatform(), isLinuxWebKitPlatform()], [mac, linuxWebKit]);
      assert.equal(isPrimaryModifier({ ctrlKey: true }), ctrlPrimary);
      assert.equal(isPrimaryModifier({ metaKey: true }), !ctrlPrimary);
    });
  }
  assert.equal(isPrimaryModifier(null), false);
});

function keydownEvent(key: string, mods: Record<string, boolean> = {}): KeyboardEvent {
  return {
    type: "keydown",
    key,
    code: key,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    preventDefault() {},
    stopPropagation() {},
    ...mods,
  } as unknown as KeyboardEvent;
}

function createHandler(
  isMac: boolean,
  state: { hasSelection?: boolean; canOpenSearch?: boolean } = {},
) {
  const calls: string[] = [];
  const options: TerminalKeyHandlerOptions = {
    useBsBackspace: () => true,
    copySelection: () => calls.push("copy"),
    hasSelection: () => state.hasSelection ?? false,
    pasteClipboard: () => calls.push("paste"),
    sendInput: (data) => calls.push(data),
    canOpenSearch: () => state.canOpenSearch ?? false,
    openSearch: () => calls.push("search"),
    searchShortcut: () => "Ctrl+F",
    isMac,
  };
  return { calls, handler: createTerminalKeyHandler(options) };
}

test("mac 下 Cmd+C/V 与 Ctrl+C 中断行为互不干扰", () => {
  const state = { hasSelection: true };
  const { calls, handler } = createHandler(true, state);
  assert.equal(handler(keydownEvent("c", { metaKey: true })), false);
  state.hasSelection = false;
  assert.equal(handler(keydownEvent("c", { metaKey: true })), true);
  assert.deepEqual(calls, ["copy"]);
  assert.equal(handler(keydownEvent("v", { metaKey: true })), false);
  assert.equal(handler(keydownEvent("c", { metaKey: true, shiftKey: true })), false);
  assert.equal(handler(keydownEvent("c", { ctrlKey: true })), false);
  state.hasSelection = true;
  assert.equal(handler(keydownEvent("c", { ctrlKey: true })), false);
  assert.deepEqual(calls, ["copy", "paste", "copy", "\x03", "copy"]);
});

test("非 mac 忽略 Cmd 快捷键，IME 组合按键与 Backspace 放行原生处理", () => {
  const { calls, handler } = createHandler(false, { hasSelection: true, canOpenSearch: true });
  assert.equal(handler(keydownEvent("c", { metaKey: true })), true);
  assert.equal(handler(keydownEvent("v", { metaKey: true })), true);
  for (const [key, keyCode] of [
    ["i", 73],
    ["Enter", 13],
    ["Backspace", 8],
    ["f", 70],
  ] as const) {
    const event = {
      ...keydownEvent(key, { ctrlKey: key === "f" }),
      keyCode,
      isComposing: true,
      preventDefault: () => assert.fail("取消了原生输入"),
      stopPropagation: () => assert.fail("阻止了传播"),
    } as unknown as KeyboardEvent;
    assert.equal(handler(event), true);
    assert.equal(handler({ ...event, keyCode: 229 } as KeyboardEvent), true);
  }
  assert.deepEqual(calls, []);
  assert.equal(handler(keydownEvent("f", { ctrlKey: true })), false);
  assert.deepEqual(calls, ["search"]);
});
