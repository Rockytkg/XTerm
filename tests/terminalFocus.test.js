import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref, watch } from "vue";
import { releaseSessionFocus, releaseTerminalFocus } from "../src/utils/focusGuards.js";
import { modalStack } from "../src/composables/modalStack.js";
import { useTerminalFocus } from "../src/composables/useTerminalFocus.js";
import { focusTerminal, registerScriptBridge } from "../src/services/scripting/bridges.js";

test("focusTerminal delegates focus to the registered terminal bridge", (t) => {
  const focus = t.mock.fn();
  const unregister = registerScriptBridge("focus-test-session", { focus });
  t.after(unregister);
  assert.equal(focusTerminal("focus-test-session"), true);
  assert.equal(focus.mock.callCount(), 1);
});

test("focusTerminal is best-effort for missing or failing bridges", (t) => {
  assert.equal(focusTerminal("missing-focus-test-session"), false);

  const unregister = registerScriptBridge("failing-focus-test-session", {
    focus() {
      throw new Error("disposed terminal");
    },
  });

  t.after(unregister);
  assert.equal(focusTerminal("failing-focus-test-session"), false);
});

const frames = new Set();

test.beforeEach(() => {
  globalThis.requestAnimationFrame = (callback) => {
    frames.add(callback);
    return callback;
  };
  globalThis.cancelAnimationFrame = (callback) => frames.delete(callback);
});

test.afterEach(() => {
  frames.clear();
  delete globalThis.requestAnimationFrame;
  delete globalThis.cancelAnimationFrame;
});

async function flushActivation() {
  await nextTick();
  for (const callback of [...frames]) {
    frames.delete(callback);
    callback();
  }
}

