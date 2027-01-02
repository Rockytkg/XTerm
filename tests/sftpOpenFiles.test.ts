// useSftpOpenFiles 单文件打开模型测试。service 层经 loader 替换为内存桩（见 helpers/），
// 覆盖打开即加载完成、打开即替换的核心语义——也是 ref 深响应式代理导致
// 对象同一性守卫（openFile.value === tab）失效、加载结果全部被丢弃的回归防护。
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockSftpServiceLoader.ts", import.meta.url);

const { nextTick, reactive } = await import("vue");
const { mockSftpState, resetMockSftpState } = await import("./helpers/mockSftpService.ts");
const { PREVIEW_BINARY_MAX_BYTES, PREVIEW_TEXT_MAX_BYTES } =
  await import("../src/utils/filePreview.ts");
const { useSftpOpenFiles } = await import("../src/composables/useSftpOpenFiles.ts");

const props = {
  connection: { id: "c1", capabilities: { sftp: true } },
  sessionId: "s1",
};
const t = (key: string) => key;

type SftpOpenApi = Omit<ReturnType<typeof useSftpOpenFiles>, "openFile"> & {
  openFile: {
    value: NonNullable<ReturnType<typeof useSftpOpenFiles>["openFile"]["value"]>;
  };
};

test.beforeEach(() => {
  resetMockSftpState();
});

function createApi(overrides: Partial<Parameters<typeof useSftpOpenFiles>[0]> = {}) {
  return useSftpOpenFiles({ props, t, ...overrides }) as unknown as SftpOpenApi;
}

function fileEntry(name: string) {
  return { name, path: `/home/${name}`, size: 5, kind: "file" };
}

function createDeferred<T = unknown>() {
  let resolve!: (value?: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise as (value?: T) => void;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function serviceCalls(name: string) {
  return mockSftpState.calls.filter((call) => call.name === name);
}

test("openPreview 对已知文本保持预览并标记可转编辑", async () => {
  const api = createApi();
  await api.openPreview([fileEntry("a.txt")]);
  const file = api.openFile.value;
  assert.equal(file.mode, "preview");
  assert.equal(file.editable, true);
  assert.ok(file.blob instanceof Blob);
  assert.equal(file.blob.type, "text/plain");
  assert.equal(file.loading, false);
  assert.equal(file.error, "");
  assert.equal(mockSftpState.statCalls, 1);
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 1);
});

test("openPreview 通过内容嗅探识别无扩展名文本并保持预览", async () => {
  const api = createApi();
  await api.openPreview([fileEntry("README")]);
  const file = api.openFile.value;
  assert.equal(file.mode, "preview");
  assert.equal(file.editable, true);
  assert.ok(file.blob instanceof Blob);
  assert.equal(file.mime, "text/plain");
});

test("文本预览经 convertToEdit 转入编辑", async () => {
  const api = createApi();
  await api.openPreview([fileEntry("a.txt")]);
  assert.equal(api.openFile.value.mode, "preview");
  assert.equal(await api.convertToEdit(), true);
  const file = api.openFile.value;
  assert.equal(file.mode, "edit");
  assert.equal(file.loading, false);
  assert.equal(file.content, "hello text");
  assert.equal(file.savedContent, "hello text");
});

test("openEditor 完成加载并写入文本内容", async () => {
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));
  const file = api.openFile.value;
  assert.equal(file.mode, "edit");
  assert.equal(file.loading, false);
  assert.equal(file.content, "hello text");
  assert.equal(file.savedContent, "hello text");
});

test("再次打开替换当前文件（无脏检查阻塞时）", async () => {
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));
  await api.openPreview([fileEntry("c.png")]);
  assert.equal(api.openFile.value.path, "/home/c.png");
  assert.equal(api.openFile.value.mode, "preview");
});

test("closeEditor 清空当前文件回到列表", async () => {
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));
  assert.equal(await api.closeEditor(), true);
  assert.equal(api.openFile.value, null);
});

