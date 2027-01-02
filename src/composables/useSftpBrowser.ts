import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {
  createRemoteSftpDir,
  createRemoteSftpFile,
  deleteRemoteSftp,
  listRemoteSftp,
  renameRemoteSftp,
} from "../services/sftp.ts";
import { normalizeRemotePath } from "./sftpDragNavigation.ts";
import {
  NAME_CONFLICT_ACTION,
  remoteNameFromPath,
  resolveNameConflict,
} from "./sftpRemoteOperations.ts";
import { createSftpSessionScope } from "./sftpSessionScope.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.sftp.browser");

interface RemoteFileEntry {
  name: string;
  path: string;
  kind?: string;
  size?: number;
  modified?: number | null;
}

function sameRemoteEntry(previous: RemoteFileEntry, next: RemoteFileEntry): boolean {
  return (
    previous.name === (next.name || remoteNameFromPath(next.path)) &&
    normalizeRemotePath(previous.path) === normalizeRemotePath(next.path) &&
    previous.kind === next.kind &&
    Number(previous.size || 0) === Number(next.size || 0) &&
    (previous.modified ?? null) === (next.modified ?? null)
  );
}

function pathCrumbsFor(path: string) {
  if (path === ".") return [{ label: ".", path: "." }];
  const absolute = path.startsWith("/");
  const parts = path.split("/").filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = absolute
    ? [{ label: "/", path: "/" }]
    : [];
  let current = "";
  for (const part of parts) {
    current = absolute
      ? `${current}/${part}`.replace(/^\/+/, "/")
      : current
        ? `${current}/${part}`
        : part;
    crumbs.push({ label: part, path: current || "/" });
  }
  return crumbs.length ? crumbs : [{ label: path, path }];
}

