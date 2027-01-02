<script setup lang="ts">
import AppTooltip from "./AppTooltip.vue";
import { computed, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute } from "vue-router";
import { AlertCircle, File, Folder } from "@lucide/vue";
import { storeToRefs } from "pinia";
import ConfirmDialog from "./ConfirmDialog.vue";
import SftpFileTable from "./sftp/SftpFileTable.vue";
import SftpOpenFileView from "./sftp/SftpOpenFileView.vue";
import SftpPathBar from "./sftp/SftpPathBar.vue";
import "../styles/sftp.scss";
import SftpToolbar from "./sftp/SftpToolbar.vue";
import SftpTransferSplit from "./sftp/SftpTransferSplit.vue";
import SftpTransferQueue from "./sftp/SftpTransferQueue.vue";
import { useSftpBrowser } from "../composables/useSftpBrowser.ts";
import { createSftpSessionScope } from "../composables/sftpSessionScope.ts";
import { useSftpDialogStates } from "../composables/useSftpDialogStates.ts";
import { useSftpDragDrop } from "../composables/useSftpDragDrop.ts";
import { useSftpMoveDrag } from "../composables/useSftpMoveDrag.ts";
import { useSftpOpenFiles } from "../composables/useSftpOpenFiles.ts";
import { useSftpTransfers } from "../composables/useSftpTransfers.ts";
import { dismissContextMenu, openContextMenu } from "../services/contextMenu.ts";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { closeSftpSession, type SftpRemoteEntry } from "../services/sftp.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { contextMenuItem, isEditableContextTarget } from "../utils/editableContext.ts";
import { resolveEditorTheme } from "../utils/editorThemeMode.ts";
import { classifySftpPreview } from "../utils/filePreview.ts";
import {
  createShortcutRegistry,
  isAppShortcutAllowed,
  type ShortcutEventLike,
} from "../utils/shortcutRegistry.ts";
import { createLogger } from "../utils/logger.ts";