// 回归：saveEditor/convertToEdit 自身先 patchTab 置位（saving/loading）会替换 openFile，
// 之后若仍按对象同一性守卫，保存与转编辑会永远静默失败。
test("saveEditor 保存成功并更新已保存内容", async () => {
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("changed content");
  assert.equal(await api.saveEditor(), true);
  const file = api.openFile.value;
  assert.equal(file.savedContent, "changed content");
  assert.equal(file.saving, false);
  assert.equal(file.error, "");
  assert.equal(file.modified, 1700000001);
});

// 回归：saveEditor 经 patchTab 整体替换 openFile（新对象 !== tab），
// closeEditor 若按对象同一性判断，脏检查选"保存"后文件会关不掉。
test("closeEditor 脏文件选择保存后正常关闭", async () => {
  const api = createApi({ requestDirtyAction: async () => "save" });
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("changed content");
  assert.equal(await api.closeEditor(), true);
  assert.equal(api.openFile.value, null);
});

// 回归：重连（sessionId 变化）后旧会话的打开文件必须丢弃——保留会让保存经
// currentSession() 写入新会话的同路径文件（跨会话写）。
test("会话切换后打开的文件被丢弃", async () => {
  const reactiveProps = reactive({
    connection: { id: "c1", capabilities: { sftp: true } },
    sessionId: "s1",
  });
  const api = useSftpOpenFiles({ props: reactiveProps, t });
  await api.openEditor(fileEntry("b.txt"));
  assert.ok(api.openFile.value);
  reactiveProps.sessionId = "s2";
  await nextTick();
  assert.equal(api.openFile.value, null);
});

// 回归：脏检查弹窗等待期间会话被切换时，openPreview 不得把后续文件挂到旧会话上
// （会话 watch 清空 openFile 后，replace 会让 tab 永远停在加载态）。
test("openPreview 多文件时会话在脏检查期间切换则中止", async () => {
  const reactiveProps = reactive({
    connection: { id: "c1", capabilities: { sftp: true } },
    sessionId: "s1",
  });
  const api = useSftpOpenFiles({
    props: reactiveProps,
    t,
    requestDirtyAction: async () => {
      reactiveProps.sessionId = "s2";
      return "discard";
    },
  });
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("dirty content");
  await api.openPreview([fileEntry("c.png"), fileEntry("d.png")]);
  await nextTick();
  assert.equal(api.openFile.value, null);
});

// 回归：stat 的 modified 为 0（epoch）是合法值，|| 回退会错误采用列表里的旧时间戳。
test("stat 的 modified 为 0 时不回退到列表时间戳", async () => {
  mockSftpState.stat = { size: 5, modified: 0, mime: "text/plain" };
  try {
    const api = createApi();
    await api.openEditor({
      ...fileEntry("b.txt"),
      modified: 1700000123,
    } as Parameters<typeof api.openEditor>[0]);
    assert.equal(api.openFile.value.modified, 0);
  } finally {
    resetMockSftpState();
  }
});

test("openEditor 读取失败后内容未加载且禁止保存", async () => {
  mockSftpState.handlers.readRemoteSftpFile = async () => {
    throw new Error("read denied");
  };
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));

  const file = api.openFile.value;
  assert.equal(file.contentLoaded, false);
  assert.equal(file.loading, false);
  assert.match(file.error, /read denied/);
  assert.equal(await api.saveEditor(), false);
  assert.equal(serviceCalls("writeRemoteSftpFile").length, 0);
  api.updateEditorContent("must not be accepted");
  assert.equal(api.openFile.value.content, "");
});

test("保存失败不破坏已加载状态并可重试", async () => {
  const api = createApi();
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("changed content");
  let attempts = 0;
  mockSftpState.handlers.writeRemoteSftpFile = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("write denied");
    return { modified: 1700000002 };
  };

  assert.equal(await api.saveEditor(), false);
  assert.equal(api.openFile.value.contentLoaded, true);
  assert.equal(api.openFile.value.saving, false);
  assert.match(api.openFile.value.error, /write denied/);
  assert.equal(await api.saveEditor(), true);
  assert.equal(attempts, 2);
  assert.equal(api.openFile.value.savedContent, "changed content");
  assert.equal(api.openFile.value.error, "");
});

