import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/sftpTransfersTestLoader.ts", import.meta.url);

const { nextTick, reactive, ref, watch } = await import("vue");
const { mockSftpState, resetMockSftpState } = await import("./helpers/mockSftpService.ts");
const { mountHeadless } = await import("./helpers/headlessMount.ts");
const {
  emitSftpTransferProgress,
  flushSftpTransferDebounces,
  flushSftpTransferFrames,
  resetSftpTransfersTestState,
  sftpTransfersTestState,
} = await import("./helpers/sftpTransfersTestMocks.ts");
const { useSftpTransfers } = await import("../src/composables/useSftpTransfers.ts");
import type { UseSftpTransfersOptions } from "../src/composables/useSftpTransfers.ts";

const t = (key: string, params?: Record<string, unknown>) =>
  params?.name ? `${key}:${params.name}` : key;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const cleanups: Array<() => void> = [];

const entry = (name: string) => ({ name, path: `/remote/${name}`, kind: "file" });
const backendItem = (id: string, extra: Record<string, unknown> = {}) => ({
  transferId: id,
  name: `${id}.txt`,
  direction: "download",
  transferred: 0,
  total: 10,
  status: "running",
  error: null,
  ...extra,
});
const progressPayload = (id: string, extra: Record<string, unknown> = {}) => ({
  transferId: id,
  transferred: 10,
  total: 10,
  done: true,
  status: "done",
  error: null,
  ...extra,
});

function emitProgress(id: string, extra: Record<string, unknown> = {}) {
  emitSftpTransferProgress(progressPayload(id, extra));
  flushSftpTransferFrames();
}

const calls = (name: string) => mockSftpState.calls.filter((call) => call.name === name);

async function mountTransfers(overrides: Partial<UseSftpTransfersOptions> = {}) {
  const props =
    overrides.props ||
    reactive({
      connection: { id: "c1", capabilities: { sftp: true } },
      sessionId: "s1",
      visible: false,
    });
  const remotePath = overrides.remotePath || ref("/remote");
  const { result: api, unmount } = mountHeadless(() =>
    useSftpTransfers({
      selectedEntry: ref(entry("a.txt")),
      selectedNames: ref(new Set(["a.txt", "b.txt"])),
      t,
      ...overrides,
      props,
      remotePath,
    }),
  );
  cleanups.push(unmount);
  await settle();
  return { api, unmount, props, remotePath };
}

async function startItem(api: ReturnType<typeof useSftpTransfers>, name: string) {
  await api.startDownload(entry(name));
  const item = api.transfers.value.find((transfer) => transfer.name === name);
  assert.ok(item);
  return item;
}

test.beforeEach(() => {
  resetMockSftpState();
  resetSftpTransfersTestState();
  mockSftpState.handlers.chooseSftpDownloadPath = ({ defaultFileName }) =>
    `/downloads/${defaultFileName}`;
});

test.afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

test("预生成 ID 先入列，100 个快速 done 只保留 50 条且全部终态完成", async () => {
  const { api } = await mountTransfers();
  const ids: string[] = [];
  const registeredBeforeStart: boolean[] = [];
  mockSftpState.handlers.transferSftp = (request) => {
    ids.push(request.transferId);
    registeredBeforeStart.push(api.transfers.value.some((item) => item.id === request.transferId));
    emitProgress(request.transferId);
    return request.transferId;
  };

  await Promise.all(
    Array.from({ length: 100 }, (_, i) => api.startDownload(entry(`file-${i}.txt`))),
  );
  assert.deepEqual([ids.length, new Set(ids).size, ids.every(Boolean)], [100, 100, true]);
  assert.ok(registeredBeforeStart.every(Boolean));
  assert.equal(api.transfers.value.length, 50);
  assert.ok(api.transfers.value.every((item) => item.status === "done" && item.progress === 100));
  assert.equal(api.activeTransfers.value, 0);
});

test("恢复列表与进度事件交错时不回滚已收到的终态或暂停状态", async () => {
  const listA = Promise.withResolvers<unknown>();
  const observeCountsAtList: number[] = [];
  mockSftpState.handlers.listSftpTransfers = () => {
    observeCountsAtList.push(sftpTransfersTestState.observeCalls);
    return listA.promise;
  };
  const a = await mountTransfers();
  assert.deepEqual(observeCountsAtList, [1], "onMounted 先注册监听再拉列表");
  emitProgress("recovered-a");
  assert.equal(a.api.transfers.value.length, 0);
  listA.resolve([backendItem("recovered-a", { transferred: 2 })]);
  await settle();
  const first = a.api.transfers.value[0];
  assert.deepEqual([first.status, first.transferred, first.progress], ["done", 10, 100]);
  a.unmount();

  // 同字节 paused 事件不被可见性刷新返回的旧 running 快照覆盖
  mockSftpState.handlers.listSftpTransfers = () => [backendItem("rec")];
  const m = await mountTransfers();
  const list = Promise.withResolvers<unknown>();
  mockSftpState.handlers.listSftpTransfers = () => list.promise;
  m.props.visible = true;
  await nextTick();
  emitProgress("rec", { transferred: 0, done: false, status: "paused" });
  list.resolve([backendItem("rec", { transferred: 0, status: "running" })]);
  await settle();
  const row = m.api.transfers.value[0];
  assert.deepEqual([row.status, row.speed], ["paused", "sftp.paused"]);
  m.unmount();
});

