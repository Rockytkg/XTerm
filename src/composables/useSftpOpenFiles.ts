import { createLogger } from "../utils/logger.ts";
import { getCurrentInstance, onBeforeUnmount, shallowRef, watch } from "vue";
import {
  openSftpPreview,
  closeSftpPreview,
  readRemoteSftpFile,
  readRemoteSftpFileBytes,
  statRemoteSftpFile,
  writeRemoteSftpFile,
} from "../services/sftp.ts";
import { createSftpSessionScope } from "./sftpSessionScope.ts";
import { remoteNameFromPath } from "./sftpRemoteOperations.ts";
import {
  classifySftpPreview,
  previewSource,
  previewKind,
  resolveSniffedPreview,
} from "../utils/filePreview.ts";

function safeMessage(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as { message?: string } | null | undefined)?.message;
  if (message) return message;
  return String(error || "Unknown error");
}

// 单文件打开模型：openFile 为当前打开的预览/编辑文件，再次打开即替换（替换前做脏检查）。
const sftpEditorLogger = createLogger("frontend.sftp.editor");

interface SftpOpenTab {
  id: number;
  path: string;
  name: string;
  mode: string;
  editable: boolean;
  mime: string;
  tooLarge: boolean;
  size: number | null;
  modified: number | null;
  content: string;
  contentLoaded: boolean;
  blob: Blob | null;
  savedContent: string;
  loading: boolean;
  saving: boolean;
  error: string;
  previewKind?: string;
  source?: unknown;
}

type PreviewSession = { connectionId: string; sessionId: string };

