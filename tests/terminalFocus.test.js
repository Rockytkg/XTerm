import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { modalStack } from "../src/composables/modalStack.js";
import { useTerminalFocus } from "../src/composables/useTerminalFocus.js";
import { focusTerminal, registerScriptBridge } from "../src/services/scripting/bridges.js";

test("focusTerminal delegates focus to the registered terminal bridge", () => {
  let focusCalls = 0;
  const bridge = {
    focus() {
      focusCalls += 1;
    },
  };
  const unregister = registerScriptBridge("focus-test-session", bridge);

  try {
    assert.equal(focusTerminal("focus-test-session"), true);
    assert.equal(focusCalls, 1);
  } finally {
    unregister();
  }
});

test("focusTerminal is best-effort for missing or failing bridges", () => {
  assert.equal(focusTerminal("missing-focus-test-session"), false);

  const unregister = registerScriptBridge("failing-focus-test-session", {
    focus() {
      throw new Error("disposed terminal");
    },
  });

  try {
    assert.equal(focusTerminal("failing-focus-test-session"), false);
  } finally {
    unregister();
  }
});

function createFocusHarness(t) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const foreground = ref(false);
  const connected = ref(false);
  const searchOpen = ref(false);
  const body = {};
  const doc = { body, activeElement: body };
  const textarea = { isConnected: false, ownerDocument: doc, getClientRects: () => [1] };
  const terminal = {
    textarea,
    focus: () => {
      doc.activeElement = textarea;
    },
  };
  const focus = scope.run(() =>
    useTerminalFocus({
      getTerminal: () => terminal,
      isForeground: () => foreground.value,
      isConnected: () => connected.value,
      searchOpen,
    }),
  );
  return { foreground, connected, searchOpen, doc, textarea, focus };
}

test("缓存工作区内新建终端，挂回页面后才聚焦，后台连接成功不抢焦点", async (t) => {
  const { foreground, connected, doc, textarea, focus } = createFocusHarness(t);
  focus();
  assert.equal(doc.activeElement, doc.body);
  foreground.value = true;
  textarea.isConnected = true;
  await nextTick();
  assert.equal(doc.activeElement, textarea);
  foreground.value = false;
  doc.activeElement = doc.body;
  connected.value = true;
  await nextTick();
  focus();
  assert.equal(doc.activeElement, doc.body);
});

test("连接完成只恢复丢失的焦点，保留搜索框和侧栏的输入", async (t) => {
  const { foreground, connected, searchOpen, doc, textarea, focus } = createFocusHarness(t);
  textarea.isConnected = true;
  const field = { closest: (selector) => selector.includes("input") };
  doc.activeElement = field;
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, field);
  connected.value = true;
  await nextTick();
  assert.equal(doc.activeElement, field);
  connected.value = false;
  await nextTick();
  doc.activeElement = doc.body;
  searchOpen.value = true;
  focus();
  assert.equal(doc.activeElement, doc.body);
  searchOpen.value = false;
  connected.value = true;
  await nextTick();
  assert.equal(doc.activeElement, textarea);
});

test("等待最后一层弹窗关闭再恢复当前终端", async (t) => {
  const { foreground, doc, textarea } = createFocusHarness(t);
  const parent = Symbol();
  const child = Symbol();
  t.after(() => {
    modalStack.remove(child, false);
    modalStack.remove(parent, false);
  });
  modalStack.push(parent);
  modalStack.push(child);
  textarea.isConnected = true;
  foreground.value = true;
  await nextTick();
  modalStack.remove(child);
  await nextTick();
  assert.equal(doc.activeElement, doc.body);
  modalStack.remove(parent);
  await nextTick();
  assert.equal(doc.activeElement, textarea);
});
