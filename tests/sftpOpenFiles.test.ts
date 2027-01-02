import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockSftpServiceLoader.ts", import.meta.url);

const { nextTick, reactive } = await import("vue");
const { mockSftpState, resetMockSftpState } = await import("./helpers/mockSftpService.ts");
const { PREVIEW_BINARY_MAX_BYTES, PREVIEW_TEXT_MAX_BYTES } =
  await import("../src/utils/filePreview.ts");
const { useSftpOpenFiles } = await import("../src/composables/useSftpOpenFiles.ts");

const props = { connection: { id: "c1", capabilities: { sftp: true } }, sessionId: "s1" };
const t = (key: string) => key;

type SftpOpenApi = Omit<ReturnType<typeof useSftpOpenFiles>, "openFile"> & {
  openFile: { value: NonNullable<ReturnType<typeof useSftpOpenFiles>["openFile"]["value"]> };
};

test.beforeEach(resetMockSftpState);

const createApi = (overrides: Partial<Parameters<typeof useSftpOpenFiles>[0]> = {}) =>
  useSftpOpenFiles({ props, t, ...overrides }) as unknown as SftpOpenApi;

const fileEntry = (name: string) => ({ name, path: `/home/${name}`, size: 5, kind: "file" });
const st = (size: number, mime: string, modified = 0) => ({ size, mime, modified });
const calls = (name: string) => mockSftpState.calls.filter((call) => call.name === name);
const names = () => mockSftpState.calls.map((call) => call.name);

function gated<T>(command: string) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<T>();
  mockSftpState.handlers[command] = () => {
    started.resolve();
    return gate.promise;
  };
  return { started: started.promise, resolve: gate.resolve };
}

test("openPreview 预览状态、save/convert 失败重试与脏检查保存关闭", async () => {
  const previewOnly = createApi();
  await previewOnly.openPreview([fileEntry("a.txt")]);
  assert.ok(previewOnly.openFile.value.blob instanceof Blob);
  assert.equal(previewOnly.openFile.value.editable, true);

  const api = createApi({
    requestDirtyAction: async () => "save",
    requestOverwriteAction: async () => true,
  });
  await api.openEditor(fileEntry("b.txt"));
  api.updateEditorContent("changed content");
  let saves = 0;
  mockSftpState.handlers.writeRemoteSftpFile = async () => {
    if (++saves === 1) throw new Error("write denied");
    return { modified: 1700000002 };
  };
  assert.equal(await api.saveEditor(), false);
  assert.match(api.openFile.value.error, /write denied/);
  assert.equal(await api.saveEditor(), true);
  assert.deepEqual(
    [saves, api.openFile.value.savedContent, api.openFile.value.saving],
    [2, "changed content", false],
  );

  api.updateEditorContent("changed again");
  assert.equal(await api.closeEditor(), true);
  assert.equal(api.openFile.value as unknown, null);

  await api.openPreview([fileEntry("a.txt")]);
  const blob = api.openFile.value.blob;
  let reads = 0;
  mockSftpState.handlers.readRemoteSftpFile = async () => {
    if (++reads === 1) throw new Error("convert denied");
    return "retried content";
  };
  assert.equal(await api.convertToEdit(), false);
  assert.equal(api.openFile.value.blob, blob);
  assert.equal(await api.convertToEdit(), true);
  assert.deepEqual(
    [api.openFile.value.mode, api.openFile.value.content],
    ["edit", "retried content"],
  );
});

