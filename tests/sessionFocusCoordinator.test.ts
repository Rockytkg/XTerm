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
    body: { isBody: true } as unknown,
    documentElement: { isHtml: true } as unknown,
    activeElement: null as unknown,
    hasFocus: () => true,
    addEventListener(
      type: string,
      fn: (event: { target: unknown }) => void,
      options?: { signal?: AbortSignal },
    ) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
      options?.signal?.addEventListener("abort", () => set.delete(fn), { once: true });
    },
    removeEventListener(type: string, fn: (event: { target: unknown }) => void) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    emit(type: string, target: unknown = null) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ target });
    },
  };
  doc.activeElement = doc.body;
  return doc;
}

type FakeDoc = ReturnType<typeof makeDoc>;

function makeControl(doc: FakeDoc) {
  const control: Record<string, unknown> = {
    isConnected: true,
    focus() {
      doc.activeElement = control;
      doc.emit("focusin", control);
    },
    closest: () => null,
    getClientRects: () => [1],
    matches: () => false,
  };
  return control;
}

function makeInput(doc: FakeDoc) {
  const input: SessionFocusElement & {
    focusCalls: number;
    blurCalls: number;
    visible: boolean;
  } = {
    focusCalls: 0,
    blurCalls: 0,
    visible: true,
    ownerDocument: doc as unknown as Document,
    contains: (node: unknown) => node === input,
    focus() {
      input.focusCalls += 1;
      doc.activeElement = input;
      doc.emit("focusin", input);
    },
    blur() {
      input.blurCalls += 1;
      if (doc.activeElement === input) doc.activeElement = doc.body;
    },
  };
  return input;
}

function makeHarness(t: TestContext) {
  const doc = makeDoc();
  const win = new EventTarget();
  let nativeHandler: ((focused: boolean) => void) | null = null;
  const stats = { nativeDisposed: 0 };
  const coordinator = createSessionFocusCoordinator({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    subscribeNativeFocus(onChange) {
      nativeHandler = onChange;
      return () => {
        stats.nativeDisposed += 1;
      };
    },
  });
  t.after(() => coordinator.dispose());

  function addSurface(
    initial: Partial<{
      foreground: boolean;
      connected: boolean;
      blocked: boolean;
      modal: boolean;
    }> = {},
    overrides: Partial<SessionInputSurfaceSpec> = {},
  ) {
    const input = makeInput(doc);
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
    return { input, state, handle };
  }

  return {
    coordinator,
    doc,
    addSurface,
    stats,
    emitWin: (type: "blur" | "focus") => win.dispatchEvent(new Event(type)),
    nativeFocus: (focused: boolean) => nativeHandler!(focused),
    flush: () => Promise.resolve(),
  };
}

test("注册表按 sessionId 与前台寻址、后注册优先，注销幂等且末个注销释放全局监听", (t) => {
  const h = makeHarness(t);
  const first = h.addSurface({ foreground: false }, { sessionId: () => "dup" });
  const second = h.addSurface({}, { sessionId: () => "dup" });

  assert.equal(h.coordinator.focusSessionInputSurface("dup"), true);
  assert.equal(second.input.focusCalls, 1);
  assert.equal(first.input.focusCalls, 0);
  assert.equal(h.coordinator.focusForegroundSessionInput({ force: false }), true);

  first.handle.unregister();
  first.handle.unregister();
  assert.equal(h.coordinator.focusSessionInputSurface("dup"), true);
  second.handle.unregister();
  assert.equal(h.coordinator.focusSessionInputSurface("dup"), false);
  assert.equal(h.doc.listenerCount("focusin"), 0);
  assert.equal(h.stats.nativeDisposed, 1);
});

test("进入前台强聚焦覆盖导航按钮，后台释放自身焦点；已在前台的连接建立仅弱恢复", (t) => {
  const h = makeHarness(t);
  const { input, state, handle } = h.addSurface({ foreground: false });
  handle.sync();
  assert.equal(input.focusCalls, 0);

  const button = makeControl(h.doc);
  h.doc.activeElement = button;
  state.foreground = true;
  handle.sync();
  assert.equal(h.doc.activeElement, input);
  assert.equal(input.focusCalls, 1);

  state.foreground = false;
  handle.sync();
  assert.equal(input.blurCalls, 1);
  assert.equal(h.doc.activeElement, h.doc.body);

  // 连接建立上升沿：其它可见按钮持焦时不抢，body 持焦时恢复。
  let connected = false;
  const weakView = h.addSurface({ connected: false }, { isConnected: () => connected });
  weakView.handle.sync();
  weakView.input.focusCalls = 0;

  h.doc.activeElement = button;
  connected = true;
  weakView.handle.sync();
  assert.equal(weakView.input.focusCalls, 0);
  assert.equal(h.doc.activeElement, button);

  h.doc.activeElement = h.doc.body;
  connected = false;
  weakView.handle.sync();
  weakView.input.focusCalls = 0;
  h.doc.activeElement = h.doc.body;
  connected = true;
  weakView.handle.sync();
  assert.equal(h.doc.activeElement, weakView.input);
});

