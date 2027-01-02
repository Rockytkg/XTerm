import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import {
  createSftpDragNavigator,
  isSameOrChildPath,
  normalizeRemotePath,
} from "../src/composables/sftpDragNavigation.ts";

interface DragSession {
  active: boolean;
  destinationDirectory?: string;
  dropAllowed?: boolean;
}

let windowStub: ReturnType<typeof createWindowStub> & {
  requestAnimationFrame?: (callback: (time: number) => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

function createWindowStub() {
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();
  return {
    timers,
    setTimeout(callback: () => void) {
      const id = nextTimerId++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  };
}

function pointAtDirectory(path: string) {
  const browser = { contains: () => true };
  const row = path
    ? {
        dataset: { path },
        classList: { contains: () => false },
      }
    : null;
  const element = {
    closest(selector: string) {
      if (selector === ".sftp-browser") return browser;
      if (selector === ".sftp-row.is-dir[data-path]") return row;
      return null;
    },
  };
  globalThis.document = { elementFromPoint: () => element } as unknown as Document;
}

async function runNextTimer() {
  const next = windowStub.timers.entries().next();
  assert.equal(next.done, false, "expected a pending navigation timer");
  const [id, callback] = next.value as [number, () => void];
  windowStub.timers.delete(id);
  callback();
  await new Promise((resolve) => setImmediate(resolve));
}

test.beforeEach(() => {
  windowStub = createWindowStub();
  globalThis.window = windowStub as unknown as Window & typeof globalThis;
});

test("normalizeRemotePath 处理空路径、点段、重复分隔符和相对上级", () => {
  const cases = [
    ["", "."],
    [null, "."],
    ["/", "/"],
    ["/a//./b/../c/", "/a/c"],
    ["/../../a", "/a"],
    ["a//b/", "a/b"],
    ["a/../../b", "../b"],
    ["../a/./b/..", "../a"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeRemotePath(input), expected, input as string);
  }
});

test("isSameOrChildPath 先规范化且按完整路径段判断父子关系", () => {
  assert.equal(isSameOrChildPath("/a/b", "/a/./c/../b"), true);
  assert.equal(isSameOrChildPath("/a/b/c", "/a/b"), true);
  assert.equal(isSameOrChildPath("/a/bc", "/a/b"), false);
  assert.equal(isSameOrChildPath("/a", "/"), true);
  assert.equal(isSameOrChildPath("a/b", "a"), true);
  assert.equal(isSameOrChildPath("../a/b", "../a"), true);
  assert.equal(isSameOrChildPath("../ab", "../a"), false);
});

test("拖拽 A/B/A 返回当前目录时不在延迟计时器后重复刷新", async () => {
  const remotePath = ref("/a");
  const refreshCalls: string[] = [];
  const navigator = createSftpDragNavigator({
    remotePath,
    remoteParent: ref(""),
    refreshRemote: async (path) => {
      refreshCalls.push(path);
      remotePath.value = path;
      return true;
    },
    setDropTargetPath: () => {},
  });
  const session: DragSession = { active: true, destinationDirectory: "/a" };

  pointAtDirectory("/b");
  navigator.updateFromPoint(0, 0, session);
  await runNextTimer();
  assert.equal(remotePath.value, "/b");
  assert.deepEqual(refreshCalls, ["/b"]);

  pointAtDirectory("/a");
  navigator.updateFromPoint(0, 0, session);
  assert.equal(session.destinationDirectory, "/b");
  assert.equal(session.dropAllowed, true);
  assert.equal(windowStub.timers.size, 0);
  navigator.updateFromPoint(10, 10, session);
  assert.equal(windowStub.timers.size, 1);

  remotePath.value = "/a";
  await runNextTimer();
  assert.deepEqual(refreshCalls, ["/b"]);
});

test("离开所属面板时取消悬停导航并拒绝落点", () => {
  let owned = true;
  const session: DragSession = { active: true };
  const navigator = createSftpDragNavigator({
    remotePath: ref("/a"),
    remoteParent: ref("/"),
    ownsBrowser: () => owned,
    refreshRemote: async () => true,
    setDropTargetPath: () => {},
  });
  pointAtDirectory("/a/b");
  navigator.updateFromPoint(10, 10, session);
  assert.equal(windowStub.timers.size, 1);
  owned = false;
  navigator.updateFromPoint(10, 10, session);
  assert.equal(session.dropAllowed, false);
  assert.equal(windowStub.timers.size, 0);
});

test("边缘滚动不触发目录跳转，松手时命中目标并取消滚动", () => {
  const browser = {
    contains: () => true,
    clientHeight: 300,
    scrollHeight: 900,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 300 }),
  };
  const row = { dataset: { path: "/a/b" }, classList: { contains: () => false } };
  document.elementFromPoint = (() => ({
    closest: (selector: string) => (selector === ".sftp-browser" ? browser : row),
  })) as unknown as Document["elementFromPoint"];
  let frame: ((time: number) => void) | null | undefined;
  windowStub.requestAnimationFrame = (callback: (time: number) => void) => {
    frame = callback;
    return 1;
  };
  windowStub.cancelAnimationFrame = () => {
    frame = null;
  };
  const session: DragSession = { active: true };
  const navigator = createSftpDragNavigator({
    remotePath: ref("/a"),
    remoteParent: ref("/"),
    setDropTargetPath: () => {},
  } as unknown as Parameters<typeof createSftpDragNavigator>[0]);
  navigator.updateFromPoint(100, 295, session);
  frame!(16);
  assert.ok(browser.scrollTop > 0);
  assert.equal(windowStub.timers.size, 0);
  navigator.updateFromPoint(100, 295, session, { final: true });
  assert.equal(session.destinationDirectory, "/a/b");
  assert.equal(frame, null);
  navigator.reset();
  assert.equal(windowStub.timers.size, 0);
});