interface SftpPanelConnection {
  id?: string;
  name?: string;
  host?: string;
  user?: string;
  port?: string | number | null;
  capabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

const props = withDefaults(
  defineProps<{
    connection?: SftpPanelConnection | null;
    sessionId?: string;
    workingDirectory?: string;
    visible?: boolean;
  }>(),
  {
    connection: null,
    sessionId: "",
    workingDirectory: "/",
    visible: false,
  },
);

const { t, locale } = useI18n();
const route = useRoute();
const workspace = useWorkspaceStore();
const { activeTab, preferences, resolvedTheme } = storeToRefs(workspace);
const logger = createLogger("frontend.sftp.panel");

const queueCollapsed = ref(true);
const sftpRootRef = ref<HTMLElement | null>(null);

const endpointLabel = computed(() => {
  if (!props.connection) return "-";
  const host = props.connection.host || props.connection.port || props.connection.name || "-";
  return `${props.connection.user ? `${props.connection.user}@` : ""}${host}`;
});

// 复用当前语言的格式化器，切换语言时同时替换缓存和传给表格的函数。
const formatModified = computed(() => {
  const formatter = new Intl.DateTimeFormat(locale.value, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const cache = new Map<number, string>();
  return (seconds?: number | null) => {
    if (seconds == null) return "-";
    const cached = cache.get(seconds);
    if (cached !== undefined) return cached;
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return "-";
    const formatted = formatter.format(date);
    if (cache.size >= 256) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(seconds, formatted);
    return formatted;
  };
});

function fileTypeLabel(entry: SftpRemoteEntry) {
  if (entry.kind === "dir") return t("sftp.folder");
  if (entry.kind === "symlink") return t("sftp.symlink");
  return t("sftp.file");
}

async function copyText(text: string) {
  if (!text) return;
  try {
    await writeClipboardText(text);
  } catch (error) {
    logger.warn("sftp.clipboard.copy_failed", error);
  }
  dismissContextMenu();
}

const {
  conflictDialog,
  dirtyEditorDialog,
  editorConfirmDescription,
  editorConfirmSecondaryText,
  editorConfirmText,
  editorConfirmTitle,
  onConflictDialogOpenChange,
  onDirtyEditorDialogOpenChange,
  requestRenameConflictAction,
  requestDirtyEditorAction,
  requestOverwriteEditorAction,
  requestUploadConflictAction,
  resolveConflictAction,
  resolveDirtyEditorAction,
} = useSftpDialogStates({ t });

const sessionScope = createSftpSessionScope(props);

const {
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
  requestDeleteEntries: requestBrowserDeleteEntries,
  selectEntry,
  selectedEntries,
  selectedEntry,
  selectedNames,
  startCreateFile,
  startCreateFolder,
  startPathEdit,
  startRenameEntry,
  submitPathEdit,
} = useSftpBrowser({
  props,
  sessionScope,
  t,
  closeContextMenu: dismissContextMenu,
  requestRenameConflictAction,
});

const hasOpenFile = computed(() => !!openFile.value);
const parentDirectoryEntry = computed(() =>
  remoteParent.value
    ? {
        name: "..",
        kind: "dir",
        path: remoteParent.value,
        size: 0,
        modified: 0,
      }
    : null,
);
const fileTableLabels = computed(() => ({
  emptyFolder: t("sftp.emptyFolder"),
  file: t("sftp.file"),
  folder: t("sftp.folder"),
  loading: t("sftp.loading"),
  modified: t("sftp.modified"),
  name: t("sftp.name"),
  newFile: t("sftp.context.newFile"),
  newFolder: t("sftp.context.newFolder"),
  rename: t("sftp.context.rename"),
  size: t("sftp.size"),
  type: t("sftp.type"),
}));
const resolvedEditorTheme = computed(() =>
  resolveEditorTheme(preferences.value.editorThemeMode, resolvedTheme.value),
);
const deleteEntriesSummary = computed(() => {
  const entries = deleteDialog.value.entries;
  const folders = entries.filter((entry) => entry.kind === "dir").length;
  const files = entries.length - folders;
  return { files, folders };
});
const deleteDialogTitle = computed(() => {
  const entries = deleteDialog.value.entries;
  if (entries.length !== 1) return t("sftp.deleteTitle");
  return entries[0]?.kind === "dir" ? t("sftp.deleteFolderTitle") : t("sftp.deleteFileTitle");
});
const deleteDialogDescription = computed(() => {
  const entries = deleteDialog.value.entries;
  if (entries.length === 1) {
    const name = entries[0]?.name || "";
    return entries[0]?.kind === "dir"
      ? t("sftp.deleteOneFolderMessage", { name })
      : t("sftp.deleteOneFileMessage", { name });
  }
  return t("sftp.deleteManyTypedMessage", {
    count: entries.length,
    files: deleteEntriesSummary.value.files,
    folders: deleteEntriesSummary.value.folders,
  });
});

function requestDeleteEntries(entries = selectedEntries.value) {
  // 不能提前 blur 触发元素：否则 Reka 记录的打开前焦点变成 body，取消弹窗后无法回到列表。
  requestBrowserDeleteEntries(entries);
}

function contextMenuSeparator() {
  return { type: "separator" };
}

function entryFromContextEvent(nativeEvent: MouseEvent) {
  const target = nativeEvent.target;
  const row = target instanceof Element ? target.closest(".sftp-row[data-path]") : null;
  const path = row?.getAttribute("data-path");
  return path ? remoteFiles.value.find((entry) => entry.path === path) || null : null;
}

function entryListText(entries: SftpRemoteEntry[], field: string) {
  return entries
    .map((entry) => entry?.[field])
    .filter(Boolean)
    .join("\n");
}

function selectedDocumentText() {
  return String(window.getSelection?.()?.toString() || "");
}

async function copySelectionText(entries: SftpRemoteEntry[], field: string) {
  if (!entries.length) return;
  await copyText(entryListText(entries, field));
}

function buildBlankContextMenuItems() {
  return [
    contextMenuItem("sftp-upload", t("sftp.upload"), "upload", true, chooseAndUpload),
    contextMenuSeparator(),
    contextMenuItem("sftp-new-file", t("sftp.context.newFile"), "newFile", true, startCreateFile),
    contextMenuItem(
      "sftp-new-folder",
      t("sftp.context.newFolder"),
      "newFolder",
      true,
      startCreateFolder,
    ),
    contextMenuSeparator(),
    contextMenuItem(
      "sftp-select-all",
      t("sftp.context.selectAll"),
      "selectAll",
      filteredRemoteFiles.value.length > 0,
      selectAllFiles,
      { shortcut: "Ctrl+A" },
    ),
    contextMenuItem("sftp-refresh", t("sftp.refresh"), "refresh", true, () => refreshRemote()),
  ];
}

function buildSftpContextMenuItems(entry: SftpRemoteEntry | null, selection: SftpRemoteEntry[]) {
  const contextEntry = entry || selection[0] || null;
  if (!contextEntry) return buildBlankContextMenuItems();
  const canRename = selection.length === 1;
  const canEdit = selection.length === 1 && contextEntry?.kind !== "dir";
  const previewableEntries = selection.filter((item) => item?.kind !== "dir");
  const hasSelection = selection.length > 0;

  return [
    ...(contextEntry?.kind === "dir" && selection.length === 1
      ? [
          contextMenuItem("sftp-open", t("sftp.context.open"), "open", true, () =>
            openEntry(contextEntry),
          ),
        ]
      : []),
    contextMenuItem("sftp-download", t("sftp.download"), "download", selection.length === 1, () =>
      downloadEntry(selection[0]),
    ),
    contextMenuItem(
      "sftp-preview",
      t("sftp.context.preview"),
      "preview",
      previewableEntries.length > 0,
      () => openPreviewFromContext(previewableEntries),
    ),
    contextMenuItem("sftp-edit", t("sftp.context.edit"), "edit", canEdit, () =>
      openEditorFromContext(selection[0]),
    ),
    contextMenuSeparator(),
    contextMenuItem(
      "sftp-rename",
      t("sftp.context.rename"),
      "rename",
      canRename,
      () => startRenameEntry(selection[0]),
      { shortcut: "F2" },
    ),
    contextMenuItem(
      "sftp-delete",
      t("sftp.context.delete"),
      "delete",
      hasSelection,
      () => requestDeleteEntries(selection),
      { shortcut: "Del", tone: "danger" },
    ),
    contextMenuSeparator(),
    contextMenuItem(
      "sftp-copy",
      t("sftp.context.copy"),
      "copy",
      hasSelection,
      () => copySelectionText(selection, "name"),
      { shortcut: "Ctrl+C" },
    ),
    contextMenuItem(
      "sftp-copy-path",
      selection.length > 1 ? t("sftp.context.copyPaths") : t("sftp.context.copyPath"),
      "copyPath",
      hasSelection,
      () => copySelectionText(selection, "path"),
    ),
    contextMenuItem(
      "sftp-select-all",
      t("sftp.context.selectAll"),
      "selectAll",
      filteredRemoteFiles.value.length > 0,
      selectAllFiles,
      { shortcut: "Ctrl+A" },
    ),
    contextMenuItem("sftp-refresh", t("sftp.refresh"), "refresh", true, () => refreshRemote()),
  ];
}

async function provideContextMenu(event: MouseEvent) {
  if (!props.visible) return;
  if (isEditableContextTarget(event.target)) return;

  const entry = entryFromContextEvent(event);
  if (!entry && selectedDocumentText()) {
    await openContextMenu(event);
    return;
  }

  if (entry && !selectedNames.value.has(entry.name)) {
    selectedNames.value = new Set([entry.name]);
  } else if (!entry && !selectedEntries.value.length) {
    selectedNames.value = new Set();
  }
  const selection = [...selectedEntries.value];
  await openContextMenu(event, {
    suppressDefaultEditItems: true,
    items: buildSftpContextMenuItems(entry, selection),
  });
}

function closeDeleteDialogOnDismiss(value: boolean) {
  if (!value) closeDeleteDialog();
}

function selectAllFiles() {
  selectedNames.value = new Set(filteredRemoteFiles.value.map((entry) => entry.name));
  dismissContextMenu();
}

function clearSelectionOnBlankClick(event: MouseEvent) {
  if (inlineEdit.value.active) return;
  if (event.target instanceof Element && event.target.closest(".sftp-row")) return;
  selectedNames.value = new Set();
  dismissContextMenu();
}

// KeepAlive 缓存时面板仍挂载且 visible 为 true，须同时约束路由与标签页范围。
function sftpShortcutScopeEnabled(event: ShortcutEventLike) {
  return !!(
    props.visible &&
    route.name === "workspace" &&
    activeTab.value === "sftp" &&
    event.target instanceof Node &&
    sftpRootRef.value?.contains(event.target) &&
    isAppShortcutAllowed(event)
  );
}

function sftpListShortcutEnabled(event: ShortcutEventLike) {
  return sftpShortcutScopeEnabled(event) && !hasOpenFile.value && !inlineEdit.value.active;
}

const sftpShortcuts = createShortcutRegistry();
sftpShortcuts.register({
  id: "sftp.escape",
  shortcut: "Escape",
  when: sftpShortcutScopeEnabled,
  preventDefault: false,
  consume: false,
  run: () => {
    dismissContextMenu();
    if (inlineEdit.value.active) cancelInlineEdit();
  },
});
sftpShortcuts.register({
  id: "sftp.delete",
  shortcut: "Delete",
  when: (event) => sftpListShortcutEnabled(event) && selectedEntries.value.length > 0,
  run: () => requestDeleteEntries(selectedEntries.value),
});
sftpShortcuts.register({
  id: "sftp.rename",
  shortcut: "F2",
  when: (event) => sftpListShortcutEnabled(event) && selectedEntries.value.length === 1,
  run: () => startRenameEntry(selectedEntries.value[0]),
});
sftpShortcuts.register({
  id: "sftp.selectAll",
  shortcut: "Ctrl+A",
  when: (event) => sftpListShortcutEnabled(event) && filteredRemoteFiles.value.length > 0,
  run: () => selectAllFiles(),
});

// 删除成功后原触发行可能已销毁：显式把回焦目标交给弹窗栈统一调度。
function sftpListFocusTarget() {
  const root = sftpRootRef.value;
  return root?.querySelector(".sftp-row[data-path]") || root;
}

watch(
  () => props.visible,
  (visible, _, onCleanup) => {
    if (!visible) {
      return;
    }

    sftpShortcuts.attach(document);
    onCleanup(() => {
      sftpShortcuts.detach();
    });
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (props.connection?.id && props.sessionId) {
    closeSftpSession(props.connection.id, props.sessionId).catch((error) => {
      logger.debug("session.close.failed", error);
    });
  }
});

const {
  resetUploadDrag,
  dragActive,
  dropTargetPath,
  onTableDomDragLeave,
  onTableDomDragOver,
  onTableDomDrop,
} = useSftpDragDrop({
  props,
  remotePath,
  remoteParent,
  errorMessage,
  refreshRemote,
  ownsBrowser: (browser) => !!tableBodyRef.value && browser.contains(tableBodyRef.value),
  uploadLocalPaths: (paths, targetDirectory) => uploadLocalPaths(paths, targetDirectory),
  t,
});

const {
  cancelDrag,
  moveDestination,
  moveDragActive,
  moveDropTargetPath,
  onMoveMouseDown,
  suppressMoveClick,
  tableBodyRef,
} = useSftpMoveDrag({
  props,
  sessionScope,
  remotePath,
  remoteParent,
  remoteFiles,
  remoteFileByName,
  refreshCurrentDirectoryIncremental,
  selectedNames,
  inlineEdit,
  loading,
  errorMessage,
  refreshRemote,
  closeContextMenu: dismissContextMenu,
  requestRenameConflictAction,
  t,
});

const {
  activeTransfers,
  cancelTransfer,
  chooseAndUpload,
  clearCompletedTransfers,
  completedTransfers,
  downloadEntry: downloadEntryViaTransfers,
  pauseTransfer,
  removeTransfer,
  resumeTransfer,
  startDownload,
  transfers,
  uploadLocalPaths,
} = useSftpTransfers({
  props,
  sessionScope,
  remotePath,
  clearDropTarget: () => {
    dropTargetPath.value = "";
  },
  remoteFileByName,
  refreshCurrentDirectoryIncremental,
  requestUploadConflictAction,
  selectedEntry,
  selectedNames,
  t,
});

const {
  closeEditor,
  convertToEdit,
  openEditor,
  openFile,
  openPreview,
  saveEditor,
  updateEditorContent,
} = useSftpOpenFiles({
  props,
  sessionScope,
  t,
  refreshCurrentDirectoryIncremental,
  requestDirtyAction: requestDirtyEditorAction,
  requestOverwriteAction: requestOverwriteEditorAction,
});

const showQueue = computed(
  () => !hasOpenFile.value || (openFile.value?.mode === "preview" && transfers.value.length > 0),
);

const markdownContext = computed(() => ({
  connectionId: props.connection?.id || "",
  sessionId: props.sessionId || "",
  openPreview,
}));

// 仅在新一批传输开始时展开，避免每完成一项就打断用户手动折叠。
watch(
  activeTransfers,
  (count, previous) => {
    if (count > 0 && !previous) queueCollapsed.value = false;
  },
  { immediate: true },
);

function downloadEntry(entry: SftpRemoteEntry | null = selectedEntry.value) {
  return downloadEntryViaTransfers(entry, dismissContextMenu);
}

// 双击/回车的默认打开方式：目录进入，可编辑文本进编辑器，其余进预览
function openEntryOrPreview(entry: SftpRemoteEntry | null | undefined) {
  if (!entry) return;
  if (entry.kind === "dir") {
    openEntry(entry);
    return;
  }
  const { editable, tooLarge } = classifySftpPreview(entry);
  if (editable && !tooLarge) {
    openEditor(entry);
    return;
  }
  openPreview([entry]);
}

function openPreviewFromContext(entries: SftpRemoteEntry[]) {
  dismissContextMenu();
  return openPreview(entries);
}

function openEditorFromContext(entry: SftpRemoteEntry | null | undefined) {
  dismissContextMenu();
  return openEditor(entry);
}

async function saveEditorAndClose() {
  const saved = await saveEditor();
  if (saved) await closeEditor();
}

function handleEditorFontSizeChange(size: number) {
  preferences.value.editorFontSize = size;
}

function openParentDirectory() {
  if (!parentDirectoryEntry.value) return;
  selectedNames.value = new Set();
  dismissContextMenu();
  refreshRemote(parentDirectoryEntry.value.path);
}

function setPathInputRef(element: Element | ComponentPublicInstance | null) {
  pathInput.value = element instanceof HTMLInputElement ? element : null;
}

function setInlineEditInputRef(element: Element | ComponentPublicInstance | null) {
  inlineEditInput.value = element instanceof HTMLInputElement ? element : null;
}

function updateInlineEditValue(value: string) {
  inlineEdit.value = { ...inlineEdit.value, value };
}

watch([() => props.visible, () => props.sessionId, () => props.connection?.id, hasOpenFile], () => {
  cancelDrag();
  resetUploadDrag();
});

function setTableBodyRef(element: Element | ComponentPublicInstance | null) {
  tableBodyRef.value = element instanceof HTMLElement ? element : null;
}
</script>

<template>
  <div
    ref="sftpRootRef"
    class="sftp-root"
    :class="{
      'is-dragging': dragActive || moveDragActive,
      'sftp-root-editor-mode': hasOpenFile,
    }"
    tabindex="-1"
    @contextmenu="provideContextMenu"
  >
    <template v-if="!hasOpenFile">
      <SftpToolbar
        :busy="loading || pathLoading"
        :can-download="canDownload"
        :selected="selectedNames.size"
        :total="filteredRemoteFiles.length"
        :endpoint-label="endpointLabel"
        @download="startDownload"
        @refresh="refreshRemote()"
        @upload="chooseAndUpload"
      />