export function useSftpBrowser({
  props,
  t,
  closeContextMenu = () => {},
  requestRenameConflictAction = () => Promise.resolve("cancel"),
  sessionScope = null,
}: {
  props: { connection?: any; sessionId?: string | null; workingDirectory?: string };
  t: (key: string, params?: Record<string, unknown>) => string;
  closeContextMenu?: () => void;
  requestRenameConflictAction?: (request: {
    name?: string;
    entry?: any;
    sourceEntry?: unknown;
  }) => Promise<string>;
  sessionScope?: ReturnType<typeof createSftpSessionScope> | null;
}) {
  const remotePath = ref(".");
  const remoteParent = ref("");
  // 大列表/集合只在整体替换时触发更新（写入点均为 .value 赋新值），
  // 用 shallowRef 避免对成百上千个 entry 做深度响应式代理。
  const remoteFiles = shallowRef<RemoteFileEntry[]>([]);
  const remoteQuery = ref("");
  const selectedNames = shallowRef<Set<string>>(new Set());
  const loading = ref(false);
  const pathLoading = ref(false);
  const errorMessage = ref("");
  const editingPath = ref(false);
  const editablePath = ref("");
  const pathInput = ref<HTMLInputElement | null>(null);
  const inlineEditInput = ref<HTMLInputElement | HTMLInputElement[] | null>(null);
  const inlineEdit = ref<{
    active: boolean;
    mode: string;
    originalPath: string;
    originalName: string;
    originalKind?: string;
    value: string;
    committing: boolean;
  }>({
    active: false,
    mode: "",
    originalPath: "",
    originalName: "",
    originalKind: "dir",
    value: "",
    committing: false,
  });
  const deleteDialog = ref<{
    open: boolean;
    entries: RemoteFileEntry[];
    deleting: boolean;
  }>({
    open: false,
    entries: [],
    deleting: false,
  });

  let remoteRequestId = 0;

  const { currentSession, isDisposed, isStaleSession, setDisposed } =
    sessionScope || createSftpSessionScope(props);

  const filteredRemoteFiles = computed(() => {
    const query = remoteQuery.value.trim().toLowerCase();
    if (!query) return remoteFiles.value;
    return remoteFiles.value.filter((entry) => entry.name.toLowerCase().includes(query));
  });
  const remoteFileByName = computed(
    () => new Map(remoteFiles.value.map((entry) => [entry.name, entry])),
  );
  const creatingFolder = computed(
    () => inlineEdit.value.active && inlineEdit.value.mode === "create-dir",
  );
  const creatingEntry = computed(
    () => inlineEdit.value.active && ["create-dir", "create-file"].includes(inlineEdit.value.mode),
  );
  const selectedEntries = computed(() => {
    if (!selectedNames.value.size) return [];
    const entries: RemoteFileEntry[] = [];
    const byName = remoteFileByName.value;
    for (const name of selectedNames.value) {
      const entry = byName.get(name);
      if (entry) entries.push(entry);
    }
    return entries;
  });
  const selectedEntry = computed(() => selectedEntries.value[0] || null);
  const canDownload = computed(() => selectedEntries.value.length === 1);
  const pathCrumbs = computed(() => pathCrumbsFor(remotePath.value));

  function clearSelection() {
    selectedNames.value = new Set();
  }

  function normalizeEntry(entry: RemoteFileEntry): RemoteFileEntry {
    return {
      ...entry,
      name: entry.name || remoteNameFromPath(entry.path),
    };
  }

  function reconcileRemoteEntries(entries: RemoteFileEntry[]) {
    const previous = remoteFiles.value;
    // 保留未变化的前缀，常规轮询无需分配索引或替换列表。
    let start = 0;
    while (
      start < previous.length &&
      start < entries.length &&
      sameRemoteEntry(previous[start], entries[start])
    )
      start++;
    if (start === previous.length && start === entries.length) return;

    const next = previous.slice(0, start);
    for (let i = start; i < entries.length; i++) {
      const entry = entries[i];
      const old = previous[i];
      next.push(old && sameRemoteEntry(old, entry) ? old : normalizeEntry(entry));
    }
    remoteFiles.value = next;
    if (selectedNames.value.size) {
      const retained = [...selectedNames.value].filter((name) => remoteFileByName.value.has(name));
      if (retained.length !== selectedNames.value.size) selectedNames.value = new Set(retained);
    }
  }

  async function refreshCurrentDirectoryIncremental(
    options: { suppressError?: boolean; preserveEntries?: boolean } = {},
  ) {
    return refreshRemote(remotePath.value || ".", {
      ...options,
      incremental: true,
      preserveEntries: true,
      suppressError: options.suppressError ?? true,
    });
  }

  function selectEntry(entry: RemoteFileEntry, event?: { ctrlKey?: boolean; metaKey?: boolean }) {
    if (inlineEdit.value.active) return;
    if (event?.ctrlKey || event?.metaKey) {
      const next = new Set(selectedNames.value);
      if (next.has(entry.name)) next.delete(entry.name);
      else next.add(entry.name);
      selectedNames.value = next;
      return;
    }
    if (selectedNames.value.has(entry.name)) {
      selectedNames.value = new Set();
      return;
    }
    selectedNames.value = new Set([entry.name]);
  }

  function uniqueEntryName(base: string) {
    const existing = remoteFileByName.value;
    if (!existing.has(base)) return base;
    let index = 2;
    while (existing.has(`${base}-${index}`)) index += 1;
    return `${base}-${index}`;
  }

  function selectInlineEditText() {
    const input = Array.isArray(inlineEditInput.value)
      ? inlineEditInput.value[0]
      : inlineEditInput.value;
    if (!input) return;
    input.focus();
    const value = input.value;
    if (inlineEdit.value.mode === "rename" && inlineEdit.value.originalKind !== "dir") {
      const dot = value.lastIndexOf(".");
      if (dot > 0) {
        input.setSelectionRange(0, dot);
        return;
      }
    }
    input.select();
  }

  function startCreateFolder() {
    if (!props.connection || inlineEdit.value.active) return;
    closeContextMenu();
    inlineEdit.value = {
      active: true,
      mode: "create-dir",
      originalPath: "",
      originalName: "",
      originalKind: "dir",
      value: uniqueEntryName(t("sftp.newFolderDefault")),
      committing: false,
    };
    clearSelection();
    nextTick(selectInlineEditText);
  }

  function startCreateFile() {
    if (!props.connection || inlineEdit.value.active) return;
    closeContextMenu();
    inlineEdit.value = {
      active: true,
      mode: "create-file",
      originalPath: "",
      originalName: "",
      originalKind: "file",
      value: uniqueEntryName(t("sftp.newFileDefault")),
      committing: false,
    };
    clearSelection();
    nextTick(selectInlineEditText);
  }

  function startRenameEntry(entry: RemoteFileEntry | null = selectedEntry.value) {
    if (!entry || !props.connection || inlineEdit.value.active) return;
    closeContextMenu();
    selectedNames.value = new Set([entry.name]);
    inlineEdit.value = {
      active: true,
      mode: "rename",
      originalPath: entry.path,
      originalName: entry.name,
      originalKind: entry.kind,
      value: entry.name,
      committing: false,
    };
    nextTick(selectInlineEditText);
  }

  function cancelInlineEdit() {
    inlineEdit.value = {
      active: false,
      mode: "",
      originalPath: "",
      originalName: "",
      originalKind: "dir",
      value: "",
      committing: false,
    };
  }

  async function commitInlineEdit() {
    if (!inlineEdit.value.active || inlineEdit.value.committing || !props.connection) return;
    const session = currentSession(remotePath.value);
    if (!session) return;
    const edit = inlineEdit.value;
    if (edit.mode === "rename" && edit.value === edit.originalName) {
      cancelInlineEdit();
      return;
    }
    const nextName = edit.value.trim();
    if (!nextName) {
      cancelInlineEdit();
      return;
    }
    if (nextName.includes("/") || nextName.includes("\\")) {
      errorMessage.value = t("sftp.invalidName");
      nextTick(selectInlineEditText);
      return;
    }
    if (edit.mode === "rename" && nextName === edit.originalName) {
      cancelInlineEdit();
      return;
    }

    inlineEdit.value = { ...edit, value: nextName, committing: true };
    try {
      if (edit.mode === "create-dir") {
        await createRemoteSftpDir(session.connectionId, session.sessionId, session.path, nextName);
      } else if (edit.mode === "create-file") {
        await createRemoteSftpFile(session.connectionId, session.sessionId, session.path, nextName);
      } else if (edit.mode === "rename") {
        let conflictAction = NAME_CONFLICT_ACTION.CREATE;
        const currentEntry = remoteFileByName.value.get(edit.originalName);
        const conflict = await resolveNameConflict({
          sourcePath: edit.originalPath,
          sourceEntry: currentEntry || null,
          targetFileByName: remoteFileByName.value,
          targetName: nextName,
          requestConflictAction: requestRenameConflictAction,
          defaultAction: NAME_CONFLICT_ACTION.CREATE,
          skipAction: NAME_CONFLICT_ACTION.CANCEL,
        });
        conflictAction = conflict.action;
        if (isStaleSession(session)) return;
        if (conflict.cancelled) {
          inlineEdit.value = { ...inlineEdit.value, committing: false };
          nextTick(selectInlineEditText);
          return;
        }
        await renameRemoteSftp(
          session.connectionId,
          session.sessionId,
          edit.originalPath,
          session.path,
          nextName,
          conflictAction,
        );
      }
      if (isStaleSession(session)) return;
      cancelInlineEdit();
      await refreshCurrentDirectoryIncremental({ suppressError: false });
    } catch (error) {
      if (isStaleSession(session)) return;
      errorMessage.value = String((error as { message?: string } | null)?.message || error);
      inlineEdit.value = { ...inlineEdit.value, committing: false };
      nextTick(selectInlineEditText);
    }
  }

  function startPathEdit() {
    if (editingPath.value) return;
    editablePath.value = remotePath.value;
    editingPath.value = true;
    nextTick(() => {
      pathInput.value?.focus();
      pathInput.value?.select();
    });
  }

  function cancelPathEdit() {
    editablePath.value = remotePath.value;
    editingPath.value = false;
  }

  function submitPathEdit() {
    if (!editingPath.value) return;
    const nextPath = editablePath.value.trim();
    editingPath.value = false;
    if (nextPath && nextPath !== remotePath.value) {
      void refreshRemote(nextPath);
    }
  }

  function remoteSessionKey() {
    return `${props.connection?.id || ""}:${props.sessionId || ""}`;
  }

  async function initializeRemotePath() {
    const sessionKey = remoteSessionKey();
    if (sessionKey === ":") return null;
    const path = props.workingDirectory || remotePath.value || ".";
    const requestPromise = refreshRemote(path, { pathLoading: true, suppressError: true });
    const requestId = remoteRequestId;
    const loaded = await requestPromise;
    if (
      loaded !== false ||
      requestId !== remoteRequestId ||
      sessionKey !== remoteSessionKey() ||
      isDisposed()
    ) {
      return loaded;
    }
    return refreshRemote(".", { pathLoading: true });
  }

  function createRemoteRequest(path: string) {
    const session = currentSession(path);
    if (!session) return null;
    return { ...session, id: ++remoteRequestId };
  }

  function isStaleRemoteRequest(
    request: ReturnType<typeof createRemoteRequest> | null | undefined,
  ) {
    return !request || request.id !== remoteRequestId || isStaleSession(request);
  }

  async function refreshRemote(
    path = remotePath.value || ".",
    options: {
      preserveEntries?: boolean;
      pathLoading?: boolean;
      incremental?: boolean;
      suppressError?: boolean;
    } = {},
  ): Promise<boolean | null> {
    const request = createRemoteRequest(path);
    if (!request) return null;
    logger.debug("remote.refresh.start", {
      path,
      connectionId: request.connectionId,
      sessionId: request.sessionId,
    });

    const preserveEntries = options.preserveEntries === true;
    loading.value = !preserveEntries;
    pathLoading.value = options.pathLoading === true;
    errorMessage.value = "";
    try {
      const result = await listRemoteSftp(request.connectionId, request.sessionId, request.path);
      if (isStaleRemoteRequest(request)) return null;

      remotePath.value = result.path || request.path;
      remoteParent.value = result.parent || "";
      const entries = Array.isArray(result.entries) ? result.entries : [];
      if (options.incremental) {
        reconcileRemoteEntries(entries);
      } else {
        remoteFiles.value = entries.map(normalizeEntry);
        clearSelection();
      }
      return true;
    } catch (error) {
      if (isStaleRemoteRequest(request)) return null;
      if (!options.suppressError) {
        errorMessage.value = String((error as { message?: string } | null)?.message || error);
      }
      return false;
    } finally {
      if (request.id === remoteRequestId) {
        loading.value = false;
        pathLoading.value = false;
      }
    }
  }

  function openEntry(entry: RemoteFileEntry) {
    if (entry.kind === "dir") {
      void refreshRemote(entry.path);
    } else {
      selectedNames.value = new Set([entry.name]);
    }
  }

  function requestDeleteEntries(entries: RemoteFileEntry[]) {
    if (!entries.length || !props.connection) return;
    closeContextMenu();
    deleteDialog.value = {
      open: true,
      entries: [...entries],
      deleting: false,
    };
  }

  function closeDeleteDialog() {
    if (deleteDialog.value.deleting) return;
    // 保留 entries：退出动画仍在渲染删除列表，清空会导致内容先于弹壳消失
    deleteDialog.value = { ...deleteDialog.value, open: false };
  }

  async function confirmDeleteEntries() {
    const entries = deleteDialog.value.entries;
    if (!entries.length || !props.connection || deleteDialog.value.deleting) return;
    const session = currentSession(remotePath.value);
    if (!session) return;
    logger.info("remote.delete.requested", {
      count: entries.length,
      paths: entries.map((entry) => entry.path),
    });
    deleteDialog.value = { ...deleteDialog.value, deleting: true };
    let deleteError = "";
    try {
      await deleteRemoteSftp(
        session.connectionId,
        session.sessionId,
        entries.map((entry) => entry.path),
      );
    } catch (error) {
      deleteError = String((error as { message?: string } | null)?.message || error);
    }
    if (isStaleSession(session)) return;

    // 批量删除可能已部分成功；失败也要同步真实剩余项，且不能让刷新覆盖原始删除错误。
    deleteDialog.value = { ...deleteDialog.value, open: false, deleting: false };
    await refreshCurrentDirectoryIncremental({ suppressError: Boolean(deleteError) });
    if (deleteError) errorMessage.value = deleteError;
  }

  function resetBrowser() {
    remoteRequestId += 1;
    remotePath.value = ".";
    remoteParent.value = "";
    remoteQuery.value = "";
    remoteFiles.value = [];
    loading.value = false;
    pathLoading.value = false;
    errorMessage.value = "";
    editingPath.value = false;
    editablePath.value = "";
    deleteDialog.value = { ...deleteDialog.value, open: false, deleting: false };
    cancelInlineEdit();
    clearSelection();
  }

  onMounted(() => {
    setDisposed(false);
    void initializeRemotePath();
  });

  watch([() => props.connection?.id, () => props.sessionId], () => {
    resetBrowser();
    void initializeRemotePath();
  });

  onBeforeUnmount(() => {
    setDisposed(true);
    remoteRequestId += 1;
  });

  return {
    canDownload,
    cancelInlineEdit,
    cancelPathEdit,
    closeDeleteDialog,
    commitInlineEdit,
    confirmDeleteEntries,
    creatingEntry,
    creatingFolder,
    deleteDialog,
    editablePath,
    editingPath,
    errorMessage,
    filteredRemoteFiles,
    inlineEdit,
    inlineEditInput,
    loading,
    openEntry,
    pathCrumbs,
    pathInput,
    pathLoading,
    refreshRemote,
    refreshCurrentDirectoryIncremental,
    remoteFiles,
    remoteFileByName,
    remoteParent,
    remotePath,
    remoteQuery,
    requestDeleteEntries,
    selectEntry,
    selectedEntries,
    selectedEntry,
    selectedNames,
    startCreateFile,
    startCreateFolder,
    startPathEdit,
    startRenameEntry,
    submitPathEdit,
  };
}
