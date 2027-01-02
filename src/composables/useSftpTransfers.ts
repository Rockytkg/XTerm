import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from "vue";
import {
  cancelSftpTransfer,
  chooseSftpDownloadPath,
  chooseSftpUploadFiles,
  listSftpTransfers,
  pauseSftpTransfer,
  resumeSftpTransfer,
  transferSftp,
  type SftpBackendTransfer,
  type SftpRemoteEntry,
  type SftpTransferRequest,
} from "../services/sftp.ts";
import { TERMINAL_EVENTS, observeTerminalEvent } from "../events/terminalEventBus.ts";
import {
  loadRemoteEntriesByName,
  NAME_CONFLICT_ACTION,
  resolveNameConflict,
} from "./sftpRemoteOperations.ts";
import { createSftpSessionScope } from "./sftpSessionScope.ts";
import { createDisposerGroup } from "../services/nativeEvents.ts";
import { createLogger } from "../utils/logger.ts";
import { errorMessage } from "../utils/errorReporter.ts";
import { createDebounced, createRafThrottle } from "../utils/schedulers.ts";
import { formatRate } from "../utils/formatBytes.ts";
import { createRuntimeId } from "../utils/runtimeIds.ts";
import { showToast } from "./useToasts.ts";

const logger = createLogger("frontend.sftp.transfers");

const ACTIVE_TRANSFER_STATUSES = new Set(["queued", "running", "pausing", "paused"]);
const TERMINAL_TRANSFER_STATUSES = new Set(["done", "failed", "canceled"]);
const MAX_TERMINAL_TRANSFERS = 50;

export interface SftpTransferListItem {
  id: string;
  name: string;
  direction: string;
  progress: number;
  status: string;
  transferred: number;
  total: number;
  speed: string;
  error: string;
  lastBytes: number;
  lastAt: number;
  eventRevision?: number;
}

interface SftpSessionRef {
  connectionId: string;
  sessionId: string;
  path?: string;
}

interface SftpSessionScopeLike {
  currentSession(path?: string): SftpSessionRef | null;
  isDisposed(): boolean;
  isStaleSession(session: SftpSessionRef | null | undefined): boolean;
  setDisposed(value: boolean): void;
}

interface SftpTransfersPropsLike {
  connection?: { id?: string } | null;
  sessionId?: string | null;
  visible?: boolean;
}

type TranslateFn = (key: string, params?: Record<string, unknown>) => string;

export interface UseSftpTransfersOptions {
  props: SftpTransfersPropsLike;
  remotePath: { value: string };
  clearDropTarget?: () => void;
  remoteFileByName?: { value: Map<string, unknown> };
  requestUploadConflictAction?: (context?: any) => Promise<any>;
  selectedEntry: { value: SftpRemoteEntry | null | undefined };
  selectedNames: { value: Set<any> };
  refreshCurrentDirectoryIncremental?: () => unknown;
  t: TranslateFn;
  sessionScope?: SftpSessionScopeLike | null;
}

interface RunTransferOptions {
  item: SftpTransferListItem;
  localPath: string;
  remotePath?: string;
  remoteParentPath?: string;
  remoteName?: string;
  uploadConflictAction?: string;
}

interface TransferProgressPayload {
  transferId: string;
  total?: number | string;
  transferred?: number | string;
  status?: string;
  error?: string | null;
  done?: boolean;
  eventRevision?: number;
}

function localFileName(path: string | null | undefined): string {
  return (
    String(path || "")
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || "upload"
  );
}

function makeTransferItem({
  name,
  direction,
}: {
  name: string;
  direction: string;
}): SftpTransferListItem {
  return {
    id: createRuntimeId(),
    name,
    direction,
    progress: 0,
    status: "running",
    transferred: 0,
    total: 0,
    speed: "0 B/s",
    error: "",
    lastBytes: 0,
    lastAt: Date.now(),
  };
}

function transferProgress(status: string, transferred: number, total: number): number {
  if (status === "done") return 100;
  return total > 0 ? Math.min(99.8, (transferred / total) * 100) : 0;
}