      <div class="sftp-navigation">
        <SftpPathBar
          v-model:editable-path="editablePath"
          v-model:remote-query="remoteQuery"
          :edit-path-label="t('sftp.editPath')"
          :editing-path="editingPath"
          :path-crumbs="pathCrumbs"
          :path-loading="pathLoading"
          :remote-parent="remoteParent"
          :remote-path-label="t('sftp.remotePath')"
          :search-label="t('sftp.search')"
          :set-path-input-ref="setPathInputRef"
          @cancel-path-edit="cancelPathEdit"
          @edit-path="startPathEdit"
          @navigate="refreshRemote"
          @navigate-parent="refreshRemote(remoteParent)"
          @submit-path-edit="submitPathEdit"
        />

        <div
          v-if="errorMessage"
          class="sftp-inline-error"
          role="alert"
        >
          <AlertCircle
            :size="14"
            stroke-width="1.9"
          />
          <AppTooltip
            overflow-only
            :content="errorMessage"
            side="top"
          >
            <span>{{ errorMessage }}</span>
          </AppTooltip>
          <button
            type="button"
            :aria-label="t('sftp.dismissError')"
            @click="errorMessage = ''"
          >
            ×
          </button>
        </div>
      </div>
    </template>

    <SftpTransferSplit
      :show-queue="showQueue"
      :collapsed="queueCollapsed"
    >
      <SftpOpenFileView
        v-if="hasOpenFile"
        :close-file="closeEditor"
        :convert-to-edit="convertToEdit"
        :download-file="startDownload"
        :format-modified="formatModified"
        :file="openFile ? { ...openFile } : undefined"
        :markdown-context="markdownContext"
        :font-size-change="handleEditorFontSizeChange"
        :preferences="preferences"
        :resolved-editor-theme="resolvedEditorTheme"
        :save-file="saveEditor"
        :save-file-and-close="saveEditorAndClose"
        :update-content="updateEditorContent"
      />

