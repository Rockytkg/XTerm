import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { createSessionFocusCoordinator } from "../src/services/sessionFocusCoordinator.ts";
import type {
  SessionFocusElement,
  SessionInputSurfaceSpec,
} from "../src/services/sessionFocusCoordinator.ts";

function makeDoc() {
  const listeners = new Map<string, Set<(event: { target: unknown }) => void>>();
  const doc = {
    body: {} as unknown,
    documentElement: {} as unknown,
    activeElement: null as unknown,
    hasFocus: () => true,
    addEventListener(
      type: string,
      fn: (e: { target: unknown }) => void,
      o?: { signal?: AbortSignal },
    ) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
      o?.signal?.addEventListener("abort", () => set.delete(fn), { once: true });
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    emit: (type: string, target: unknown = null) =>
      listeners.get(type)?.forEach((fn) => fn({ target })),
  };
  doc.activeElement = doc.body;
  return doc;
}

type FakeDoc = ReturnType<typeof makeDoc>;

function makeTarget(doc: FakeDoc) {
  const el = {
    isConnected: true,
    focusCalls: 0,
    blurCalls: 0,
    visible: true,
    ownerDocument: doc as unknown as Document,
    contains: (node: unknown) => node === el,
    getClientRects: () => [1],
    focus() {
      el.focusCalls += 1;
      doc.activeElement = el;
      doc.emit("focusin", el);
    },
    blur() {
      el.blurCalls += 1;
      if (doc.activeElement === el) doc.activeElement = doc.body;
    },
  };
  return el;
}

function makeHarness(t: TestContext) {
  const doc = makeDoc();
  const win = new EventTarget();
  let nativeHandler: ((focused: boolean) => void) | null = null;
  let intersectCallback:
    ((records: { target: Element; isIntersecting: boolean }[]) => void) | null = null;
  const observed = new Set<Element>();
  const stats = { nativeDisposed: 0, observerDisconnected: 0 };
  const coordinator = createSessionFocusCoordinator({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    subscribeNativeFocus(onChange) {
      nativeHandler = onChange;
      return () => void (stats.nativeDisposed += 1);
    },
    createVisibilityObserver(onIntersect) {
      intersectCallback = onIntersect;
      return {
        observe: (target) => void observed.add(target),
        unobserve: (target) => void observed.delete(target),
        disconnect: () => {
          observed.clear();
          stats.observerDisconnected += 1;
        },
      };
    },
  });
  t.after(() => coordinator.dispose());
  function addSurface(
    initial: Record<string, boolean> = {},
    overrides: Partial<SessionInputSurfaceSpec> = {},
  ) {
    const input = makeTarget(doc);
    const state = { foreground: true, connected: true, blocked: false, modal: false, ...initial };
    const handle = coordinator.register({
      sessionId: () => "s1",
      getElement: () => input,
      isForeground: () => state.foreground,
      isConnected: () => state.connected,
      isBlocked: () => state.blocked,
      isModalOpen: () => state.modal,
      isVisible: (el) => (el as unknown as { visible: boolean }).visible,
      ...overrides,
    });
    t.after(() => handle.unregister());
    return { input, state, handle };
  }
  return {
    coordinator,
    doc,
    addSurface,
    stats,
    nativeFocus: (focused: boolean) => nativeHandler!(focused),
    observed,
    emitIntersect: (target: Element) => intersectCallback?.([{ target, isIntersecting: true }]),
    emitWin: (type: "blur" | "focus") => win.dispatchEvent(new Event(type)),
    refocus: async () => {
      win.dispatchEvent(new Event("blur"));
      win.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    },
  };
}

test("注册表按 sessionId 与前台寻址、后注册优先，注销幂等且末个注销释放全局监听", (t) => {
  const h = makeHarness(t);
  const first = h.addSurface({ foreground: false }, { sessionId: () => "dup" });
  const second = h.addSurface({}, { sessionId: () => "dup" });
  assert.equal(h.coordinator.focusSessionInputSurface("dup"), true);
  assert.deepEqual([second.input.focusCalls, first.input.focusCalls], [1, 0]);
  assert.equal(h.coordinator.focusForegroundSessionInput({ force: false }), true);
  first.handle.unregister();
  first.handle.unregister();
  assert.equal(h.coordinator.focusSessionInputSurface("dup"), true);
  second.handle.unregister();
  assert.equal(h.coordinator.focusSessionInputSurface("dup"), false);
  assert.deepEqual([h.doc.listenerCount("focusin"), h.stats.nativeDisposed], [0, 1]);
});

test("进前台强聚焦覆盖按钮、切后台释放焦点，连接建立仅弱恢复；模态/阻塞层不交付意图", (t) => {
  const h = makeHarness(t);
  const { input, state, handle } = h.addSurface({ foreground: false });
  handle.sync();
  assert.equal(input.focusCalls, 0);
  const button = makeTarget(h.doc);
  h.doc.activeElement = button;
  state.foreground = true;
  handle.sync();
  assert.equal(h.doc.activeElement, input);
  state.foreground = false;
  handle.sync();
  assert.deepEqual([input.blurCalls, h.doc.activeElement], [1, h.doc.body]);
  let connected = false;
  const weak = h.addSurface({ connected: false }, { isConnected: () => connected });
  weak.handle.sync();
  weak.input.focusCalls = 0;
  h.doc.activeElement = button;
  connected = true;
  weak.handle.sync();
  assert.equal(weak.input.focusCalls, 0);
  connected = false;
  weak.handle.sync();
  h.doc.activeElement = h.doc.body;
  connected = true;
  weak.handle.sync();
  assert.equal(h.doc.activeElement, weak.input);
  const modal = h.addSurface({ modal: true });
  modal.handle.sync();
  modal.state.modal = false;
  modal.handle.sync();
  const blocked = h.addSurface({ foreground: false, blocked: true });
  blocked.handle.sync();
  blocked.state.foreground = true;
  blocked.handle.sync();
  assert.deepEqual([modal.input.focusCalls, blocked.input.focusCalls], [0, 0]);
});

