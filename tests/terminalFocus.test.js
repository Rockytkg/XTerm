import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { releaseTerminalFocus } from "../src/utils/focusGuards.js";
import { modalStack } from "../src/composables/modalStack.js";
import { useSessionInputFocus } from "../src/composables/useSessionInputFocus.js";

function createFocusHarness(t, active = false) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const foreground = ref(active);
  const connected = ref(false);
  const searchOpen = ref(false);
  const body = { isBody: true };
  const events = [];
  let windowFocused = true;
  const doc = {
    body,
    activeElement: body,
    defaultView: new EventTarget(),
    hasFocus: () => windowFocused,
  };
  const input = {
    isConnected: false,
    visible: true,
    ownerDocument: doc,
    getClientRects: () => (input.visible ? [1] : []),
    closest: () => null,
    contains: (node) => node === input,
    focus: () => {
      events.push("focus");
      doc.activeElement = input;
    },
    blur: () => {
      if (doc.activeElement === input) doc.activeElement = body;
    },
  };
  const focus = scope.run(() =>
    useSessionInputFocus({
      getElement: () => input,
      isForeground: () => foreground.value,
      isConnected: () => connected.value,
      isBlocked: () => !!searchOpen.value,
    }),
  );
  return {
    scope,
    foreground,
    connected,
    searchOpen,
    doc,
    input,
    focus,
    events,
    setWindowFocused: (value) => {
      windowFocused = value;
    },
  };
}

test("输入面进入前台后自动聚焦，切后台松开自身焦点", async (t) => {
  const { foreground, doc, input } = createFocusHarness(t, false);
  await nextTick();
  assert.equal(doc.activeElement, doc.body);

  input.isConnected = true;
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, input);

  foreground.value = false;
  await nextTick();
  assert.equal(doc.activeElement, doc.body);
});

test("进入前台覆盖触发按钮焦点，前台内连接建立保留可见控件焦点", async (t) => {
  const { foreground, doc, input, connected } = createFocusHarness(t, false);
  input.isConnected = true;
  const navButton = { focus() {}, closest: () => null, getClientRects: () => [1] };

  doc.activeElement = navButton;
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, input);

  foreground.value = false;
  await nextTick();
  doc.activeElement = navButton;
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, input);

  doc.activeElement = navButton;
  connected.value = true;
  await nextTick();
  assert.equal(doc.activeElement, navButton);
});

test("弱恢复保留可见控件焦点，显式聚焦默认覆盖焦点且不重复 focus", async (t) => {
  const { foreground, doc, input, focus, events } = createFocusHarness(t, false);
  input.isConnected = true;
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, input);

  const field = { focus() {}, closest: () => null, getClientRects: () => [1] };
  doc.activeElement = field;
  focus({ force: false });
  assert.equal(doc.activeElement, field);

  focus();
  focus({ force: false });
  assert.equal(doc.activeElement, input);
  assert.deepEqual(events, ["focus", "focus"]);
});

test("隐藏焦点元素可被弱恢复替换，搜索框阻止显式聚焦", async (t) => {
  const { foreground, doc, input, searchOpen, focus } = createFocusHarness(t, false);
  input.isConnected = true;
  doc.activeElement = { getClientRects: () => [], closest: () => null };
  foreground.value = true;
  await nextTick();
  assert.equal(doc.activeElement, input);

  searchOpen.value = true;
  assert.equal(focus(), false);

  doc.activeElement = doc.body;
  searchOpen.value = false;
  await nextTick();
  assert.equal(doc.activeElement, doc.body);
});

test("弹窗栈非空时不自动聚焦", async (t) => {
  const modal = Symbol();
  modalStack.push(modal);
  t.after(() => modalStack.remove(modal, false));
  const { doc, events } = createFocusHarness(t, true);
  await nextTick();
  assert.deepEqual(events, []);
  assert.equal(doc.activeElement, doc.body);
});

test("窗口失焦期间挂起请求，窗口恢复时只弱恢复一次且不覆盖浏览器已恢复焦点", async (t) => {
  const { doc, input, focus, events, setWindowFocused } = createFocusHarness(t, true);
  input.isConnected = true;
  setWindowFocused(false);
  focus();
  assert.deepEqual(events, []);

  setWindowFocused(true);
  doc.activeElement = input;
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.deepEqual(events, []);

  setWindowFocused(false);
  doc.defaultView.dispatchEvent(new Event("blur"));
  doc.activeElement = doc.body;
  setWindowFocused(true);
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.deepEqual(events, ["focus"]);

  setWindowFocused(false);
  doc.defaultView.dispatchEvent(new Event("blur"));
  setWindowFocused(true);
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.deepEqual(events, ["focus"]);
});

test("卸载后窗口恢复监听已移除", async (t) => {
  const { scope, doc, focus, events, setWindowFocused } = createFocusHarness(t, true);
  setWindowFocused(false);
  focus();
  scope.stop();
  setWindowFocused(true);
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.deepEqual(events, []);
});

test("点击标签栏空白、标题栏或分隔条释放终端，标签与右键不释放", (t) => {
  const screen = {};
  const mount = { contains: (target) => target === screen };
  const input = {
    closest: (selector) => (selector.includes("data-session-input") ? mount : null),
    blur: t.mock.fn(),
  };
  const ownerDocument = { activeElement: input };
  const currentTarget = { ownerDocument };
  const press = (target, button = 0, defaultPrevented = false) =>
    releaseTerminalFocus({ currentTarget, target, button, defaultPrevented });

  press({ closest: (s) => (s.includes("tab-item") ? {} : null) });
  press({}, 1);
  press({}, 2);
  press({}, 0, true);
  assert.equal(input.blur.mock.callCount(), 0);

  for (const area of ["horizontal", "shell-titlebar", "splitter"])
    press({ area, closest: () => null });
  assert.equal(input.blur.mock.callCount(), 3);

  ownerDocument.activeElement = { closest: () => null, blur: t.mock.fn() };
  press({});
  assert.equal(ownerDocument.activeElement.blur.mock.callCount(), 0);
});