      <SftpFileTable
        v-else
        :cancel-inline-edit="cancelInlineEdit"
        :commit-inline-edit="commitInlineEdit"
        :creating-entry="creatingEntry"
        :creating-folder="creatingFolder"
        :drop-action="dragActive ? t('sftp.upload') : t('sftp.moveAction')"
        :drop-directory="dragActive ? dropTargetPath || remotePath : moveDestination"
        :drop-target-path="dropTargetPath"
        :file-type-label="fileTypeLabel"
        :filtered-remote-files="filteredRemoteFiles"
        :format-modified="formatModified"
        :inline-edit="inlineEdit"
        :labels="fileTableLabels"
        :loading="loading"
        :move-drop-target-path="moveDropTargetPath"
        :parent-directory-entry="parentDirectoryEntry"
        :selected-names="selectedNames"
        :set-inline-edit-input-ref="setInlineEditInputRef"
        :set-table-body-ref="setTableBodyRef"
        @clear-selection="clearSelectionOnBlankClick"
        @dom-drag-leave="onTableDomDragLeave"
        @dom-drag-over="onTableDomDragOver"
        @dom-drop="onTableDomDrop"
        @move-mouse-down="onMoveMouseDown"
        @open-entry="openEntryOrPreview"
        @open-parent="openParentDirectory"
        @select-entry="selectEntry"
        @start-rename-entry="startRenameEntry"
        @suppress-move-click="suppressMoveClick"
        @update-inline-edit-value="updateInlineEditValue"
      />
      <template #queue>
        <SftpTransferQueue
          v-model:is-collapsed="queueCollapsed"
          :active-transfers="activeTransfers"
          :clear-completed-label="t('sftp.clearCompleted')"
          :collapse-label="t('common.collapse')"
          :completed-label="t('sftp.completed')"
          :completed-transfers="completedTransfers"
          :expand-label="t('common.expand')"
          :no-transfers-label="t('sftp.noTransfers')"
          :running-label="t('sftp.active')"
          :title="t('sftp.transferQueue')"
          :transfers="transfers"
          :cancel-label="t('sftp.cancelTransfer')"
          :pause-label="t('sftp.pauseTransfer')"
          :remove-label="t('sftp.removeTransfer')"
          :resume-label="t('sftp.resumeTransfer')"
          @cancel="cancelTransfer"
          @clear-completed="clearCompletedTransfers"
          @pause="pauseTransfer"
          @remove="removeTransfer"
          @resume="resumeTransfer"
        />
      </template>
    </SftpTransferSplit>