function createFocusHarness(t, active = false) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const foreground = ref(active);
  const connected = ref(false);
  const searchOpen = ref(false);
  const body = {};
  const doc = { body, activeElement: body, defaultView: new EventTarget(), hasFocus: () => true };
  const textarea = {
    isConnected: false,
    ownerDocument: doc,
    getClientRects: () => [1],
    closest: () => null,
  };
  const events = [];
  let focused = false;
  const terminal = {
    textarea,
    element: { classList: { contains: (name) => name === "focus" && focused } },
    blur: () => {
      events.push("blur");
      focused = false;
      doc.activeElement = body;
    },
    focus: () => {
      focused = true;
      events.push("focus");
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
  return { scope, foreground, connected, searchOpen, doc, textarea, focus, events };
}

test("缓存工作区内新建终端，挂回页面后才聚焦，后台连接成功不抢焦点", async (t) => {
  const { foreground, connected, doc, textarea, focus } = createFocusHarness(t);
  focus();
  assert.equal(doc.activeElement, doc.body);
  foreground.value = true;
  textarea.isConnected = true;
  await flushActivation();
  assert.equal(doc.activeElement, textarea);
  foreground.value = false;
  doc.activeElement = doc.body;
  connected.value = true;
  await nextTick();
  focus();
  assert.equal(doc.activeElement, doc.body);
});

test("切换标签等待 v-show 更新并在聚焦前复核前台状态", async (t) => {
  const { foreground, doc, textarea } = createFocusHarness(t);
  textarea.isConnected = true;
  let visible = false;
  textarea.getClientRects = () => (visible ? [1] : []);
  const stop = watch(
    foreground,
    (value) => {
      visible = value;
    },
    { flush: "post" },
  );
  t.after(stop);
  foreground.value = true;
  await flushActivation();
  assert.equal(doc.activeElement, textarea);

  foreground.value = false;
  await nextTick();
  doc.activeElement = doc.body;
  foreground.value = true;
  await nextTick();
  foreground.value = false;
  await flushActivation();
  assert.equal(doc.activeElement, doc.body);
});

test("切换标签时，即使旧终端的隐藏输入框仍持有焦点，也能直接输入", async (t) => {
  const { foreground, doc, textarea } = createFocusHarness(t);
  doc.activeElement = {
    closest: (selector) => selector.includes("textarea"),
    getClientRects: () => [],
  };
  textarea.isConnected = true;
  foreground.value = true;
  await flushActivation();
  assert.equal(doc.activeElement, textarea);
});

test("连接完成只恢复丢失的焦点，保留搜索框和侧栏的输入", async (t) => {
  const { foreground, connected, searchOpen, doc, textarea, focus } = createFocusHarness(t);
  textarea.isConnected = true;
  const field = { closest: (selector) => selector.includes("input"), getClientRects: () => [1] };
  doc.activeElement = field;
  foreground.value = true;
  await flushActivation();
  assert.equal(doc.activeElement, field);
  connected.value = true;
  await flushActivation();
  assert.equal(doc.activeElement, field);
  connected.value = false;
  await nextTick();
  doc.activeElement = doc.body;
  searchOpen.value = true;
  focus();
  assert.equal(doc.activeElement, doc.body);
  searchOpen.value = false;
  connected.value = true;
  await flushActivation();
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
  await flushActivation();
  assert.equal(doc.activeElement, doc.body);
  modalStack.remove(parent);
  await flushActivation();
  assert.equal(doc.activeElement, textarea);
});

test("切换终端后只聚焦一次，重复请求和连接完成不干扰已有输入法焦点", async (t) => {
  const { foreground, textarea, focus, connected, events } = createFocusHarness(t);
  textarea.isConnected = true;
  foreground.value = true;
  await flushActivation();
  focus();
  connected.value = true;
  await flushActivation();
  assert.deepEqual(events, ["focus"]);
});

test("等待显示期间卸载的终端不再聚焦", async (t) => {
  const { foreground, textarea, events } = createFocusHarness(t);
  textarea.isConnected = true;
  foreground.value = true;
  await nextTick();
  textarea.isConnected = false;
  await flushActivation();
  assert.deepEqual(events, []);
});

test("首次挂载与切换会话共用显示后的聚焦路径", async (t) => {
  const { textarea, events } = createFocusHarness(t, true);
  textarea.isConnected = true;
  assert.deepEqual(events, []);
  await flushActivation();
  assert.deepEqual(events, ["focus"]);
});

test("窗口未激活时合并挂起的请求，返回时不覆盖已恢复的侧栏焦点", async (t) => {
  const { doc, textarea, focus, events } = createFocusHarness(t, true);
  textarea.isConnected = true;
  doc.hasFocus = () => false;
  await flushActivation();
  focus();
  assert.deepEqual(events, []);
  doc.hasFocus = () => true;
  doc.defaultView.dispatchEvent(new Event("focus"));
  doc.activeElement = { closest: () => null, getClientRects: () => [1] };
  await flushActivation();
  assert.deepEqual(events, []);
  doc.activeElement = doc.body;
  doc.defaultView.dispatchEvent(new Event("focus"));
  await flushActivation();
  assert.deepEqual(events, []);
});

test("窗口恢复只执行一次有效请求，卸载后取消未完成的聚焦", async (t) => {
  for (const stop of [false, true]) {
    const { scope, doc, textarea, events } = createFocusHarness(t, true);
    textarea.isConnected = true;
    doc.hasFocus = () => false;
    await flushActivation();
    doc.hasFocus = () => true;
    doc.defaultView.dispatchEvent(new Event("focus"));
    if (stop) scope.stop();
    await flushActivation();
    assert.deepEqual(events, stop ? [] : ["focus"]);
  }
});

test("点击标签栏空白、标题栏或分隔条释放终端，终端内选区和右键不受影响", (t) => {
  const screen = {};
  const mount = { contains: (target) => target === screen };
  const input = {
    closest: (selector) => (selector === ".terminal-mount" ? mount : null),
    blur: t.mock.fn(),
  };
  const ownerDocument = { activeElement: input };
  const currentTarget = { ownerDocument };
  const press = (target, button = 0) => releaseTerminalFocus({ currentTarget, target, button });

  press(screen);
  press({}, 1);
  press({}, 2);
  assert.equal(input.blur.mock.callCount(), 0);
  for (const area of ["horizontal", "shell-titlebar", "splitter"]) press({ area });
  assert.equal(input.blur.mock.callCount(), 3);

  const field = { closest: () => null, blur: t.mock.fn() };
  ownerDocument.activeElement = field;
  press({});
  assert.equal(field.blur.mock.callCount(), 0);
});

test("窗口未激活时保留的 activeElement 不代表 xterm 已恢复输入焦点", async (t) => {
  const { doc, textarea, events, focus } = createFocusHarness(t, true);
  textarea.isConnected = true;
  doc.activeElement = textarea;
  doc.hasFocus = () => false;
  await flushActivation();
  assert.deepEqual(events, []);
  doc.hasFocus = () => true;
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.deepEqual(events, []);
  await flushActivation();
  focus();
  assert.deepEqual(events, ["blur", "focus"]);
});

test("首帧前打开搜索框时取消自动聚焦", async (t) => {
  const { textarea, searchOpen, events } = createFocusHarness(t, true);
  textarea.isConnected = true;
  await nextTick();
  assert.deepEqual(events, []);
  searchOpen.value = true;
  await flushActivation();
  assert.deepEqual(events, []);
});

test("切回应用时仅恢复离开前持有焦点的终端", async (t) => {
  const { doc, textarea, events } = createFocusHarness(t, true);
  textarea.isConnected = true;
  await flushActivation();
  for (const active of [doc.body, textarea]) {
    doc.activeElement = active;
    doc.defaultView.dispatchEvent(new Event("blur"));
    doc.activeElement = doc.body;
    doc.defaultView.dispatchEvent(new Event("focus"));
    await flushActivation();
    assert.equal(doc.activeElement, active);
  }
  assert.deepEqual(events, ["focus", "focus"]);
});

test("焦点标记失同步时不以 blur 清除组合中的文本", async (t) => {
  const { doc, textarea, events, focus } = createFocusHarness(t, true);
  textarea.isConnected = true;
  doc.activeElement = textarea;
  textarea.parentElement = {
    querySelector: (selector) => selector === ".composition-view.active",
  };
  await flushActivation();
  assert.deepEqual(events, []);
  textarea.parentElement.querySelector = () => null;
  focus();
  assert.deepEqual(events, ["blur", "focus"]);
});

test("点击标签不提前打断输入，只有离开的会话释放焦点", (t) => {
  const mount = { dataset: { sessionId: "a" }, contains: () => false };
  const input = { closest: () => mount, blur: t.mock.fn() };
  const previous = globalThis.document;
  globalThis.document = { activeElement: input };
  t.after(() => {
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  });
  releaseTerminalFocus({
    button: 0,
    currentTarget: { ownerDocument: document },
    target: { closest: (selector) => selector === ".workspace-session-tab-item" },
  });
  releaseSessionFocus("b");
  assert.equal(input.blur.mock.callCount(), 0);
  releaseSessionFocus("a");
  assert.equal(input.blur.mock.callCount(), 1);
});
