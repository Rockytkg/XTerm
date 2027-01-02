import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockSftpServiceLoader.ts", import.meta.url);

const { nextTick } = await import("vue");
const { mockSftpState, resetMockSftpState } = await import("./helpers/mockSftpService.ts");
const { mountHeadless } = await import("./helpers/headlessMount.ts");
const { useSftpBrowser } = await import("../src/composables/useSftpBrowser.ts");
const { createSftpSessionScope } = await import("../src/composables/sftpSessionScope.ts");
const { loadRemoteEntriesByName, remoteNameFromPath, resolveNameConflict } =
  await import("../src/composables/sftpRemoteOperations.ts");

const t = (key: string) => key;
const cleanups: Array<() => void> = [];
let previousWindow: (Window & typeof globalThis) | undefined;

const settle = async () => {
  await nextTick();
  await new Promise((resolve) => setImmediate(resolve));
};

async function mountBrowser(workingDirectory = "/initial", waitForMount = true) {
  const props = {
    connection: { id: "c1", capabilities: { sftp: true } },
    sessionId: "s1",
    workingDirectory,
    visible: true,
  };
  const { result, unmount } = mountHeadless(() => useSftpBrowser({ props, t }));
  cleanups.push(unmount);
  if (waitForMount) await settle();
  return result;
}

const fileEntry = (name: string) => ({
  name,
  path: `/initial/${name}`,
  kind: "file",
  size: 1,
  modified: 1,
});
const listResult = (entries: unknown[], path = "/initial") => ({ entries, parent: "/", path });
const listPaths = () =>
  mockSftpState.calls.filter((call) => call.name === "listRemoteSftp").map((call) => call.args[2]);

test.beforeEach(() => {
  resetMockSftpState();
  previousWindow = globalThis.window;
  globalThis.window = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  } as unknown as Window & typeof globalThis;
  mockSftpState.handlers.listRemoteSftp = async (_c, _s, path) => listResult([], path);
});

test.afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  if (previousWindow === undefined) delete (globalThis as { window?: Window }).window;
  else globalThis.window = previousWindow;
});

test("最新增量请求与过期普通请求结束后都清理加载状态且不回退路径", async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  mockSftpState.handlers.listRemoteSftp = (_c, _s, path) => {
    if (path === "/first") return first.promise;
    if (path === "/second") return second.promise;
    return listResult([], path);
  };
  const api = await mountBrowser();

  const r1 = api.refreshRemote("/first", { pathLoading: true });
  const r2 = api.refreshRemote("/second", { incremental: true, preserveEntries: true });
  assert.deepEqual([api.loading.value, api.pathLoading.value], [false, false]);

  second.resolve(listResult([], "/second"));
  assert.equal(await r2, true);
  first.resolve(listResult([], "/first"));
  assert.equal(await r1, null);
  assert.deepEqual(
    [api.remotePath.value, api.loading.value, api.pathLoading.value],
    ["/second", false, false],
  );
});

test("初始化请求被新导航取代后不回退点目录，真实失败才回退", async () => {
  const initial = Promise.withResolvers<unknown>();
  const next = Promise.withResolvers<unknown>();
  mockSftpState.handlers.listRemoteSftp = (_c, _s, path) => {
    if (path === "/start") return initial.promise;
    if (path === "/next") return next.promise;
    return listResult([], path);
  };
  const api = await mountBrowser("/start", false);

  const navigation = api.refreshRemote("/next");
  next.resolve(listResult([], "/next"));
  assert.equal(await navigation, true);
  initial.resolve(listResult([], "/start"));
  await settle();
  assert.deepEqual(listPaths(), ["/start", "/next"]);
  assert.equal(api.remotePath.value, "/next");

  resetMockSftpState();
  mockSftpState.handlers.listRemoteSftp = async (_c, _s, path) => {
    if (path === "/missing") throw new Error("missing");
    return listResult([], "/");
  };
  const fallback = await mountBrowser("/missing");
  assert.deepEqual(listPaths(), ["/missing", "."]);
  assert.deepEqual(
    [fallback.remotePath.value, fallback.loading.value, fallback.pathLoading.value],
    ["/", false, false],
  );
});

test("批量删除部分失败后关闭旧确认并刷新真实剩余项", async () => {
  const entries = [fileEntry("a.txt"), fileEntry("b.txt")];
  mockSftpState.handlers.listRemoteSftp = async () => listResult(entries);
  const api = await mountBrowser();
  mockSftpState.handlers.deleteRemoteSftp = async () => {
    throw new Error("b.txt: permission denied");
  };
  mockSftpState.handlers.listRemoteSftp = async () => listResult([entries[1]]);

  api.requestDeleteEntries(api.remoteFiles.value);
  await api.confirmDeleteEntries();

  assert.equal(listPaths().length, 2);
  assert.deepEqual(
    [api.deleteDialog.value.open, api.deleteDialog.value.deleting, api.errorMessage.value],
    [false, false, "b.txt: permission denied"],
  );
  assert.deepEqual(
    api.remoteFiles.value.map((entry) => entry.name),
    ["b.txt"],
  );
});

test("新建后目录刷新失败显示错误，连续提交路径编辑只导航一次", async () => {
  const api = await mountBrowser();
  mockSftpState.handlers.listRemoteSftp = async () => {
    throw new Error("list failed");
  };
  api.startCreateFile();
  api.inlineEdit.value = { ...api.inlineEdit.value, value: "new.txt" };
  await api.commitInlineEdit();
  assert.equal(
    mockSftpState.calls.some((c) => c.name === "createRemoteSftpFile"),
    true,
  );
  assert.equal(api.errorMessage.value, "list failed");

  resetMockSftpState();
  mockSftpState.handlers.listRemoteSftp = async (_c, _s, path) => listResult([], path);
  api.startPathEdit();
  api.editablePath.value = "/next";
  api.submitPathEdit();
  api.submitPathEdit();
  await settle();
  assert.deepEqual([listPaths(), api.editingPath.value], [["/next"], false]);
});