    <ConfirmDialog
      :open="deleteDialog.open"
      tone="danger"
      :loading="deleteDialog.deleting"
      :fallback-focus="sftpListFocusTarget"
      :title="deleteDialogTitle"
      :description="deleteDialogDescription"
      :confirm-text="t('sftp.deleteAction')"
      @update:open="closeDeleteDialogOnDismiss"
      @confirm="confirmDeleteEntries"
    >
      <template v-if="deleteDialog.entries.length">
        <div class="sftp-delete-summary">
          <span class="sftp-delete-summary-item sftp-delete-summary-file">
            <File
              :size="14"
              stroke-width="1.9"
              aria-hidden="true"
            />
            {{ t("sftp.deleteFileCount", { count: deleteEntriesSummary.files }) }}
          </span>
          <span class="sftp-delete-summary-item sftp-delete-summary-folder">
            <Folder
              :size="14"
              stroke-width="1.9"
              aria-hidden="true"
            />
            {{ t("sftp.deleteFolderCount", { count: deleteEntriesSummary.folders }) }}
          </span>
        </div>
        <ul class="sftp-delete-list">
          <li
            v-for="entry in deleteDialog.entries.slice(0, 6)"
            :key="entry.path"
            class="sftp-delete-item"
            :class="entry.kind === 'dir' ? 'is-folder' : 'is-file'"
          >
            <span class="sftp-delete-kind">
              <Folder
                v-if="entry.kind === 'dir'"
                :size="14"
                stroke-width="1.9"
                aria-hidden="true"
              />
              <File
                v-else
                :size="14"
                stroke-width="1.9"
                aria-hidden="true"
              />
              {{ entry.kind === "dir" ? t("sftp.folder") : t("sftp.file") }}
            </span>
            <span class="sftp-delete-name">{{ entry.name }}</span>
          </li>
          <li
            v-if="deleteDialog.entries.length > 6"
            class="sftp-delete-more"
          >
            {{ t("sftp.deleteMoreItems", { count: deleteDialog.entries.length - 6 }) }}
          </li>
        </ul>
      </template>
    </ConfirmDialog>