test("传输控制：reject 回滚并清除错误；cancel 等待终态字节，remove/clear 仅本地删除", async () => {
  const { api } = await mountTransfers();
  const item = await startItem(api, "controls.txt");
  for (const op of ["pause", "resume", "cancel"]) {
    mockSftpState.handlers[`${op}SftpTransfer`] = () => Promise.reject(new Error(`${op} rejected`));
  }
  const cases: Array<[() => Promise<void>, string, string]> = [
    [() => api.pauseTransfer(item.id), "running", "pause rejected"],
    [() => api.resumeTransfer(item.id), "paused", "resume rejected"],
    [() => api.cancelTransfer(item.id), "running", "cancel rejected"],
  ];
  for (const [action, expectedStatus, error] of cases) {
    if (expectedStatus === "paused")
      emitProgress(item.id, { transferred: 4, done: false, status: "paused" });
    await action();
    assert.equal(api.transfers.value[0].status, expectedStatus);
    assert.match(api.transfers.value[0].error, new RegExp(error));
    emitProgress(item.id, { transferred: 6, done: false, status: "running" });
    assert.equal(api.transfers.value[0].error, "");
  }
  assert.equal(sftpTransfersTestState.toasts.length, 3);

  // cancel 成功后等待 canceled 事件再更新最终字节
  const rc = item;
  const done = await startItem(api, "done.txt");
  const failed = await startItem(api, "failed.txt");
  const canceled = await startItem(api, "canceled.txt");
  const active = await startItem(api, "active.txt");

  await api.cancelTransfer(rc.id);
  assert.equal(api.transfers.value[0].status, "running");
  emitProgress(rc.id, { transferred: 4, status: "canceled", error: "canceled" });
  emitProgress(done.id);
  emitProgress(failed.id, { transferred: 3, status: "failed", error: "boom" });
  emitProgress(canceled.id, { transferred: 6, status: "canceled", error: "canceled" });

  const byId = (id: string) => api.transfers.value.find((item) => item.id === id)!;
  const c1 = byId(rc.id),
    f1 = byId(failed.id),
    c2 = byId(canceled.id);
  assert.deepEqual([c1.status, c1.progress, c1.transferred], ["canceled", 40, 4]);
  assert.deepEqual([f1.progress, f1.error, c2.progress, c2.error], [30, "boom", 60, ""]);

  const cancelIpcBefore = calls("cancelSftpTransfer").length;
  await api.cancelTransfer(failed.id);
  await api.removeTransfer(done.id);
  api.clearCompletedTransfers();
  assert.equal(calls("cancelSftpTransfer").length, cancelIpcBefore, "终态取消不发 IPC");
  assert.deepEqual(
    api.transfers.value.map((item) => item.id),
    [active.id],
  );
});

test("upload done 的增量目录刷新经 debounce 合并，卸载时取消未触发刷新", async () => {
  let refreshCalls = 0;
  const { api, unmount } = await mountTransfers({
    refreshCurrentDirectoryIncremental: () => {
      refreshCalls += 1;
    },
  });
  await api.uploadLocalPaths(["/local/a.txt", "/local/b.txt"]);
  const uploadIds = api.transfers.value.map((item) => item.id);
  for (const id of uploadIds) emitProgress(id);
  assert.equal(refreshCalls, 0);
  flushSftpTransferDebounces();
  assert.equal(refreshCalls, 1);

  emitProgress(uploadIds[0]);
  unmount();
  flushSftpTransferDebounces();
  assert.equal(refreshCalls, 1);
});

test("目录冲突询问与同批 overwrite 重复目标拒绝启动并 toast", async () => {
  const conflicts: Array<{ entry: { kind: string } }> = [];
  const { api } = await mountTransfers({
    remoteFileByName: ref(new Map([["same", { name: "same", path: "/remote/same", kind: "dir" }]])),
    requestUploadConflictAction: async (conflict: { entry: { kind: string } }) => {
      conflicts.push(conflict);
      return "overwrite";
    },
  });
  await api.uploadLocalPaths(["/first/same", "/second/same"]);
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every((c) => c.entry.kind === "dir"));
  assert.equal(calls("transferSftp").length, 1);
  assert.equal(calls("transferSftp")[0].args[0].uploadConflictAction, "overwrite");
  assert.equal(api.transfers.value.length, 1);
  assert.ok(sftpTransfersTestState.toasts.some((toast) => toast.type === "error"));
});