test("openEditor 无已知 stat 时严格先 stat 再 read", async () => {
  const statPending = createDeferred();
  const statStarted = createDeferred();
  mockSftpState.handlers.statRemoteSftpFile = () => {
    statStarted.resolve();
    return statPending.promise;
  };
  const api = createApi();
  const opening = api.openEditor(fileEntry("b.txt"));
  await statStarted.promise;

  assert.equal(mockSftpState.readCalls, 0);
  assert.deepEqual(
    mockSftpState.calls.map((call) => call.name),
    ["statRemoteSftpFile"],
  );
  statPending.resolve({ size: 5, modified: 1700000000, mime: "text/plain" });
  await opening;
  assert.deepEqual(
    mockSftpState.calls.map((call) => call.name),
    ["statRemoteSftpFile", "readRemoteSftpFile"],
  );
});

test("openPreview 多选只打开最后一个有效文件", async () => {
  const api = createApi();
  await api.openPreview([
    fileEntry("first.txt"),
    { name: "directory", path: "/home/directory", kind: "dir" },
    fileEntry("last.txt"),
  ]);

  assert.equal(api.openFile.value.path, "/home/last.txt");
  assert.equal(mockSftpState.statCalls, 1);
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 1);
  assert.deepEqual(
    mockSftpState.calls.map((call) => call.name),
    ["statRemoteSftpFile", "openSftpPreview", "readRemoteSftpFileBytes", "closeSftpPreview"],
  );
  assert.ok(mockSftpState.calls.slice(0, 2).every((call) => call.args[2] === "/home/last.txt"));
});

test("关闭加载中的预览后不再读取或重新打开", async () => {
  const statPending = createDeferred();
  const statStarted = createDeferred();
  mockSftpState.handlers.statRemoteSftpFile = () => {
    statStarted.resolve();
    return statPending.promise;
  };
  const api = createApi();
  const opening = api.openPreview([fileEntry("first.txt"), fileEntry("last.txt")]);
  await statStarted.promise;
  assert.equal(api.openFile.value.path, "/home/last.txt");

  assert.equal(await api.closeEditor(), true);
  statPending.resolve({ size: 5, modified: 1700000000, mime: "text/plain" });
  await opening;
  assert.equal(api.openFile.value, null);
  assert.equal(mockSftpState.statCalls, 1);
  assert.equal(mockSftpState.readCalls, 0);
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 0);
});

test("不支持的格式与超大文件仅查询元数据，不读取正文", async () => {
  const api = createApi();
  mockSftpState.stat = { size: 1024, modified: 0, mime: "application/zip" };
  await api.openPreview(fileEntry("archive.md"));
  const archive = api.openFile.value;
  assert.equal(archive.previewKind, "unsupported");
  assert.equal(archive.editable, false);
  assert.equal(archive.modified, 0);
  assert.equal(archive.loading, false);
  assert.equal(archive.blob, null);

  mockSftpState.stat = {
    size: PREVIEW_BINARY_MAX_BYTES + 1,
    mime: "application/msword",
  } as typeof mockSftpState.stat;
  await api.openPreview(fileEntry("large.doc"));
  assert.equal(api.openFile.value.tooLarge, true);
  assert.equal(api.openFile.value.blob, null);
  assert.deepEqual(
    mockSftpState.calls.map(({ name }) => name),
    ["statRemoteSftpFile", "statRemoteSftpFile"],
  );
});

test("预览以新鲜 stat 覆盖列表中的旧大小和编辑能力", async () => {
  mockSftpState.stat = { size: 5, modified: 1700000000, mime: "text/plain" };
  const api = createApi();
  await api.openPreview([{ ...fileEntry("a.txt"), size: PREVIEW_BINARY_MAX_BYTES + 1 }]);

  assert.equal(api.openFile.value.tooLarge, false);
  assert.equal(api.openFile.value.editable, true);
  assert.ok(api.openFile.value.blob instanceof Blob);
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 1);
});