export function useSftpOpenFiles({
  props,
  t,
  refreshCurrentDirectoryIncremental = () => {},
  requestDirtyAction = async () => "cancel",
  requestOverwriteAction = async () => false,
  sessionScope = null,
}: {
  props: {
    connection?: { id?: string; capabilities?: Record<string, unknown> } | null;
    sessionId?: string | null;
  };
  t: (key: string) => string;
  refreshCurrentDirectoryIncremental?: () => unknown | Promise<unknown>;
  requestDirtyAction?: (payload: { kind?: string; tab: SftpOpenTab }) => Promise<string>;
  requestOverwriteAction?: (payload: { kind?: string; tab: SftpOpenTab }) => Promise<boolean>;
  sessionScope?: ReturnType<typeof createSftpSessionScope> | null;
}) {
  const openFile = shallowRef<SftpOpenTab | null>(null);
  const { currentSession, isStaleSession, setDisposed } =
    sessionScope || createSftpSessionScope(props);
  let nextTabId = 0;
  let openRequest = 0;
  let handle: Awaited<ReturnType<typeof openSftpPreview>> | null = null;

  function release(source: Awaited<ReturnType<typeof openSftpPreview>> | null = handle) {
    if (!source) return;
    if (handle === source) handle = null;
    void closeSftpPreview(source.id).catch((error) =>
      sftpEditorLogger.warn("preview.close.failed", error),
    );
  }

  watch(
    () => openFile.value?.id,
    () => release(),
    { flush: "sync" },
  );

  // 异步响应只在对应文件仍打开且会话未切换时生效，避免串文件/串会话写入
  function isCurrent(
    tab: SftpOpenTab | null | undefined,
    session?: { connectionId?: string | null; sessionId?: string | null } | null,
  ): boolean {
    return openFile.value === tab && !isStaleSession(session);
  }

  function patchTab(tab: SftpOpenTab, patch: Partial<SftpOpenTab>) {
    if (openFile.value !== tab) return;
    openFile.value = { ...tab, ...patch };
  }

  // patchTab 会保留稳定的打开实例 id；同路径关闭重开也是不同实例，旧异步结果不得落入新 tab。
  function isSameOpenFile(
    a: SftpOpenTab | null | undefined,
    b: SftpOpenTab | null | undefined,
  ): boolean {
    return !!a && !!b && a.id === b.id;
  }

  // modified 用 ?? 回退：mtime 为 0（epoch）是合法值，|| 会错误回退
  function statPatch(
    stat: { size?: unknown; modified?: number | null } | null | undefined,
    fallback: { size?: number | null; modified?: number | null } = {},
  ) {
    return {
      size: Number.isFinite(Number(stat?.size)) ? Number(stat?.size) : (fallback.size ?? null),
      modified: stat?.modified ?? fallback.modified ?? null,
    };
  }

  function createTab(
    entry: { name?: string; path: string; size?: number; modified?: number | null },
    mode: string,
  ): SftpOpenTab {
    const name = entry.name || remoteNameFromPath(entry.path);
    return {
      id: ++nextTabId,
      path: entry.path,
      name,
      mode,
      ...classifySftpPreview({ name, size: entry.size }),
      ...statPatch(entry),
      content: "",
      contentLoaded: false,
      blob: null,
      savedContent: "",
      loading: true,
      saving: false,
      error: "",
    };
  }

  async function loadPreviewTab(tab: SftpOpenTab, session: PreviewSession) {
    try {
      const stat = await statRemoteSftpFile(session.connectionId, session.sessionId, tab.path);
      if (!isCurrent(tab, session)) return;
      const meta = statPatch(stat, tab);
      const sniffed = resolveSniffedPreview(tab.name, meta.size, stat?.mime);
      const mime = sniffed.mime || tab.mime;
      // text/plain 只给未知类型兜底，不能覆盖按扩展名确定的图片等格式。
      const type = mime || (sniffed.editable || stat?.mime === "text/plain" ? "text/plain" : "");
      const kind = previewKind(tab.name, type);
      const source = previewSource(kind, tab.name, meta.size as number, type);
      const tooLarge = source.limit != null && (meta.size as number) > source.limit;
      const preview = {
        ...meta,
        mime,
        previewKind: kind,
        editable: sniffed.editable,
        tooLarge,
        loading: false,
      };
      // 无法展示时只保留元数据，下载仍由 SFTP 传输队列处理。
      if (tooLarge || kind === "unsupported") {
        patchTab(tab, preview);
        return;
      }
      const opened = await openSftpPreview(
        session.connectionId,
        session.sessionId,
        tab.path,
        source.kind,
        type,
        meta.size as number,
      );
      if (!isCurrent(tab, session)) return release(opened);
      handle = opened;
      let blob = null;
      if (source.blob) {
        const bytes = await readRemoteSftpFileBytes(opened.id);
        if (!isCurrent(tab, session)) return;
        // 原生缩放及 TIFF 转换可能改变图片编码。
        let contentType = type;
        if (kind === "image") {
          if (bytes[0] === 137 && bytes[1] === 80) contentType = "image/png";
          if (bytes[0] === 255 && bytes[1] === 216) contentType = "image/jpeg";
        }
        blob = new Blob([bytes], { type: contentType });
        if (source.kind !== "xlsx") release();
      }
      patchTab(tab, { ...preview, blob, source: handle });
    } catch (error) {
      if (!isCurrent(tab, session)) return;
      release();
      patchTab(tab, {
        loading: false,
        tooLarge: error === "tooLarge",
        error: error === "tooLarge" ? "" : `${t("sftp.preview.loadFailed")}: ${safeMessage(error)}`,
      });
    }
  }

  // 替换/关闭当前文件前的脏检查：save 保存后继续，discard 直接继续，其余取消
  async function confirmReplace(tab: SftpOpenTab | null): Promise<boolean> {
    if (!tab) return !openFile.value;
    const session = currentSession();
    const current = currentTab(tab, session);
    if (!current) return false;
    if (current.mode !== "edit" || current.content === current.savedContent) return true;

    const action = await requestDirtyAction({ kind: "close", tab: current });
    if (currentTab(tab, session) !== current) return false;
    if (action === "discard") return true;
    if (action !== "save" || !(await saveEditor(current))) return false;
    const saved = currentTab(tab, session);
    return !!saved && !saved.saving && saved.content === saved.savedContent;
  }

  async function replaceOpenFile(
    entry: { name?: string; path: string; size?: number; modified?: number | null },
    mode: string,
    session: PreviewSession,
  ): Promise<SftpOpenTab | null> {
    const previous = openFile.value;
    const request = ++openRequest;
    if (!(await confirmReplace(previous))) return null;
    if (request !== openRequest || (previous && !currentTab(previous, session))) return null;
    // 脏检查弹窗等待期间会话可能已切换（会话 watch 已清空 openFile）：
    // 此时再挂新 tab 会停在加载态且属于旧会话，直接放弃
    if (isStaleSession(session)) return null;
    const tab = createTab(entry, mode);
    openFile.value = tab;
    return tab;
  }

  // 预览始终进入预览模式（文本亦如此，经"转编辑"按钮或双击进编辑器），
  // 不再按扩展名把可编辑文本分流到 openEditor。
  async function openPreview(entries: unknown) {
    const list: Array<
      { path?: string; kind?: string; name?: string; size?: number } | null | undefined
    > = Array.isArray(entries) ? entries : [entries as any];
    const file = list.findLast((entry) => entry?.path && entry.kind !== "dir");
    if (!file) return;

    const session = currentSession();
    if (!session || isStaleSession(session)) return;

    const tab = await replaceOpenFile(
      file as { path: string; name?: string; size?: number },
      "preview",
      session,
    );
    if (!tab) return;
    await loadPreviewTab(tab, session);
  }

  async function openEditor(
    entry:
      | { path?: string; kind?: string; name?: string; size?: number; modified?: number | null }
      | null
      | undefined,
  ) {
    if (!entry?.path || entry.kind === "dir") return;

    const existing = openFile.value;
    if (existing?.path === entry.path) {
      if (existing.mode !== "edit") {
        await convertToEdit();
        return;
      }
      if (existing.contentLoaded || existing.loading) return;
    }

    const session = currentSession();
    if (!session || isStaleSession(session)) return;

    const tab = await replaceOpenFile(
      entry as { path: string; name?: string; size?: number },
      "edit",
      session,
    );
    if (!tab) return;

    await loadEditor(tab, session);
  }

  // saveEditor/convertToEdit 自身会先 patchTab（saving/loading 置位）替换 openFile，
  // 之后的守卫不能再按对象同一性判断——按稳定 id 识别同一打开实例的最新版本，
  // 同时仍能拦住"被替换成别的文件"、同路径重开和会话切换。
  function currentTab(
    tab: SftpOpenTab | null | undefined,
    session?: { connectionId?: string | null; sessionId?: string | null } | null,
  ): SftpOpenTab | null {
    const current = openFile.value;
    return isSameOpenFile(current, tab) && !isStaleSession(session) ? current : null;
  }

  async function convertToEdit() {
    const tab = openFile.value;
    if (!tab || tab.mode === "edit" || !tab.editable || tab.tooLarge || tab.loading) {
      return false;
    }

    const session = currentSession();
    if (!session || isStaleSession(session)) return false;
    patchTab(tab, { loading: true, error: "" });
    return loadEditor(tab, session);
  }

  async function loadEditor(tab: SftpOpenTab, session: PreviewSession) {
    try {
      const { connectionId, sessionId } = session;
      const stat = await statRemoteSftpFile(connectionId, sessionId, tab.path, false);
      if (!currentTab(tab, session)) return false;
      const content = await readRemoteSftpFile(connectionId, sessionId, tab.path);
      const current = currentTab(tab, session);
      if (!current) return false;
      release();
      patchTab(current, {
        mode: "edit",
        content,
        contentLoaded: true,
        savedContent: content,
        source: null,
        blob: null,
        ...statPatch(stat, current),
        loading: false,
        error: "",
      });
      return true;
    } catch (error) {
      const current = currentTab(tab, session);
      if (!current) return false;
      patchTab(current, {
        contentLoaded: false,
        loading: false,
        error: `${t("sftp.editor.openFailed")}: ${safeMessage(error)}`,
      });
      return false;
    }
  }

  async function saveEditor(tab: SftpOpenTab | null = openFile.value) {
    if (!tab || tab.mode !== "edit" || !tab.contentLoaded || tab.loading || tab.saving) {
      return false;
    }

    const session = currentSession();
    if (!session || isStaleSession(session)) return false;
    if (!isCurrent(tab, session)) return false;
    patchTab(tab, { saving: true, error: "" });

    try {
      const latest = await statRemoteSftpFile(
        session.connectionId,
        session.sessionId,
        tab.path,
        false,
      );
      let current = currentTab(tab, session);
      if (!current) return false;
      if (
        current.modified != null &&
        latest?.modified != null &&
        latest.modified !== current.modified &&
        !(await requestOverwriteAction({ kind: "overwrite", tab: current }))
      ) {
        current = currentTab(tab, session);
        if (!current) return false;
        patchTab(current, { saving: false });
        return false;
      }

      current = currentTab(tab, session);
      if (!current) return false;
      const content = current.content;
      const saved = await writeRemoteSftpFile(
        session.connectionId,
        session.sessionId,
        current.path,
        content,
      );
      current = currentTab(tab, session);
      if (!current) return false;
      const modified = saved?.modified ?? latest?.modified ?? current.modified;
      patchTab(current, {
        savedContent: content,
        size: saved?.size ?? current.size,
        modified,
        saving: false,
        error: "",
      });
      // 写入已经成功，目录刷新失败不能让用户误以为需要再次覆盖远端文件。
      try {
        await refreshCurrentDirectoryIncremental();
      } catch (error) {
        sftpEditorLogger.warn("directory.refresh.failed", error);
      }
      return !!currentTab(tab, session);
    } catch (error) {
      const current = currentTab(tab, session);
      if (!current) return false;
      patchTab(current, {
        saving: false,
        error: `${t("sftp.editor.saveFailed")}: ${safeMessage(error)}`,
      });
      return false;
    }
  }

  async function closeEditor(tab: SftpOpenTab | null = openFile.value) {
    if (!tab) return false;
    if (!(await confirmReplace(tab))) return false;
    // 保存会经 patchTab 替换对象，因此按稳定 id 关闭；同路径已重开时不得关闭新实例。
    if (!isSameOpenFile(openFile.value, tab)) return false;
    ++openRequest;
    openFile.value = null;
    return true;
  }

  function updateEditorContent(content: string) {
    const tab = openFile.value;
    if (!tab || tab.mode !== "edit" || !tab.contentLoaded) return;
    if (tab.content !== content) patchTab(tab, { content });
  }

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      release();
      setDisposed(true);
    });
  }

  // 重连、换连接或 SFTP 能力失效后，打开的文件属于已失效的旧会话：继续保留会让
  // 保存经 currentSession() 写入新会话的同路径文件（跨会话写），且加载中的 tab 永远
  // 停在加载态。直接丢弃；在途的加载/保存由 isCurrent 守卫自然失效。
  watch(
    [
      () => props.connection?.id,
      () => props.sessionId,
      () => Boolean(props.connection?.capabilities?.sftp),
    ],
    () => {
      openFile.value = null;
    },
  );

  return {
    closeEditor,
    convertToEdit,
    openEditor,
    openFile,
    openPreview,
    saveEditor,
    updateEditorContent,
  };
}