test("选择器 reject 转 toast；选择框/冲突弹窗等待期间会话变化不启动传输；保留原上传目录", async () => {
  const { api } = await mountTransfers();
  mockSftpState.handlers.chooseSftpDownloadPath = () =>
    Promise.reject(new Error("download dialog rejected"));
  mockSftpState.handlers.chooseSftpUploadFiles = () =>
    Promise.reject(new Error("upload dialog rejected"));
  await api.startDownload(entry("dialog.txt"));
  await api.chooseAndUpload();
  assert.equal(calls("transferSftp").length, 0);
  assert.equal(sftpTransfersTestState.toasts.length, 2);
  assert.match(sftpTransfersTestState.toasts[0].message, /download dialog rejected/);

  resetSftpTransfersTestState();
  const dirDialog = Promise.withResolvers<string[]>();
  mockSftpState.handlers.chooseSftpUploadFiles = () => dirDialog.promise;
  const keep = await mountTransfers();
  const choosing = keep.api.chooseAndUpload();
  keep.remotePath.value = "/other";
  dirDialog.resolve(["/local/a.txt"]);
  await choosing;
  assert.equal(calls("transferSftp")[0].args[0].remoteParentPath, "/remote");

  resetMockSftpState();
  const dialog = Promise.withResolvers<string>();
  mockSftpState.handlers.chooseSftpDownloadPath = () => dialog.promise;
  const download = await mountTransfers();
  const downloading = download.api.startDownload(entry("old.txt"));
  download.props.sessionId = "s2";
  dialog.resolve("/downloads/old.txt");
  await downloading;

  const conflict = Promise.withResolvers<string>();
  const upload = await mountTransfers({
    remoteFileByName: ref(new Map([["same.txt", entry("same.txt")]])),
    requestUploadConflictAction: () => conflict.promise,
  });
  const uploading = upload.api.uploadLocalPaths(["/local/same.txt"]);
  await settle();
  upload.props.sessionId = "s2";
  conflict.resolve("overwrite");
  await uploading;

  assert.equal(calls("transferSftp").length, 0);
  assert.deepEqual(
    [download.api.transfers.value.length, upload.api.transfers.value.length],
    [0, 0],
  );
});

test("卸载后忽略 deferred list 并注销进度监听；恢复列表期间的 100 个未知终态不被淘汰", async () => {
  const list = Promise.withResolvers<unknown>();
  mockSftpState.handlers.listSftpTransfers = () => list.promise;
  const first = await mountTransfers();
  assert.equal(sftpTransfersTestState.listeners.size, 1);
  first.unmount();
  list.resolve([backendItem("late")]);
  await settle();
  assert.deepEqual(
    [sftpTransfersTestState.listeners.size, first.api.transfers.value.length],
    [0, 0],
  );

  resetMockSftpState();
  resetSftpTransfersTestState();
  const pendingList = Promise.withResolvers<unknown>();
  mockSftpState.handlers.listSftpTransfers = () => pendingList.promise;
  const second = await mountTransfers();
  for (let i = 0; i < 100; i += 1) emitProgress(`restored-${i}`);
  pendingList.resolve(
    Array.from({ length: 100 }, (_, i) => backendItem(`restored-${i}`, { transferred: 2 })),
  );
  await settle();
  assert.equal(second.api.transfers.value.length, 50);
  assert.ok(second.api.transfers.value.every((item) => item.status === "done"));
  assert.equal(second.api.activeTransfers.value, 0);
});

test("同一帧多个进度合并为一次列表更新，未命中条目在无列表请求时丢弃", async () => {
  const { api } = await mountTransfers();
  const ids: string[] = [];
  for (const name of ["batch-1.txt", "batch-2.txt", "batch-3.txt"])
    ids.push((await startItem(api, name)).id);
  let updates = 0;
  const stop = watch(api.transfers, () => (updates += 1), { flush: "sync" });
  for (const id of [...ids, "missing-id"]) {
    emitSftpTransferProgress(
      progressPayload(id, { transferred: 5, done: false, status: "running" }),
    );
  }
  flushSftpTransferFrames();
  stop();

  assert.equal(updates, 1);
  for (const id of ids) {
    const row = api.transfers.value.find((item) => item.id === id)!;
    assert.deepEqual([row.transferred, row.progress, row.status], [5, 50, "running"]);
  }
  assert.equal(api.transfers.value.length, 3);
});

test("上传预检：当前目录直接读已加载列表，指定目录预检失败中止并 toast", async () => {
  const { api } = await mountTransfers();
  await api.uploadLocalPaths(["/local/fresh.txt"]);
  assert.deepEqual([calls("listRemoteSftp").length, calls("transferSftp").length], [0, 1]);

  mockSftpState.handlers.listRemoteSftp = () => Promise.reject(new Error("list denied"));
  await api.uploadLocalPaths(["/local/new.txt"], "/other-dir");
  assert.deepEqual(
    [calls("listRemoteSftp").length, calls("transferSftp").length, api.transfers.value.length],
    [1, 1, 1],
  );
  assert.ok(
    sftpTransfersTestState.toasts.some(
      (t) => t.type === "error" && String(t.message).includes("list denied"),
    ),
  );
});