test("新鲜 stat 超过编辑上限时忽略列表里的旧 editable", async () => {
  mockSftpState.stat = {
    size: PREVIEW_TEXT_MAX_BYTES + 1,
    modified: 1700000000,
    mime: "text/plain",
  };
  const api = createApi();
  await api.openPreview([fileEntry("a.txt")]);

  assert.equal(api.openFile.value.tooLarge, false);
  assert.equal(api.openFile.value.editable, false);
  assert.equal(mockSftpState.readCalls, 0);
  assert.equal(serviceCalls("openSftpPreview").length, 1);
});

test("弱 text/plain 提示让未知扩展名可预览但不覆盖 file.mime", async () => {
  mockSftpState.stat = { size: 5, modified: 1700000000, mime: "text/plain" };
  const api = createApi();
  await api.openPreview([fileEntry("data.custom")]);

  assert.equal(api.openFile.value.mime, "");
  assert.equal(api.openFile.value.blob!.type, "text/plain");
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 1);
});

test("弱 text/plain 提示不覆盖扩展名 mime", async () => {
  mockSftpState.stat = { size: 5, modified: 1700000000, mime: "text/plain" };
  const api = createApi();
  await api.openPreview([fileEntry("photo.png")]);

  assert.equal(api.openFile.value.mime, "image/png");
  assert.equal(api.openFile.value.blob!.type, "image/png");
});

test("同路径关闭重开后旧 convert 不得污染新实例", async () => {
  const api = createApi();
  await api.openPreview([fileEntry("same.txt")]);
  const originalId = api.openFile.value.id;
  const oldRead = createDeferred();
  const oldReadStarted = createDeferred();
  mockSftpState.handlers.readRemoteSftpFile = () => {
    oldReadStarted.resolve();
    return oldRead.promise;
  };
  mockSftpState.handlers.readRemoteSftpFileBytes = () => new TextEncoder().encode("new preview");

  const converting = api.convertToEdit();
  await oldReadStarted.promise;
  assert.equal(await api.closeEditor(), true);
  await api.openPreview([fileEntry("same.txt")]);
  const reopened = api.openFile.value;
  assert.notEqual(reopened.id, originalId);
  assert.equal(reopened.mode, "preview");

  oldRead.resolve("stale edit");
  assert.equal(await converting, false);
  assert.equal(api.openFile.value, reopened);
  assert.equal(api.openFile.value.mode, "preview");
  assert.equal(api.openFile.value.contentLoaded, false);
  assert.equal(await api.openFile.value.blob!.text(), "new preview");
});

test("同路径关闭重开后旧 save 不得污染新实例", async () => {
  const api = createApi({ requestDirtyAction: async () => "discard" });
  await api.openEditor(fileEntry("same.txt"));
  const originalId = api.openFile.value.id;
  api.updateEditorContent("old content");
  const oldWrite = createDeferred();
  const oldWriteStarted = createDeferred();
  mockSftpState.handlers.writeRemoteSftpFile = () => {
    oldWriteStarted.resolve();
    return oldWrite.promise;
  };

  const saving = api.saveEditor();
  await oldWriteStarted.promise;
  assert.equal(await api.closeEditor(), true);
  await api.openEditor(fileEntry("same.txt"));
  const reopened = api.openFile.value;
  assert.notEqual(reopened.id, originalId);
  const reopenedModified = reopened.modified;

  oldWrite.resolve({ modified: 1700000999 });
  assert.equal(await saving, false);
  assert.equal(api.openFile.value, reopened);
  assert.equal(api.openFile.value.content, "hello text");
  assert.equal(api.openFile.value.savedContent, "hello text");
  assert.equal(api.openFile.value.modified, reopenedModified);
});