test("会话切换、SFTP 能力失效或脏检查期间会话变化时丢弃/中止打开", async () => {
  for (const change of ["session", "capability"] as const) {
    const reactiveProps = reactive({
      connection: { id: "c1", capabilities: { sftp: true } },
      sessionId: "s1",
    });
    const api = useSftpOpenFiles({ props: reactiveProps, t });
    await api.openEditor(fileEntry("b.txt"));
    if (change === "session") reactiveProps.sessionId = "s2";
    else reactiveProps.connection = { ...reactiveProps.connection, capabilities: { sftp: false } };
    await nextTick();
    assert.equal(api.openFile.value, null);
  }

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

test("openEditor 先 stat 再 read 且 modified=0 不回退；读取失败禁保存但重开可恢复", async () => {
  const stat = gated<unknown>("statRemoteSftpFile");
  const api = createApi();
  const opening = api.openEditor(fileEntry("b.txt"));
  await stat.started;
  assert.deepEqual(names(), ["statRemoteSftpFile"]);
  stat.resolve({ size: 5, modified: 0, mime: "text/plain" });
  await opening;
  assert.deepEqual(names(), ["statRemoteSftpFile", "readRemoteSftpFile"]);
  assert.equal(api.openFile.value.modified, 0);

  mockSftpState.handlers.readRemoteSftpFile = async () => {
    throw new Error("read denied");
  };
  await api.openEditor(fileEntry("fail.txt"));
  const failed = api.openFile.value;
  assert.deepEqual([failed.contentLoaded, await api.saveEditor()], [false, false]);
  assert.match(failed.error, /read denied/);
  assert.equal(calls("writeRemoteSftpFile").length, 0);

  mockSftpState.handlers.readRemoteSftpFile = undefined;
  await api.openEditor(fileEntry("fail.txt"));
  assert.ok(api.openFile.value.id !== failed.id);
  assert.equal(api.openFile.value.content, "hello text");
});

test("关闭加载中的预览后不再读取或重新打开", async () => {
  const stat = gated<unknown>("statRemoteSftpFile");
  const api = createApi();
  const opening = api.openPreview([fileEntry("first.txt"), fileEntry("last.txt")]);
  await stat.started;
  assert.equal(api.openFile.value.path, "/home/last.txt");
  assert.equal(await api.closeEditor(), true);
  stat.resolve({ size: 5, modified: 1700000000, mime: "text/plain" });
  await opening;
  assert.deepEqual(
    [api.openFile.value, mockSftpState.readCalls, calls("readRemoteSftpFileBytes").length],
    [null, 0, 0],
  );
});

test("预览以新鲜 stat 覆盖列表旧大小/能力，不支持的类型与超限文件不读正文", async () => {
  const api = createApi();
  const cases = [
    ["archive.md", 5, st(1024, "application/zip"), { previewKind: "unsupported", blob: null }, 0],
    ["large.doc", 5, st(PREVIEW_BINARY_MAX_BYTES + 1, "application/msword"), { tooLarge: true }, 0],
    ["a.txt", PREVIEW_BINARY_MAX_BYTES + 1, st(5, "text/plain"), { editable: true }, 1],
    ["a.txt", 5, st(PREVIEW_TEXT_MAX_BYTES + 1, "text/plain"), { editable: false }, 0],
  ] as const;
  for (const [name, size, statValue, expected, byteReads] of cases) {
    mockSftpState.stat = statValue as unknown as typeof mockSftpState.stat;
    const before = calls("readRemoteSftpFileBytes").length;
    await api.openPreview([{ ...fileEntry(name), size }]);
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(
        (api.openFile.value as unknown as Record<string, unknown>)[key],
        value,
        `${name}.${key}`,
      );
    }
    assert.equal(calls("readRemoteSftpFileBytes").length - before, byteReads);
    assert.equal(mockSftpState.readCalls, 0);
  }
});

test("同路径关闭重开后旧 convert 或旧 save 不得污染新实例", async () => {
  const previewApi = createApi();
  await previewApi.openPreview([fileEntry("same.txt")]);
  const previewId = previewApi.openFile.value.id;
  const convert = gated<string>("readRemoteSftpFile");
  mockSftpState.handlers.readRemoteSftpFileBytes = () => new TextEncoder().encode("new preview");

  const converting = previewApi.convertToEdit();
  await convert.started;
  assert.equal(await previewApi.closeEditor(), true);
  await previewApi.openPreview([fileEntry("same.txt")]);
  const reopenedPreview = previewApi.openFile.value;
  assert.ok(reopenedPreview.id !== previewId);
  convert.resolve("stale edit");
  assert.equal(await converting, false);
  assert.equal(previewApi.openFile.value, reopenedPreview);
  assert.deepEqual([reopenedPreview.mode, reopenedPreview.contentLoaded], ["preview", false]);
  assert.equal(await reopenedPreview.blob!.text(), "new preview");

  resetMockSftpState();
  const saveApi = createApi({ requestDirtyAction: async () => "discard" });
  await saveApi.openEditor(fileEntry("same.txt"));
  saveApi.updateEditorContent("old content");
  const write = gated<{ modified: number }>("writeRemoteSftpFile");
  const saving = saveApi.saveEditor();
  await write.started;
  assert.equal(await saveApi.closeEditor(), true);
  await saveApi.openEditor(fileEntry("same.txt"));
  const reopenedEdit = saveApi.openFile.value;
  write.resolve({ modified: 1700000999 });
  assert.equal(await saving, false);
  assert.equal(saveApi.openFile.value, reopenedEdit);
  assert.deepEqual([reopenedEdit.content, reopenedEdit.savedContent], ["hello text", "hello text"]);
});

test("save 与脏检查 close 在写入/刷新期间有新输入时不误记快照也不误关编辑器", async () => {
  for (const viaClose of [false, true]) {
    const write = gated<{ modified: number }>("writeRemoteSftpFile");
    const refreshGate = Promise.withResolvers<void>();
    const refreshStarted = Promise.withResolvers<void>();
    const api = createApi({
      requestDirtyAction: async () => "save",
      refreshCurrentDirectoryIncremental: () => {
        refreshStarted.resolve();
        return refreshGate.promise;
      },
    });
    await api.openEditor(fileEntry("b.txt"));
    api.updateEditorContent("snapshot");
    const saving = viaClose ? api.closeEditor() : api.saveEditor();
    await write.started;
    api.updateEditorContent("typed during write");
    write.resolve({ modified: 1700000001 });
    await refreshStarted.promise;
    api.updateEditorContent("typed during refresh");
    refreshGate.resolve();

    const f = api.openFile.value;
    assert.equal(await saving, !viaClose);
    assert.deepEqual(
      [calls("writeRemoteSftpFile").at(-1)!.args[3], f.savedContent, f.content],
      ["snapshot", "snapshot", "typed during refresh"],
    );
    assert.ok(f.contentLoaded && !f.saving);
  }
});

test("大型流式预览句柄在替换、关闭及打开中途关闭时均被释放", async () => {
  const api = createApi();
  for (const [name, mime] of [
    ["a.pdf", "application/pdf"],
    ["v.mp4", "video/mp4"],
    ["a.mp3", "audio/mpeg"],
  ]) {
    mockSftpState.stat = { size: 2 ** 32, mime } as typeof mockSftpState.stat;
    mockSftpState.handlers.openSftpPreview = () => ({ id: name, url: "http://127.0.0.1/resource" });
    await api.openPreview(fileEntry(name));
    assert.equal((api.openFile.value.source as { id: string }).id, name);
  }
  await api.closeEditor();
  assert.deepEqual(
    calls("closeSftpPreview").map(({ args }) => args[0]),
    ["a.pdf", "v.mp4", "a.mp3"],
  );
  assert.equal(calls("readRemoteSftpFileBytes").length, 0);

  resetMockSftpState();
  const lateApi = createApi();
  mockSftpState.stat = { size: 1024, mime: "application/pdf" } as typeof mockSftpState.stat;
  const late = gated<{ id: string }>("openSftpPreview");
  const loading = lateApi.openPreview(fileEntry("a.pdf"));
  await late.started;
  await lateApi.closeEditor();
  late.resolve({ id: "late" });
  await loading;
  assert.deepEqual([lateApi.openFile.value, calls("closeSftpPreview")[0].args], [null, ["late"]]);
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
  const gate = Promise.withResolvers<{ id: string }>();
  mockSftpState.handlers.openSftpPreview = () => gate.promise;
  const tasks = Array.from({ length: 8 }, (_, i) => loadImage(`${i}.png`));
  assert.equal(loadImage("./0.png"), tasks[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls("openSftpPreview").length, 4);
  controller.abort();
  gate.resolve({ id: "image" });
  assert.deepEqual(await Promise.all(tasks), Array(8).fill(null));
  assert.deepEqual(
    [
      mockSftpState.statCalls,
      calls("readRemoteSftpFileBytes").length,
      calls("closeSftpPreview").length,
    ],
    [4, 0, 4],
  );
});