    <ConfirmDialog
      :open="dirtyEditorDialog.open"
      tone="warning"
      :title="editorConfirmTitle"
      :description="editorConfirmDescription"
      :confirm-text="editorConfirmText"
      :secondary-text="editorConfirmSecondaryText"
      @update:open="onDirtyEditorDialogOpenChange"
      @confirm="resolveDirtyEditorAction(dirtyEditorDialog.kind === 'overwrite' ? true : 'save')"
      @secondary="resolveDirtyEditorAction('discard')"
    />

    <ConfirmDialog
      :open="conflictDialog.open"
      tone="warning"
      :title="conflictDialog.title"
      :description="conflictDialog.description"
      :confirm-text="
        conflictDialog.kind === 'rename'
          ? t('sftp.renameConflictOverwriteAction')
          : t('sftp.uploadOverwriteAction')
      "
      :secondary-text="conflictDialog.kind === 'rename' ? '' : t('sftp.uploadResumeAction')"
      :cancel-text="
        conflictDialog.kind === 'rename' ? t('actions.cancel') : t('sftp.uploadSkipAction')
      "
      @update:open="onConflictDialogOpenChange"
      @confirm="resolveConflictAction('overwrite')"
      @secondary="resolveConflictAction('resume')"
    />
  </div>
</template>