test("write 和 refresh 期间的新输入不会进入 savedContent 快照", async () => {
  const writePending = createDeferred();
  const writeStarted = createDeferred();
  const refreshPending = createDeferred();
  const refreshStarted = createDeferred();
  mockSftpState.handlers.writeRemoteSftpFile = () => {
    writeStarted.resolve();
    return writePending.promise;
  };
  const api = createApi({
    refreshCurrentDirectoryIncremental: () => {
      refreshStarted.resolve();
      return refreshPending.promise;
    },
  });
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("snapshot");

  const saving = api.saveEditor();
  await writeStarted.promise;
  api.updateEditorContent("typed during write");
  writePending.resolve({ modified: 1700000001 });
  await refreshStarted.promise;
  api.updateEditorContent("typed during refresh");
  refreshPending.resolve();

  assert.equal(await saving, true);
  const file = api.openFile.value;
  assert.equal(serviceCalls("writeRemoteSftpFile")[0].args[3], "snapshot");
  assert.equal(file.savedContent, "snapshot");
  assert.equal(file.content, "typed during refresh");
  assert.notEqual(file.content, file.savedContent);
  assert.equal(file.contentLoaded, true);
  assert.equal(file.saving, false);
});

for (const [currentModified, latestModified] of [
  [0, 1],
  [1, 0],
]) {
  test(`modified=${currentModified}、latest=${latestModified} 时仍执行覆盖检测`, async () => {
    mockSftpState.stat = { size: 5, modified: currentModified, mime: "text/plain" };
    let overwriteRequests = 0;
    const api = createApi({
      requestOverwriteAction: async () => {
        overwriteRequests += 1;
        return false;
      },
    });
    await api.openEditor(fileEntry("b.txt"));
    api.updateEditorContent("changed content");
    mockSftpState.stat = { size: 5, modified: latestModified, mime: "text/plain" };

    assert.equal(await api.saveEditor(), false);
    assert.equal(overwriteRequests, 1);
    assert.equal(serviceCalls("writeRemoteSftpFile").length, 0);
    assert.equal(api.openFile.value.saving, false);
    assert.equal(api.openFile.value.contentLoaded, true);
  });
}

test("convert 失败保留预览 blob 且可重试", async () => {
  const api = createApi();
  await api.openPreview([fileEntry("a.txt")]);
  const blob = api.openFile.value.blob;
  let attempts = 0;
  mockSftpState.handlers.readRemoteSftpFile = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("convert denied");
    return "retried content";
  };

  assert.equal(await api.convertToEdit(), false);
  const failed = api.openFile.value;
  assert.equal(failed.mode, "preview");
  assert.equal(failed.blob, blob);
  assert.equal(failed.contentLoaded, false);
  assert.equal(failed.loading, false);
  assert.match(failed.error, /convert denied/);

  assert.equal(await api.convertToEdit(), true);
  const converted = api.openFile.value;
  assert.equal(converted.mode, "edit");
  assert.equal(converted.content, "retried content");
  assert.equal(converted.savedContent, "retried content");
  assert.equal(converted.contentLoaded, true);
  assert.equal(converted.blob, null);
  assert.equal(converted.error, "");
});

test("同一文件打开失败后再次打开会重新读取", async () => {
  let attempts = 0;
  mockSftpState.handlers.readRemoteSftpFile = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary read failure");
    return "recovered content";
  };
  const api = createApi();
  await api.openEditor(fileEntry("retry.txt"));
  const failedId = api.openFile.value.id;

  await api.openEditor(fileEntry("retry.txt"));

  assert.equal(attempts, 2);
  assert.notEqual(api.openFile.value.id, failedId);
  assert.equal(api.openFile.value.contentLoaded, true);
  assert.equal(api.openFile.value.content, "recovered content");
});

test("SFTP 能力失效后丢弃打开文件", async () => {
  const reactiveProps = reactive({
    connection: { id: "c1", capabilities: { sftp: true } },
    sessionId: "s1",
  });
  const api = useSftpOpenFiles({ props: reactiveProps, t });
  await api.openEditor(fileEntry("b.txt"));
  assert.ok(api.openFile.value);

  reactiveProps.connection = {
    ...reactiveProps.connection,
    capabilities: { sftp: false },
  };
  await nextTick();

  assert.equal(api.openFile.value, null);
});

