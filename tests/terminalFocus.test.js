import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { releaseSessionFocus, releaseTerminalFocus } from "../src/utils/focusGuards.js";
import { modalStack } from "../src/composables/modalStack.js";
import { useTerminalFocus } from "../src/composables/useTerminalFocus.js";

async function flushActivation() {
  await nextTick();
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
  const terminal = {
    textarea,
    focus: () => {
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

test("切到后台后终端不再抢占焦点", async (t) => {
  const { foreground, doc, textarea } = createFocusHarness(t);
  textarea.isConnected = true;
  textarea.getClientRects = () => (foreground.value ? [1] : []);
  foreground.value = true;
  await flushActivation();
  assert.equal(doc.activeElement, textarea);

  foreground.value = false;
  await nextTick();
  doc.activeElement = doc.body;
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

test("会话焦点策略不参与弹窗关闭回焦（由 modalFocusManager 单点负责）", async (t) => {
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
  assert.equal(doc.activeElement, doc.body);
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

test("未连接或非前台的终端显式聚焦请求不执行", async (t) => {
  const { foreground, textarea, events, focus } = createFocusHarness(t, true);
  await nextTick();
  assert.equal(focus(), false);
  textarea.isConnected = true;
  foreground.value = false;
  await nextTick();
  assert.equal(focus(), false);
  assert.deepEqual(events, []);
});

test("首挂载后连接建立时恢复前台终端焦点", async (t) => {
  const { textarea, events, connected } = createFocusHarness(t, true);
  textarea.isConnected = true;
  assert.deepEqual(events, []);
  connected.value = true;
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
  // 浏览器在派发 window focus 前已恢复原有 activeElement。
  doc.activeElement = { closest: () => null, getClientRects: () => [1] };
  doc.defaultView.dispatchEvent(new Event("focus"));
  await flushActivation();
  assert.deepEqual(events, []);
  doc.activeElement = doc.body;
  doc.defaultView.dispatchEvent(new Event("focus"));
  await flushActivation();
  assert.deepEqual(events, []);
});

test("窗口恢复只执行一次有效请求，卸载后取消未完成的聚焦", async (t) => {
  for (const stop of [false, true]) {
    const { scope, doc, textarea, events, focus } = createFocusHarness(t, true);
    textarea.isConnected = true;
    doc.hasFocus = () => false;
    await flushActivation();
    focus();
    doc.hasFocus = () => true;
    if (stop) scope.stop();
    doc.defaultView.dispatchEvent(new Event("focus"));
    await flushActivation();
    assert.deepEqual(events, stop ? [] : ["focus"]);
  }
});

test("点击标签栏空白、标题栏或分隔条释放终端，终端内选区和右键不受影响", (t) => {
  const screen = {};
  const mount = { contains: (target) => target === screen };
  const input = {
    closest: (selector) => (selector.includes(".terminal-mount") ? mount : null),
    blur: t.mock.fn(),
  };
  const ownerDocument = { activeElement: input };
  const currentTarget = { ownerDocument };
  const press = (target, button = 0, defaultPrevented = false) =>
    releaseTerminalFocus({ currentTarget, target, button, defaultPrevented });

  press(screen);
  press({}, 1);
  press({}, 2);
  press({ area: "button" }, 0, true);
  assert.equal(input.blur.mock.callCount(), 0);
  for (const area of ["horizontal", "shell-titlebar", "splitter"]) press({ area });
  assert.equal(input.blur.mock.callCount(), 3);

  const field = { closest: () => null, blur: t.mock.fn() };
  ownerDocument.activeElement = field;
  press({});
  assert.equal(field.blur.mock.callCount(), 0);
});

test("窗口恢复时保留已聚焦的终端输入框", async (t) => {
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
  assert.deepEqual(events, []);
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
  assert.deepEqual(events, ["focus"]);
});

test("点击标签不提前打断输入，只有离开的会话释放焦点", (t) => {
  const mount = { dataset: { sessionId: "a" }, contains: () => false };
  const input = {
    closest: (sel) => (sel.includes(".terminal-mount") ? mount : null),
    blur: t.mock.fn(),
  };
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
