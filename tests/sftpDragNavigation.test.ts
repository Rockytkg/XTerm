import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import {
  createSftpDragNavigator,
  isSameOrChildPath,
  normalizeRemotePath,
} from "../src/composables/sftpDragNavigation.ts";

const baseNav = () => ({
  remotePath: ref("/a"),
  remoteParent: ref("/"),
  setDropTargetPath: () => {},
});

interface DragSession {
  active: boolean;
  destinationDirectory?: string;
  dropAllowed?: boolean;
}

let timers: Map<number, () => void>;
let nextTimerId: number;

function pointAtDirectory(path: string) {
  const browser = { contains: () => true };
  const row = path ? { dataset: { path }, classList: { contains: () => false } } : null;
  globalThis.document = {
    elementFromPoint: () => ({
      closest: (s: string) => {
        if (s === ".sftp-browser") return browser;
        if (s === ".sftp-row.is-dir[data-path]") return row;
        return null;
      },
    }),
  } as unknown as Document;
}

async function runNextTimer() {
  const next = timers.entries().next().value as [number, () => void] | undefined;
  assert.ok(next, "expected a pending navigation timer");
  timers.delete(next[0]);
  next[1]();
  await new Promise((resolve) => setImmediate(resolve));
}

test.beforeEach(() => {
  timers = new Map();
  nextTimerId = 1;
  globalThis.window = {
    setTimeout(cb: () => void) {
      const id = nextTimerId++;
      timers.set(id, cb);
      return id;
    },
    clearTimeout: (id: number) => void timers.delete(id),
  } as unknown as Window & typeof globalThis;
});

test("normalizeRemotePath 与 isSameOrChildPath 按规范化路径段处理", () => {
  const paths: Array<[string | null, string]> = [
    ["", "."],
    [null, "."],
    ["/", "/"],
    ["/a//./b/../c/", "/a/c"],
    ["/../../a", "/a"],
    ["a//b/", "a/b"],
    ["a/../../b", "../b"],
    ["../a/./b/..", "../a"],
  ];
  for (const [input, expected] of paths) assert.equal(normalizeRemotePath(input), expected);
  const relations: Array<[string, string, boolean]> = [
    ["/a/b", "/a/./c/../b", true],
    ["/a/bc", "/a/b", false],
    ["/a", "/", true],
    ["../ab", "../a", false],
  ];
  for (const [path, parent, expected] of relations)
    assert.equal(isSameOrChildPath(path, parent), expected);
});

test("拖拽 A/B/A 返回当前目录时不重复刷新，离开所属面板取消悬停导航", async () => {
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
  assert.deepEqual([remotePath.value, refreshCalls], ["/b", ["/b"]]);

  pointAtDirectory("/a");
  navigator.updateFromPoint(0, 0, session);
  assert.deepEqual(
    [session.destinationDirectory, session.dropAllowed, timers.size],
    ["/b", true, 0],
  );
  navigator.updateFromPoint(10, 10, session);
  assert.equal(timers.size, 1);

  remotePath.value = "/a";
  await runNextTimer();
  assert.deepEqual(refreshCalls, ["/b"]);

  let owned = true;
  const ownedNav = createSftpDragNavigator({
    ...baseNav(),
    ownsBrowser: () => owned,
    refreshRemote: async () => true,
  });
  const ownedSession: DragSession = { active: true };
  pointAtDirectory("/a/b");
  ownedNav.updateFromPoint(10, 10, ownedSession);
  assert.equal(timers.size, 1);
  owned = false;
  ownedNav.updateFromPoint(10, 10, ownedSession);
  assert.deepEqual([ownedSession.dropAllowed, timers.size], [false, 0]);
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
    closest: (s: string) => (s === ".sftp-browser" ? browser : row),
  })) as unknown as Document["elementFromPoint"];
  let frame: ((time: number) => void) | null | undefined;
  window.requestAnimationFrame = (cb: (time: number) => void) => ((frame = cb), 1);
  window.cancelAnimationFrame = () => ((frame = null), undefined);
  const session: DragSession = { active: true };
  const navigator = createSftpDragNavigator({
    remotePath: ref("/a"),
    remoteParent: ref("/"),
    setDropTargetPath: () => {},
  } as unknown as Parameters<typeof createSftpDragNavigator>[0]);

  navigator.updateFromPoint(100, 295, session);
  frame!(16);
  assert.ok(browser.scrollTop > 0);
  assert.equal(timers.size, 0);
  navigator.updateFromPoint(100, 295, session, { final: true });
  assert.deepEqual([session.destinationDirectory, frame], ["/a/b", null]);
  navigator.reset();
  assert.equal(timers.size, 0);
});