function withPatch(
  existing: SftpTransferListItem,
  patch: Partial<SftpTransferListItem>,
): SftpTransferListItem {
  for (const key of Object.keys(patch)) {
    const typedKey = key as keyof SftpTransferListItem;
    if (existing[typedKey] !== patch[typedKey]) return { ...existing, ...patch };
  }
  return existing;
}

function transferStatusLabel(status: string, t: TranslateFn): string {
  switch (status) {
    case "queued":
      return t("sftp.queued");
    case "pausing":
      return t("sftp.pausing");
    case "paused":
      return t("sftp.paused");
    case "done":
      return t("sftp.transferDone");
    case "canceled":
      return t("sftp.canceled");
    case "failed":
      return t("sftp.failed");
    default:
      return "";
  }
}

export function useSftpTransfers({
  props,
  remotePath,
  clearDropTarget = () => {},
  remoteFileByName = { value: new Map<string, unknown>() },
  requestUploadConflictAction = () => Promise.resolve(NAME_CONFLICT_ACTION.OVERWRITE),
  selectedEntry,
  selectedNames,
  refreshCurrentDirectoryIncremental = () => {},
  t,
  sessionScope = null,
}: UseSftpTransfersOptions) {
  const scope: SftpSessionScopeLike = sessionScope || createSftpSessionScope(props);
  const currentSession = (): SftpSessionRef | null => scope.currentSession();
  const isDisposed = (): boolean => scope.isDisposed();
  const isStaleSession = (session: SftpSessionRef | null | undefined): boolean =>
    scope.isStaleSession(session);
  const setDisposed = (value: boolean): void => scope.setDisposed(value);
  const transfers = shallowRef<SftpTransferListItem[]>([]);
  const activeTransfers = computed(
    () => transfers.value.filter((item) => ACTIVE_TRANSFER_STATUSES.has(item.status)).length,
  );
  const completedTransfers = computed(
    () => transfers.value.filter((item) => item.status === "done").length,
  );

  const disposers = createDisposerGroup();
  let pendingTransferListRequests = 0;
  let progressEventRevision = 0;
  // 新任务在启动前已入列；只有恢复任务在列表快照前到达的事件需要暂存。
  const pendingProgressPayloads = new Map<string, TransferProgressPayload>();
  const flushProgressPayloads = createRafThrottle(() => {
    const payloads = [...pendingProgressPayloads.values()];
    pendingProgressPayloads.clear();
    const batch = applyProgressBatch(transfers.value, payloads);
    if (pendingTransferListRequests > 0) {
      const appliedIds = new Set(batch.appliedIds);
      for (const payload of payloads) {
        if (!appliedIds.has(payload.transferId)) {
          pendingProgressPayloads.set(payload.transferId, payload);
        }
      }
    }
    if (!batch.changed) return;
    transfers.value = batch.enteredTerminal ? pruneTerminalList(batch.items) : batch.items;
  });

  // 批量上传会在短时间内连续完成多个文件，合并增量刷新请求。
  const scheduleIncrementalRefresh = createDebounced(() => {
    void refreshCurrentDirectoryIncremental();
  }, 500);

  function updateTransferItem(
    id: string,
    patch: Partial<SftpTransferListItem>,
    index = transfers.value.findIndex((item) => item.id === id),
  ): void {
    // 通过替换数组触发 ref 更新；无变化的补丁直接跳过，避免无效重渲染与 GC 开销。
    if (index < 0) return;
    const existing = transfers.value[index];
    const updated = withPatch(existing, patch);
    if (updated === existing) return;
    const next = [...transfers.value];
    next[index] = updated;
    const entersTerminal =
      patch.status &&
      TERMINAL_TRANSFER_STATUSES.has(patch.status) &&
      !TERMINAL_TRANSFER_STATUSES.has(existing.status);
    transfers.value = entersTerminal ? pruneTerminalList(next) : next;
  }

  // 终态条目只保留最近若干条，避免长时间会话里传输列表无限增长；
  // 列表按新到旧排列，超出部分从尾部淘汰，进行中的传输不受影响
  function pruneTerminalList(list: SftpTransferListItem[]): SftpTransferListItem[] {
    let terminalSeen = 0;
    const next = list.filter((item) => {
      if (!TERMINAL_TRANSFER_STATUSES.has(item.status)) return true;
      terminalSeen += 1;
      return terminalSeen <= MAX_TERMINAL_TRANSFERS;
    });
    return next.length === list.length ? list : next;
  }

  function removeTransferItem(id: string): void {
    pendingProgressPayloads.delete(id);
    const index = transfers.value.findIndex((item) => item.id === id);
    if (index < 0) return;
    const next = [...transfers.value];
    next.splice(index, 1);
    transfers.value = next;
  }

  function showTransferError(error: unknown, name = ""): void {
    const message = errorMessage(error);
    showToast({
      type: "error",
      title: t("sftp.failed"),
      message: name ? `${name}: ${message}` : message,
    });
  }

  async function runTransfer({
    item,
    localPath,
    remotePath: targetRemotePath,
    remoteParentPath,
    remoteName,
    uploadConflictAction = NAME_CONFLICT_ACTION.CREATE,
  }: RunTransferOptions): Promise<void> {
    const session = currentSession();
    if (isDisposed() || !session) return;
    logger.info(
      "transfer.run.started",
      item.direction,
      item.name,
      "->",
      targetRemotePath || `${remoteParentPath}/${remoteName}`,
    );
    const request: SftpTransferRequest = {
      connectionId: session.connectionId,
      sessionId: session.sessionId,
      transferId: item.id,
      direction: item.direction,
      localPath,
    };
    if (item.direction === "upload") {
      request.remoteParentPath = remoteParentPath;
      request.remoteName = remoteName;
      request.uploadConflictAction = uploadConflictAction;
    } else {
      request.remotePath = targetRemotePath;
    }
    transfers.value = [item, ...transfers.value];
    try {
      await transferSftp(request);
    } catch (error) {
      if (isDisposed()) return;
      const current = transfers.value.find((transfer) => transfer.id === item.id);
      if (current && !TERMINAL_TRANSFER_STATUSES.has(current.status)) {
        removeTransferItem(item.id);
      }
      logger.error("transfer.run.failed", error);
      showTransferError(error, item.name);
    }
  }

  function transferItemFromBackend(item: SftpBackendTransfer): SftpTransferListItem {
    const total = Number(item.total || 0);
    const transferred = Number(item.transferred || 0);
    const status = item.status || "paused";
    return {
      id: item.transferId,
      name: item.name || "",
      direction: item.direction || "",
      progress: transferProgress(status, transferred, total),
      status,
      transferred,
      total,
      speed: transferStatusLabel(status, t) || "0 B/s",
      error: status === "canceled" ? "" : item.error || "",
      lastBytes: transferred,
      lastAt: Date.now(),
    };
  }

  async function refreshTransferList(): Promise<void> {
    if (!props.connection?.id || !props.sessionId) return;
    const connectionId = props.connection.id;
    const sessionId = props.sessionId;
    const eventRevisionAtRequest = progressEventRevision;
    const itemsAtRequest = new Map(transfers.value.map((item) => [item.id, item]));
    pendingTransferListRequests += 1;
    try {
      const backendTransfers = await listSftpTransfers(connectionId, sessionId);
      if (isDisposed() || props.connection?.id !== connectionId || props.sessionId !== sessionId) {
        return;
      }
      flushProgressPayloads.flush();
      const merged = new Map<string, SftpTransferListItem>(
        transfers.value.map((item) => [item.id, item]),
      );
      for (const backendItem of backendTransfers || []) {
        const next = transferItemFromBackend(backendItem);
        const current = merged.get(next.id);
        const previous = itemsAtRequest.get(next.id);
        if (previous && !current) continue;
        const changedSinceRequest = previous && current !== previous;
        const receivedNewerEvent = current && (current.eventRevision || 0) > eventRevisionAtRequest;
        const snapshotIsOlder =
          current &&
          (TERMINAL_TRANSFER_STATUSES.has(current.status) ||
            next.transferred < current.transferred ||
            next.total < current.total);
        if (current && (changedSinceRequest || receivedNewerEvent || snapshotIsOlder)) continue;
        merged.set(next.id, { ...(current || next), ...next });
      }
      const batch = applyProgressBatch([...merged.values()], pendingProgressPayloads.values());
      for (const id of batch.appliedIds) pendingProgressPayloads.delete(id);
      transfers.value = pruneTerminalList(batch.items);
    } catch (error) {
      logger.debug("transfer-list.refresh.failed", error);
    } finally {
      pendingTransferListRequests -= 1;
      if (pendingTransferListRequests === 0) {
        flushProgressPayloads.cancel();
        pendingProgressPayloads.clear();
      }
    }
  }

  function restoreTransferControl(
    id: string,
    pendingItem: SftpTransferListItem | undefined,
    restorePatch: Partial<SftpTransferListItem>,
    error: unknown,
  ): void {
    const current = transfers.value.find((transfer) => transfer.id === id);
    if (current && !TERMINAL_TRANSFER_STATUSES.has(current.status)) {
      updateTransferItem(id, {
        ...(current === pendingItem ? restorePatch : {}),
        error: errorMessage(error),
      });
    }
    showTransferError(error, current?.name || pendingItem?.name);
  }

  async function pauseTransfer(id: string): Promise<void> {
    if (isDisposed()) return;
    const item = transfers.value.find((transfer) => transfer.id === id);
    if (!item || !ACTIVE_TRANSFER_STATUSES.has(item.status)) return;
    updateTransferItem(id, { status: "pausing", speed: t("sftp.pausing") });
    const pendingItem = transfers.value.find((transfer) => transfer.id === id);
    try {
      await pauseSftpTransfer(id);
    } catch (error) {
      if (isDisposed()) return;
      restoreTransferControl(id, pendingItem, { status: item.status, speed: item.speed }, error);
    }
  }

  async function resumeTransfer(id: string): Promise<void> {
    if (isDisposed()) return;
    const item = transfers.value.find((transfer) => transfer.id === id);
    if (!item || item.status !== "paused") return;
    updateTransferItem(id, {
      status: "running",
      speed: "0 B/s",
      error: "",
      lastBytes: item.transferred,
      lastAt: Date.now(),
    });
    const pendingItem = transfers.value.find((transfer) => transfer.id === id);
    try {
      await resumeSftpTransfer(id);
    } catch (error) {
      if (isDisposed()) return;
      restoreTransferControl(
        id,
        pendingItem,
        {
          status: item.status,
          speed: item.speed,
          lastBytes: item.lastBytes,
          lastAt: item.lastAt,
        },
        error,
      );
    }
  }

  async function cancelTransfer(id: string): Promise<void> {
    if (isDisposed()) return;
    const item = transfers.value.find((transfer) => transfer.id === id);
    if (!item || TERMINAL_TRANSFER_STATUSES.has(item.status)) return;
    try {
      await cancelSftpTransfer(id);
    } catch (error) {
      if (isDisposed()) return;
      restoreTransferControl(id, item, { status: item.status, speed: item.speed }, error);
    }
  }

  async function startDownload(
    entry: SftpRemoteEntry | null | undefined = selectedEntry.value,
  ): Promise<void> {
    const session = currentSession();
    if (!entry || !session) return;

    let localPath: string | null;
    try {
      localPath = await chooseSftpDownloadPath({
        defaultFileName: entry.name,
        kind: entry.kind,
        title: t("sftp.chooseDownloadTitle"),
      });
    } catch (error) {
      if (!isDisposed() && !isStaleSession(session)) showTransferError(error, entry.name);
      return;
    }
    if (isDisposed() || !localPath || isStaleSession(session)) return;

    await runTransfer({
      item: makeTransferItem({ name: entry.name, direction: "download" }),
      localPath,
      remotePath: entry.path,
    });
  }

  async function uploadLocalPaths(
    paths: string[] | null | undefined,
    targetDirectory = remotePath.value,
    session: SftpSessionRef | null = currentSession(),
  ): Promise<void> {
    const normalized = (Array.isArray(paths) ? paths : []).filter(Boolean);
    if (!session || !normalized.length) return;
    if (isDisposed() || isStaleSession(session)) {
      clearDropTarget();
      return;
    }

    const currentDirectory = remotePath.value;
    let targetFileByName: Map<string, any>;
    try {
      targetFileByName =
        targetDirectory === currentDirectory
          ? remoteFileByName.value
          : await loadRemoteEntriesByName({
              connectionId: session.connectionId,
              sessionId: session.sessionId,
              path: targetDirectory,
            });
    } catch (error) {
      // 拉取目录失败不能当作无同名文件直接覆盖上传：提示错误并中止本次上传。
      logger.debug("upload-target.remote-files.load.failed", error);
      if (!isDisposed() && !isStaleSession(session)) showTransferError(error);
      clearDropTarget();
      return;
    }
    if (isStaleSession(session)) {
      clearDropTarget();
      return;
    }
    const uploads: Array<{
      localPath: string;
      name: string;
      remoteParentPath: string;
      uploadConflictAction: string;
    }> = [];
    const uploadTargetNames = new Set<string>();
    for (const localPath of normalized) {
      const name = localFileName(localPath);
      const existing = targetFileByName.get(name);
      let uploadConflictAction: string = NAME_CONFLICT_ACTION.CREATE;
      if (existing) {
        const conflict = await resolveNameConflict({
          sourcePath: "",
          targetFileByName,
          targetName: name,
          requestConflictAction: requestUploadConflictAction,
          defaultAction: NAME_CONFLICT_ACTION.CREATE,
          skipAction: NAME_CONFLICT_ACTION.SKIP,
        });
        if (isStaleSession(session)) {
          clearDropTarget();
          return;
        }
        uploadConflictAction = conflict.action;
        if (conflict.skipped) continue;
      }
      if (uploadTargetNames.has(name)) {
        showToast({
          type: "error",
          title: t("sftp.failed"),
          message: t("sftp.uploadDuplicateTarget", { name }),
        });
        continue;
      }
      uploadTargetNames.add(name);
      uploads.push({
        localPath,
        name,
        remoteParentPath: targetDirectory,
        uploadConflictAction,
      });
    }
    if (!uploads.length) {
      clearDropTarget();
      return;
    }

    await Promise.all(
      uploads.map(({ localPath, name, remoteParentPath, uploadConflictAction }) => {
        return runTransfer({
          item: makeTransferItem({ name, direction: "upload" }),
          localPath,
          remoteParentPath,
          remoteName: name,
          uploadConflictAction,
        });
      }),
    );
    if (!isDisposed()) clearDropTarget();
  }

  async function chooseAndUpload(): Promise<void> {
    clearDropTarget();
    const session = currentSession();
    const targetDirectory = remotePath.value;
    if (!session) return;
    let paths: string[];
    try {
      paths = await chooseSftpUploadFiles({
        title: t("sftp.chooseUploadTitle"),
        allFilesLabel: t("recordingDialog.allFiles"),
      });
    } catch (error) {
      if (!isDisposed() && !isStaleSession(session)) showTransferError(error);
      return;
    }
    await uploadLocalPaths(paths, targetDirectory, session);
  }

  async function downloadEntry(
    entry: SftpRemoteEntry | null | undefined = selectedEntry.value,
    closeContextMenu: () => void = () => {},
  ): Promise<void> {
    if (!entry) return;
    if (!selectedNames.value.has(entry.name)) {
      selectedNames.value = new Set([entry.name]);
    }
    closeContextMenu();
    await startDownload(entry);
  }

  function applyProgressBatch(
    list: SftpTransferListItem[],
    payloads: Iterable<TransferProgressPayload>,
  ): {
    items: SftpTransferListItem[];
    changed: boolean;
    enteredTerminal: boolean;
    appliedIds: string[];
  } {
    const indices = new Map(list.map((item, index) => [item.id, index]));
    const items = [...list];
    const appliedIds: string[] = [];
    let changed = false;
    let enteredTerminal = false;
    for (const payload of payloads) {
      const index = indices.get(payload.transferId);
      if (index === undefined) continue;
      const current = items[index];
      const now = Date.now();
      const total = Number(payload.total ?? 0);
      const transferred = Number(payload.transferred ?? 0);
      const canceled = payload.status === "canceled" || payload.error === "canceled";
      const status = canceled
        ? "canceled"
        : payload.error
          ? "failed"
          : payload.status || (payload.done ? "done" : "running");
      const done = status === "done";
      const finalTotal = done ? Math.max(total, transferred) : total;
      const finalTransferred = done ? Math.max(total, transferred) : transferred;
      const elapsed = Math.max(1, now - current.lastAt);
      const delta = Math.max(0, transferred - current.lastBytes);
      const updated = withPatch(current, {
        total: finalTotal,
        transferred: finalTransferred,
        progress: transferProgress(status, finalTransferred, finalTotal),
        speed: transferStatusLabel(status, t) || formatRate(Math.round((delta * 1000) / elapsed)),
        status,
        error: canceled ? "" : payload.error || "",
        eventRevision: payload.eventRevision || current.eventRevision || 0,
        lastBytes: finalTransferred,
        lastAt: now,
      });
      if (updated !== current) {
        items[index] = updated;
        changed = true;
      }
      if (
        !TERMINAL_TRANSFER_STATUSES.has(current.status) &&
        TERMINAL_TRANSFER_STATUSES.has(status)
      ) {
        enteredTerminal = true;
      }
      appliedIds.push(payload.transferId);
      if (done && current.direction === "upload") scheduleIncrementalRefresh();
    }
    return { items, changed, enteredTerminal, appliedIds };
  }

  function updateTransferProgress(payload: TransferProgressPayload | null | undefined): void {
    if (!payload?.transferId) return;
    progressEventRevision += 1;
    pendingProgressPayloads.set(payload.transferId, {
      ...payload,
      eventRevision: progressEventRevision,
    });
    flushProgressPayloads();
  }

  async function removeTransfer(id: string): Promise<void> {
    if (isDisposed()) return;
    const item = transfers.value.find((transfer) => transfer.id === id);
    if (!item) return;
    if (!TERMINAL_TRANSFER_STATUSES.has(item.status)) {
      await cancelTransfer(id);
      return;
    }
    removeTransferItem(id);
  }

  function clearCompletedTransfers(): void {
    if (isDisposed()) return;
    const next = transfers.value.filter((item) => !TERMINAL_TRANSFER_STATUSES.has(item.status));
    if (next.length === transfers.value.length) return;
    for (const item of transfers.value) {
      if (TERMINAL_TRANSFER_STATUSES.has(item.status)) pendingProgressPayloads.delete(item.id);
    }
    transfers.value = next;
  }

  onMounted(async () => {
    try {
      await disposers.track(
        observeTerminalEvent<TransferProgressPayload>(
          TERMINAL_EVENTS.SFTP_TRANSFER_PROGRESS,
          updateTransferProgress,
        ),
      );
    } catch (error) {
      logger.debug("transfer-progress.observe.failed", error);
    }
    if (disposers.isDisposed()) return;
    await refreshTransferList();
  });

  watch(
    () => [props.visible, props.connection?.id, props.sessionId],
    ([visible]) => {
      if (visible) void refreshTransferList();
    },
  );

  onBeforeUnmount(() => {
    setDisposed(true);
    flushProgressPayloads.cancel();
    scheduleIncrementalRefresh.cancel();
    pendingProgressPayloads.clear();
    disposers.dispose();
  });

  return {
    activeTransfers,
    chooseAndUpload,
    clearCompletedTransfers,
    cancelTransfer,
    completedTransfers,
    downloadEntry,
    pauseTransfer,
    removeTransfer,
    resumeTransfer,
    startDownload,
    transfers,
    uploadLocalPaths,
  };
}
