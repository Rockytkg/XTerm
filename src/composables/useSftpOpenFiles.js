import { createLogger } from "../utils/logger.js";
import { getCurrentInstance, onBeforeUnmount, shallowRef, watch } from "vue";
import {
  readRemoteSftpFile,
  readRemoteSftpFileBytes,
  statRemoteSftpFile,
  writeRemoteSftpFile,
} from "../services/sftp";
import { createSftpSessionScope } from "./sftpSessionScope";
import { remoteNameFromPath } from "./sftpRemoteOperations";
import {
  classifySftpPreview,
  PREVIEW_BINARY_MAX_BYTES,
  resolveSniffedPreview,
} from "../utils/filePreview";

function safeMessage(error) {
  if (typeof error === "string") return error;
  if (error?.message) return error.message;
  return String(error || "Unknown error");
}

// 单文件打开模型：openFile 为当前打开的预览/编辑文件，再次打开即替换（替换前做脏检查）。
const sftpEditorLogger = createLogger("frontend.sftp.editor");

export function useSftpOpenFiles({
  props,
  t,
  refreshCurrentDirectoryIncremental = () => {},
  requestDirtyAction = async () => "cancel",
  requestOverwriteAction = async () => false,
}) {
  // 必须是 shallowRef：tab 更新一律经 patchTab 整体替换，且 isCurrent 用对象同一性
  // 判断当前文件——深响应式的 ref 会让 openFile.value 返回 reactive 代理，代理 !== 原始
  // tab，所有异步结果都会被守卫静默丢弃（表现为永远"正在加载"）。
  const openFile = shallowRef(null);
  const { currentSession, isStaleSession, setDisposed } = createSftpSessionScope(props);
  let nextTabId = 0;
  let openRequest = 0;

  // 异步响应只在对应文件仍打开且会话未切换时生效，避免串文件/串会话写入
  function isCurrent(tab, session) {
    return openFile.value === tab && !isStaleSession(session);
  }

  function patchTab(tab, patch) {
    if (openFile.value !== tab) return;
    openFile.value = { ...tab, ...patch };
  }

  // patchTab 会保留稳定的打开实例 id；同路径关闭重开也是不同实例，旧异步结果不得落入新 tab。
  function isSameOpenFile(a, b) {
    return !!a && !!b && a.id === b.id;
  }

  // modified/mtime 用 ?? 回退：mtime 为 0（epoch）是合法值，|| 会错误回退
  function statPatch(stat, fallback = {}) {
    return {
      size: Number.isFinite(Number(stat?.size)) ? Number(stat.size) : (fallback.size ?? null),
      modified: stat?.modified ?? fallback.modified ?? null,
      mtime: stat?.modified ?? fallback.mtime ?? null,
    };
  }

  function createTab(entry, mode) {
    const { editable, mime, tooLarge } = classifySftpPreview({
      name: entry.name,
      size: entry.size,
    });
    return {
      id: ++nextTabId,
      path: entry.path,
      name: entry.name || remoteNameFromPath(entry.path),
      mode,
      editable,
      mime,
      content: "",
      contentLoaded: false,
      blob: null,
      savedContent: "",
      modified: entry.modified ?? null,
      loading: true,
      saving: false,
      error: "",
      tooLarge,
      size: Number.isFinite(Number(entry.size)) ? Number(entry.size) : null,
      mtime: entry.modified ?? null,
    };
  }

  async function loadTextContent(path, session, knownStat) {
    const stat =
      knownStat ?? (await statRemoteSftpFile(session.connectionId, session.sessionId, path, false));
    if (isStaleSession(session)) throw new Error("SFTP session changed");
    const content = await readRemoteSftpFile(session.connectionId, session.sessionId, path);
    return { content, stat };
  }

  async function loadPreviewTab(tab, session) {
    try {
      const stat = await statRemoteSftpFile(session.connectionId, session.sessionId, tab.path);
      if (!isCurrent(tab, session)) return;
      const meta = statPatch(stat, tab);
      // 类型判定以内容为准：魔数嗅探命中具体类型时 mime/editable 均以嗅探结果为准
      // （覆盖扩展名映射与"转编辑"入口）；否则维持扩展名判定并吸收无扩展名的嗅探结果。
      // 嗅探为文本时保持预览模式：内容包成文本 Blob 交给预览库的文本插件渲染，
      // editable 仅驱动"转编辑"入口，不再自动切换进编辑器。
      const sniffed = resolveSniffedPreview(tab.name, meta.size, stat?.mime);
      const mime = sniffed.mime || tab.mime;
      const weakTextMime = stat?.mime === "text/plain" ? stat.mime : "";
      const blobType = mime || weakTextMime;
      const tooLarge = Number(meta.size ?? 0) > PREVIEW_BINARY_MAX_BYTES;
      if (tooLarge) {
        patchTab(tab, {
          ...meta,
          mime,
          editable: sniffed.editable,
          tooLarge: true,
          loading: false,
        });
        return;
      }

      if (sniffed.editable) {
        const { content, stat: textStat } = await loadTextContent(tab.path, session, stat);
        if (!isCurrent(tab, session)) return;
        patchTab(tab, {
          ...statPatch(textStat, meta),
          blob: new Blob([content], { type: blobType || "text/plain" }),
          mime,
          editable: true,
          tooLarge: false,
          loading: false,
          error: "",
        });
        return;
      }
      const bytes = await readRemoteSftpFileBytes(
        session.connectionId,
        session.sessionId,
        tab.path,
      );
      if (!isCurrent(tab, session)) return;
      patchTab(tab, {
        ...meta,
        tooLarge: false,
        mime,
        editable: sniffed.editable,
        blob: new Blob([bytes], { type: blobType }),
        loading: false,
        error: "",
      });
    } catch (error) {
      if (!isCurrent(tab, session)) return;
      patchTab(tab, {
        loading: false,
        error: `${t("sftp.preview.loadFailed")}: ${safeMessage(error)}`,
      });
    }
  }

  // 替换/关闭当前文件前的脏检查：save 保存后继续，discard 直接继续，其余取消
  async function confirmReplace(tab) {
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

  async function replaceOpenFile(entry, mode, session) {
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
  async function openPreview(entries) {
    const files = (Array.isArray(entries) ? entries : [entries]).filter(
      (entry) => entry && entry.kind !== "dir" && entry.path,
    );
    if (!files.length) return;

    const session = currentSession();
    if (!session || isStaleSession(session)) return;

    const tab = await replaceOpenFile(files[files.length - 1], "preview", session);
    if (!tab) return;
    await loadPreviewTab(tab, session);
  }

  async function openEditor(entry) {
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

    const tab = await replaceOpenFile(entry, "edit", session);
    if (!tab) return;

    try {
      const { content, stat } = await loadTextContent(entry.path, session);
      if (!isCurrent(tab, session)) return;
      patchTab(tab, {
        content,
        contentLoaded: true,
        savedContent: content,
        ...statPatch(stat, { modified: entry.modified, mtime: entry.modified }),
        loading: false,
        error: "",
      });
    } catch (error) {
      if (!isCurrent(tab, session)) return;
      patchTab(tab, {
        contentLoaded: false,
        loading: false,
        error: `${t("sftp.editor.openFailed")}: ${safeMessage(error)}`,
      });
    }
  }

  // saveEditor/convertToEdit 自身会先 patchTab（saving/loading 置位）替换 openFile，
  // 之后的守卫不能再按对象同一性判断——按稳定 id 识别同一打开实例的最新版本，
  // 同时仍能拦住"被替换成别的文件"、同路径重开和会话切换。
  function currentTab(tab, session) {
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
    try {
      const { content, stat } = await loadTextContent(tab.path, session);
      const current = currentTab(tab, session);
      if (!current) return false;
      patchTab(current, {
        mode: "edit",
        content,
        contentLoaded: true,
        savedContent: content,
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

  async function saveEditor(tab = openFile.value) {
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
        mtime: modified,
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

  async function closeEditor(tab = openFile.value) {
    if (!tab) return false;
    if (!(await confirmReplace(tab))) return false;
    // 保存会经 patchTab 替换对象，因此按稳定 id 关闭；同路径已重开时不得关闭新实例。
    if (!isSameOpenFile(openFile.value, tab)) return false;
    ++openRequest;
    openFile.value = null;
    return true;
  }

  function updateEditorContent(content) {
    const tab = openFile.value;
    if (!tab || tab.mode !== "edit" || !tab.contentLoaded) return;
    if (tab.content !== content) patchTab(tab, { content });
  }

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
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