test("WebKit 元素 blur 先于 window blur 清空 activeElement 时回焦仍恢复，原生与 DOM 信号幂等且 hasFocus 未就绪不强交", async (t) => {
  const h = makeHarness(t);
  const { input, handle } = h.addSurface();
  handle.sync();
  let windowHasFocus = true;
  h.doc.hasFocus = () => windowHasFocus;
  windowHasFocus = false;
  h.doc.activeElement = h.doc.body;
  h.emitWin("blur");
  h.nativeFocus(false);
  h.emitWin("focus");
  await Promise.resolve();
  assert.equal(h.doc.activeElement, h.doc.body);
  windowHasFocus = true;
  h.nativeFocus(true);
  await Promise.resolve();
  await h.refocus();
  assert.deepEqual([h.doc.activeElement, input.focusCalls], [input, 2]);
});

test("用户点向外部或改聚焦其它控件后放弃窗口回焦恢复，而 focusin 到 body 不视为改选", async (t) => {
  const h = makeHarness(t);
  const { input, handle } = h.addSurface();
  handle.sync();
  h.doc.emit("focusin", h.doc.body);
  h.doc.activeElement = h.doc.body;
  await h.refocus();
  assert.equal(h.doc.activeElement, input);
  h.doc.emit("pointerdown", { outside: true });
  const button = makeTarget(h.doc);
  h.doc.activeElement = button;
  await h.refocus();
  assert.equal(h.doc.activeElement, button);
});

test("元素晚就绪保留强聚焦意图待交付；自定义 isFocused 未确认保持 pending 至 focusin 结清", (t) => {
  const h = makeHarness(t);
  let current: SessionFocusElement | null = null;
  const late = h.coordinator.register({
    getElement: () => current,
    isForeground: () => true,
    isVisible: (el) => (el as unknown as { visible: boolean }).visible,
  });
  late.sync();
  const input = makeTarget(h.doc);
  current = input;
  late.sync();
  assert.deepEqual([h.doc.activeElement, input.focusCalls], [input, 1]);
  const secondInput = makeTarget(h.doc);
  let xtermFocused = false;
  const handle = h.coordinator.register({
    getElement: () => secondInput,
    isForeground: () => true,
    isFocused: () => xtermFocused,
  });
  handle.sync();
  xtermFocused = true;
  h.doc.emit("focusin", secondInput);
  handle.sync();
  assert.equal(secondInput.focusCalls, 1);
});

test("进前台时 v-show 尚未移除 display:none，保持强意图并由可见性观察器在显示后交付", (t) => {
  const h = makeHarness(t);
  const surface = h.addSurface({ foreground: false });
  surface.handle.sync();

  // v-show 的 updated 钩子在 post watch 之后才把元素设为可见，模拟首次交付时不可见。
  (surface.input as unknown as { visible: boolean }).visible = false;
  surface.state.foreground = true;
  surface.handle.sync();
  assert.equal(surface.input.focusCalls, 0);
  assert.equal(h.observed.size, 1);

  // 元素变为可见后不再有任何响应式 sync 或 focusin 触发，只能由可见性观察器送达。
  (surface.input as unknown as { visible: boolean }).visible = true;
  h.emitIntersect(surface.input as unknown as Element);
  assert.equal(h.doc.activeElement, surface.input);
  assert.equal(h.observed.size, 0);

  // 弱聚焦不降级未交付的强意图；元素转可见时仍可覆盖导航按钮。
  const next = h.addSurface({ foreground: false });
  next.handle.sync();
  (next.input as unknown as { visible: boolean }).visible = false;
  next.state.foreground = true;
  next.handle.sync();
  next.handle.focus({ force: false });
  const button = makeTarget(h.doc);
  h.doc.activeElement = button;
  (next.input as unknown as { visible: boolean }).visible = true;
  h.emitIntersect(next.input as unknown as Element);
  assert.equal(h.doc.activeElement, next.input);
});

test("显式会话意图可在 isForeground 提交前同步发起并由微任务交付；单意图槽新会话覆盖旧会话", async (t) => {
  const h = makeHarness(t);
  const first = h.addSurface({ foreground: true }, { sessionId: () => "s1" });
  const second = h.addSurface({ foreground: false }, { sessionId: () => "s2" });
  first.handle.sync();
  second.handle.sync();

  // 模拟调用方先 selectConnection("s2") 再同步 focusSessionInputSurface("s2")：此刻 props.foreground 尚未翻转。
  assert.equal(h.coordinator.focusSessionInputSurface("s2"), false);
  second.state.foreground = true;
  second.handle.sync();
  await Promise.resolve();
  assert.equal(h.doc.activeElement, second.input);

  // 对 s1、s2 连续发出两次意图（元素均暂不可见），单意图槽只保留最后的 s2，s1 即便随后变可见也不交付。
  (first.input as unknown as { visible: boolean }).visible = false;
  (second.input as unknown as { visible: boolean }).visible = false;
  first.state.foreground = false;
  first.handle.sync();
  h.coordinator.focusSessionInputSurface("s1");
  h.coordinator.focusSessionInputSurface("s2");
  second.state.foreground = true;
  (first.input as unknown as { visible: boolean }).visible = true;
  (second.input as unknown as { visible: boolean }).visible = true;
  second.handle.sync();
  assert.equal(h.doc.activeElement, second.input);
  assert.equal(first.input.focusCalls, 1);
});