test("内联重命名未改不发 IPC；字面 tilde 面包屑保留相对前缀", async () => {
  const entry = fileEntry("report ");
  mockSftpState.handlers.listRemoteSftp = async () => listResult([entry]);
  const api = await mountBrowser();
  mockSftpState.calls.length = 0;
  api.startRenameEntry(entry);
  await api.commitInlineEdit();
  assert.deepEqual([mockSftpState.calls.length, api.inlineEdit.value.active], [0, false]);

  mockSftpState.handlers.listRemoteSftp = async () => ({
    entries: [],
    parent: "./~",
    path: "./~/child",
  });
  const tilde = await mountBrowser();
  assert.deepEqual(tilde.pathCrumbs.value, [
    { label: ".", path: "." },
    { label: "~", path: "./~" },
    { label: "child", path: "./~/child" },
  ]);
  assert.equal(tilde.remoteParent.value, "./~");
});

test("增量刷新应用服务器顺序，保留有效选择并清除已移除的文件", async () => {
  const a = { name: "a", path: "/initial/a", modified: null };
  const b = { name: "b", path: "/initial/b" };
  let entries: Array<{ name: string; path: string; modified?: number | null }> = [a, b];
  mockSftpState.handlers.listRemoteSftp = async () => ({ entries, path: "/initial" });
  const api = await mountBrowser();
  const initial = api.remoteFiles.value;
  api.selectEntry(a);
  api.selectEntry(b, { ctrlKey: true });
  await api.refreshCurrentDirectoryIncremental();
  assert.equal(api.remoteFiles.value, initial);
  entries = [b, a];
  await api.refreshCurrentDirectoryIncremental();
  assert.deepEqual([api.remoteFiles.value, api.selectedEntries.value], [entries, [a, b]]);
  entries = [{ ...a, modified: 0 }];
  await api.refreshCurrentDirectoryIncremental();
  assert.deepEqual([[...api.selectedNames.value], api.selectedEntries.value], [["a"], entries]);
  entries = [{ ...a, modified: null }];
  await api.refreshCurrentDirectoryIncremental();
  assert.equal(api.selectedEntry.value.modified, null);
});

test("remoteNameFromPath 规范化名称；loadRemoteEntriesByName 无会话不发 IPC、有会话建索引", async () => {
  for (const [input, expected] of [
    ["/", "/"],
    ["/home/user/", "user"],
    ["a/../b.txt", "b.txt"],
  ] as const) {
    assert.equal(remoteNameFromPath(input), expected);
  }
  assert.equal((await loadRemoteEntriesByName({ path: "/" })).size, 0);
  assert.equal(mockSftpState.calls.length, 0);

  const entries = [
    { name: "a.txt", path: "/a.txt" },
    { name: "b.txt", path: "/b.txt" },
  ];
  mockSftpState.handlers.listRemoteSftp = async () => ({ entries });
  const result = await loadRemoteEntriesByName({ connectionId: "c1", sessionId: "s1", path: "/" });
  assert.deepEqual([...result.keys()], ["a.txt", "b.txt"]);
  assert.equal(result.get("b.txt"), entries[1]);
});

test("resolveNameConflict 跳过自身与不存在目标，并对冲突透传动作与标志", async () => {
  const existing = { name: "a.txt", path: "/target/a.txt" };
  const sourceEntry = { name: "a.txt", path: "/source/a.txt" };
  const targetFileByName = new Map([["a.txt", existing]]);
  let prompts = 0;
  type Respond = (request: {
    entry: unknown;
    name: string;
    sourceEntry: unknown;
  }) => Promise<string>;
  const run = (extra: Record<string, unknown>, respond?: Respond) =>
    resolveNameConflict({
      targetFileByName,
      targetName: "a.txt",
      ...extra,
      requestConflictAction: respond ?? (async () => (++prompts, "overwrite")),
    });

  const same = await run({ sourcePath: existing.path });
  const missing = await run({ targetName: "b.txt", defaultAction: "resume" });
  assert.equal(prompts, 0);
  assert.deepEqual([same.action, same.existing, missing.action], ["create", null, "resume"]);

  for (const action of ["overwrite", "cancel", "skip"]) {
    let seen: unknown;
    const result = await run({ sourceEntry }, async (req) => ((seen = req), action));
    assert.deepEqual(
      [result.action, result.cancelled, result.skipped],
      [action, action === "cancel", action === "skip"],
    );
    assert.equal(result.existing, existing);
    assert.deepEqual(seen, { entry: existing, name: "a.txt", sourceEntry });
  }
});

test("SFTP 会话作用域：快照内容、销毁失效与空会话守卫", () => {
  const props = { connection: { id: "c1", capabilities: { sftp: true } }, sessionId: "s1" };
  const scope = createSftpSessionScope(props);
  const session = scope.currentSession("/home");
  assert.deepEqual(session, { connectionId: "c1", sessionId: "s1", path: "/home" });
  scope.setDisposed(true);
  assert.equal(scope.isDisposed(), true);
  assert.equal(scope.isStaleSession(session), true);
  assert.equal(createSftpSessionScope({ ...props, sessionId: "" }).currentSession(), null);
});
