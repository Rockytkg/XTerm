import assert from "node:assert/strict";
import { register } from "node:module";
import test, { mock } from "node:test";

register("./helpers/mockSftpServiceLoader.ts", import.meta.url);

const { ref } = await import("vue");
const { mockSftpState, resetMockSftpState } = await import("./helpers/mockSftpService.ts");
const { mountHeadless } = await import("./helpers/headlessMount.ts");
const { useSftpMoveDrag } = await import("../src/composables/useSftpMoveDrag.ts");

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const cleanups: Array<() => void> = [];
let browser: { contains: () => boolean };
let pointResolver: (x: number, y: number) => unknown;
let windowStub: ReturnType<typeof createWindowStub>;

function classListOf(...initial: string[]) {
  const classes = new Set(initial);
  return {
    add: (...names: string[]) => names.forEach((n) => classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
    contains: (name: string) => classes.has(name),
  };
}

function createWindowStub() {
  let nextId = 1;
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const timers = new Map<number, () => void>();
  const frames = new Map<number, () => void>();
  const mapDelete = (map: Map<number, unknown>) => (id: number) => void map.delete(id);
  return {
    timers,
    frames,
    listeners,
    setTimeout(cb: () => void) {
      const id = nextId++;
      timers.set(id, cb);
      return id;
    },
    requestAnimationFrame(cb: () => void) {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    },
    clearTimeout: mapDelete(timers),
    cancelAnimationFrame: mapDelete(frames),
    addEventListener(type: string, cb: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (event: unknown) => void) =>
      listeners.get(type)?.delete(cb),
    dispatch: (type: string, event: unknown) => {
      for (const cb of [...(listeners.get(type) || [])]) cb(event);
    },
    runNextTimer() {
      const entry = timers.entries().next().value as [number, () => void] | undefined;
      assert.ok(entry, "expected a pending timer");
      timers.delete(entry[0]);
      entry[1]();
    },
  };
}

function stubRow(map: Record<string, unknown>, init: Record<string, unknown>) {
  const row: Record<string, any> = { ...init };
  row.closest = (s: string) => (map[s] === "self" ? row : (map[s] ?? null));
  return row;
}

const directoryRow = (path: string) =>
  stubRow(
    { ".sftp-browser": browser, ".sftp-row.is-dir[data-path]": "self" },
    { dataset: { path }, classList: classListOf("is-dir") },
  );

function mouseEvent({
  target = null,
  button = 0,
  clientX = 0,
  clientY = 0,
}: { target?: unknown; button?: number; clientX?: number; clientY?: number } = {}) {
  const state = {
    target,
    button,
    clientX,
    clientY,
    defaultPrevented: false,
    propagationStopped: false,
  };
  const event = Object.assign(state, {
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
  });
  return event as unknown as MouseEvent & { propagationStopped: boolean };
}

function createHarness() {
  const entry = { name: "file.txt", path: "/a/file.txt", kind: "file", size: 1 };
  const row = stubRow(
    { ".sftp-move-draggable": "self", ".sftp-browser": browser },
    {
      dataset: { path: entry.path },
      classList: classListOf("sftp-move-draggable"),
      focus: mock.fn(),
      getBoundingClientRect: () => ({ width: 320 }),
    },
  );
  const props = {
    visible: true,
    connection: { id: "c1", capabilities: { sftp: true } },
    sessionId: "s1",
  };
  const { result: api, unmount } = mountHeadless(() =>
    useSftpMoveDrag({
      props,
      remotePath: ref("/a"),
      remoteParent: ref("/"),
      remoteFiles: ref([entry]),
      remoteFileByName: ref(new Map()),
      selectedNames: ref(new Set()),
      refreshCurrentDirectoryIncremental: mock.fn(async () => undefined),
      inlineEdit: ref({ active: false }),
      loading: ref(false),
      errorMessage: ref(""),
      refreshRemote: mock.fn(async () => true),
      closeContextMenu: mock.fn(),
      t: (key: string) => key,
    } as unknown as Parameters<typeof useSftpMoveDrag>[0]),
  );
  cleanups.push(unmount);
  api.tableBodyRef.value = { contains: (c: unknown) => c === row } as unknown as HTMLElement;
  return { api, props, row };
}

function beginDrag(api: ReturnType<typeof useSftpMoveDrag>, row: unknown) {
  const down = mouseEvent({ target: row, clientX: 1, clientY: 1 });
  api.onMoveMouseDown(down);
  assert.equal(windowStub.timers.size, 1);
  windowStub.runNextTimer();
  assert.equal(api.moveDragActive.value, true);
  return down;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const renameCalls = () => mockSftpState.calls.filter((c) => c.name === "renameRemoteSftp");
const listRemoteCalls = () => mockSftpState.calls.filter((c) => c.name === "listRemoteSftp");

test.beforeEach(() => {
  resetMockSftpState();
  windowStub = createWindowStub();
  browser = { contains: () => true };
  const inside = { closest: (s: string) => (s === ".sftp-browser" ? browser : null) };
  pointResolver = () => inside;
  globalThis.window = windowStub as unknown as Window & typeof globalThis;
  globalThis.document = {
    body: {
      classList: classListOf(),
      appendChild(el: { parentNode?: unknown }) {
        el.parentNode = this;
      },
    },
    elementFromPoint: (x: number, y: number) => pointResolver(x, y),
    createElement: (tagName: string) => ({
      tagName,
      className: "",
      textContent: "",
      style: {},
      append() {},
      remove() {},
    }),
  } as unknown as Document;
});

test.afterEach(() => {
  for (const unmount of cleanups.splice(0)) unmount();
});

test.after(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else globalThis.window = originalWindow;
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else globalThis.document = originalDocument;
});

test("mouseup 在 flush 前采用最终坐标提交并抑制同次合成 click", async () => {
  const { api, row } = createHarness();
  pointResolver = (x) => (x === 10 ? directoryRow("/stale") : directoryRow("/final"));
  beginDrag(api, row);

  windowStub.dispatch("mousemove", mouseEvent({ clientX: 10, clientY: 10 }));
  assert.equal(windowStub.frames.size, 1);
  windowStub.dispatch("mouseup", mouseEvent({ clientX: 20, clientY: 20 }));
  await settle();

  assert.equal(windowStub.frames.size, 0);
  assert.deepEqual(listRemoteCalls()[0].args, ["c1", "s1", "/final"]);
  assert.deepEqual(renameCalls()[0]?.args, [
    "c1",
    "s1",
    "/a/file.txt",
    "/final",
    "file.txt",
    "create",
  ]);

  const click = mouseEvent();
  api.suppressMoveClick(click);
  assert.deepEqual([click.defaultPrevented, click.propagationStopped], [true, true]);
  const nextClick = mouseEvent();
  api.suppressMoveClick(nextClick);
  assert.equal(nextClick.defaultPrevented, false);
});

test("长按等待或拖拽中重连均不把旧移动提交到新 session", async () => {
  for (const beforeStart of [true, false]) {
    const { api, props, row } = createHarness();
    pointResolver = () => directoryRow("/final");
    if (beforeStart) {
      api.onMoveMouseDown(mouseEvent({ target: row, clientX: 1, clientY: 1 }));
      props.sessionId = "s2";
      windowStub.runNextTimer();
      assert.equal(api.moveDragActive.value, false);
    } else {
      beginDrag(api, row);
      props.sessionId = "s2";
      windowStub.dispatch("mouseup", mouseEvent({ clientX: 20, clientY: 20 }));
      await settle();
      assert.equal(listRemoteCalls().length, 0);
    }
    assert.deepEqual([renameCalls().length, windowStub.timers.size], [0, 0]);
  }
});

test("blur、Escape 取消与新左键按下清理残留状态且不移动文件", async () => {
  const { api, row } = createHarness();
  beginDrag(api, row);
  windowStub.dispatch("blur", {});
  assert.equal(api.moveDragActive.value, false);

  const firstDown = beginDrag(api, row);
  assert.equal(firstDown.defaultPrevented, true);
  windowStub.dispatch("mousemove", mouseEvent({ clientX: 12, clientY: 1 }));
  windowStub.dispatch("keydown", { ...mouseEvent(), key: "Escape" });
  assert.equal(api.moveDragActive.value, false);
  windowStub.dispatch("mouseup", mouseEvent());
  await settle();
  assert.equal(mockSftpState.calls.length, 0);

  // 取消后残留 suppressClick 不拦截后续点击；新按下保留 preventDefault 与聚焦。
  const secondDown = mouseEvent({ target: row, clientX: 3, clientY: 3 });
  api.onMoveMouseDown(secondDown);
  assert.equal(secondDown.defaultPrevented, true);
  assert.deepEqual(row.focus.mock.calls.at(-1)?.arguments, [{ preventScroll: true }]);
  const click = mouseEvent();
  api.suppressMoveClick(click);
  assert.deepEqual([click.defaultPrevented, click.propagationStopped], [false, false]);
  windowStub.dispatch("mouseup", mouseEvent());
});

test("长按起拖复用按下时的监听，松手后全部释放", () => {
  const { api, row } = createHarness();
  api.onMoveMouseDown(mouseEvent({ target: row }));
  const handlers = () => [...windowStub.listeners.values()].flatMap((s) => [...s]);
  const pending = handlers();
  assert.equal(pending.length, 4);
  windowStub.runNextTimer();
  assert.equal(api.moveDragActive.value, true);
  assert.deepEqual(handlers(), pending);
  windowStub.dispatch("mouseup", mouseEvent());
  assert.deepEqual(handlers(), []);
});