test("关闭时选择保存，写入期间继续输入应保留编辑器", async () => {
  const writePending = createDeferred();
  const writeStarted = createDeferred();
  const refreshPending = createDeferred();
  const refreshStarted = createDeferred();
  mockSftpState.handlers.writeRemoteSftpFile = () => {
    writeStarted.resolve();
    return writePending.promise;
  };
  const api = createApi({
    requestDirtyAction: async () => "save",
    refreshCurrentDirectoryIncremental: () => {
      refreshStarted.resolve();
      return refreshPending.promise;
    },
  });
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("snapshot");

  const saving = api.closeEditor();
  await writeStarted.promise;
  api.updateEditorContent("typed during write");
  writePending.resolve({ modified: 1700000001 });
  await refreshStarted.promise;
  api.updateEditorContent("typed during refresh");
  refreshPending.resolve();
  assert.equal(await saving, false);
  assert.equal(api.openFile.value.content, "typed during refresh");
  assert.notEqual(api.openFile.value.savedContent, api.openFile.value.content);
});

test("大型 PDF 和媒体只打开流，替换和关闭及时释放句柄", async () => {
  const api = createApi();
  for (const [name, mime] of [
    ["a.pdf", "application/pdf"],
    ["v.mp4", "video/mp4"],
    ["a.mp3", "audio/mpeg"],
  ]) {
    mockSftpState.stat = { size: 2 ** 32, mime } as typeof mockSftpState.stat;
    mockSftpState.handlers.openSftpPreview = () => ({ id: name, url: "http://127.0.0.1/resource" });
    await api.openPreview(fileEntry(name));
    assert.equal(api.openFile.value.tooLarge, false);
    assert.equal((api.openFile.value.source as { id: string }).id, name);
    assert.equal(api.openFile.value.blob, null);
  }
  await api.closeEditor();
  assert.deepEqual(
    serviceCalls("closeSftpPreview").map(({ args }) => args[0]),
    ["a.pdf", "v.mp4", "a.mp3"],
  );
  assert.equal(serviceCalls("readRemoteSftpFileBytes").length, 0);
});

test("打开预览期间关闭，迟到的句柄立即释放", async () => {
  const api = createApi();
  const pending = createDeferred();
  const started = createDeferred();
  mockSftpState.stat = { size: 1024, mime: "application/pdf" } as typeof mockSftpState.stat;
  mockSftpState.handlers.openSftpPreview = () => {
    started.resolve();
    return pending.promise;
  };
  const loading = api.openPreview(fileEntry("a.pdf"));
  await started.promise;
  await api.closeEditor();
  pending.resolve({ id: "late" });
  await loading;
  assert.equal(api.openFile.value, null);
  assert.deepEqual(serviceCalls("closeSftpPreview")[0].args, ["late"]);
});

test("Markdown 内嵌图片复用路径、限制并发，取消时关闭在途句柄并跳过排队请求", async () => {
  const { createMarkdownSftpResources } =
    await import("../src/components/sftp/markdownSftpLoader.ts");
  const controller = new AbortController();
  const { loadImage } = createMarkdownSftpResources({
    connectionId: "c1",
    sessionId: "s1",
    filePath: "/home/a.md",
    signal: controller.signal,
  });
  const pending = createDeferred();
  mockSftpState.handlers.openSftpPreview = () => pending.promise;
  const tasks = Array.from({ length: 8 }, (_, i) => loadImage(i + ".png"));
  assert.equal(loadImage("./0.png"), tasks[0]);
  await new Promise((resolve) => setImmediate(resolve));
  const count = (name: string) => mockSftpState.calls.filter((call) => call.name === name).length;
  assert.equal(count("openSftpPreview"), 4);
  controller.abort();
  pending.resolve({ id: "image" });
  assert.deepEqual(await Promise.all(tasks), Array(8).fill(null));
  assert.equal(mockSftpState.statCalls, 4);
  assert.equal(count("readRemoteSftpFileBytes"), 0);
  assert.equal(count("closeSftpPreview"), 4);
});