test("元素 blur 先清空 activeElement 再 window blur 时窗口回焦仍恢复，原生与 DOM 重复信号幂等", async (t) => {
  const h = makeHarness(t);
  const { input, handle } = h.addSurface();
  handle.sync();
  assert.equal(h.doc.activeElement, input);

  let windowHasFocus = true;
  h.doc.hasFocus = () => windowHasFocus;
  windowHasFocus = false;
  h.doc.activeElement = h.doc.body; // WebKit 先元素 blur 清空 activeElement
  h.emitWin("blur");
  h.nativeFocus(false);
  h.emitWin("focus");
  await h.flush();

  assert.equal(h.doc.activeElement, h.doc.body); // hasFocus 未就绪不强交
  windowHasFocus = true;
  h.nativeFocus(true); // 原生 onFocusChanged 晚于 DOM focus 到达
  await h.flush();
  h.emitWin("focus");
  await h.flush();
  assert.equal(h.doc.activeElement, input);
  assert.equal(input.focusCalls, 2);
});

test("用户主动点击外部或聚焦其它控件后回焦不抢回；focusin 到 body 不视为改选", async (t) => {
  const h = makeHarness(t);
  const { input, handle } = h.addSurface();
  handle.sync();
  assert.equal(h.doc.activeElement, input);

  // focusin 到 body（部分内核点空白路径）不覆盖失焦前输入面所有权，窗口回焦仍恢复。
  h.doc.emit("focusin", h.doc.body);
  h.doc.activeElement = h.doc.body;
  h.emitWin("blur");
  h.emitWin("focus");
  await h.flush();
  assert.equal(h.doc.activeElement, input);

  // 用户 pointerdown 点向输入面外部后释放，回焦不抢回。
  h.doc.emit("pointerdown", { outside: true });
  const button = makeControl(h.doc);
  h.doc.activeElement = button;
  h.emitWin("blur");
  h.emitWin("focus");
  await h.flush();
  assert.equal(h.doc.activeElement, button);

  // 窗口内 focusin 到其它按钮同样放弃恢复。
  h.doc.activeElement = input;
  h.doc.emit("focusin", input);
  h.doc.emit("focusin", button);
  h.doc.activeElement = button;
  h.emitWin("blur");
  h.emitWin("focus");
  await h.flush();
  assert.equal(h.doc.activeElement, button);
});

test("模态或本地阻塞层取消待交付意图，关闭后协调器不越过回焦路径抢焦点", (t) => {
  const h = makeHarness(t);
  const modalView = h.addSurface({ modal: true });
  modalView.handle.sync();
  assert.equal(modalView.input.focusCalls, 0);
  modalView.state.modal = false;
  modalView.handle.sync();
  assert.equal(modalView.input.focusCalls, 0);

  const blockedView = h.addSurface({ foreground: false, blocked: true });
  blockedView.handle.sync();
  blockedView.state.foreground = true;
  blockedView.handle.sync();
  assert.equal(blockedView.input.focusCalls, 0);
});

test("输入面实例晚于前台状态就绪时保留强聚焦意图，元素出现后一次核对交付", (t) => {
  const h = makeHarness(t);
  const doc = h.doc;
  let current: SessionFocusElement | null = null;
  const handle = h.coordinator.register({
    getElement: () => current,
    isForeground: () => true,
    isVisible: (el) => (el as unknown as { visible: boolean }).visible,
  });
  t.after(() => handle.unregister());
  handle.sync();
  const input = makeInput(doc);
  current = input;
  handle.sync();
  assert.equal(h.doc.activeElement, input);
  assert.equal(input.focusCalls, 1);
});

test("自定义 isFocused 未确认时保持 pending，focusin 确认后清除且不重复调用 focusElement", (t) => {
  const h = makeHarness(t);
  const input = makeInput(h.doc);
  let xtermFocused = false;
  const handle = h.coordinator.register({
    getElement: () => input,
    isForeground: () => true,
    isFocused: () => xtermFocused,
  });
  t.after(() => handle.unregister());
  handle.sync();
  assert.equal(h.doc.activeElement, input);
  assert.equal(input.focusCalls, 1);

  // 模拟 focus 事件未派发导致 xterm 内部尚未聚焦：后续 focusin 携带真实聚焦态时直接结清。
  xtermFocused = true;
  h.doc.emit("focusin", input);
  handle.sync();
  assert.equal(input.focusCalls, 1);
});
