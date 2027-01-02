<script setup lang="ts">
import { shouldCommitEnter } from "../../utils/keyboardComposition.ts";
import { computed, onBeforeUnmount, ref, type ComponentPublicInstance } from "vue";
import { File, Folder } from "@lucide/vue";
import MarqueeText from "../MarqueeText.vue";
import { formatBytes } from "../../utils/formatBytes.ts";
import { createRafThrottle } from "../../utils/schedulers.ts";
import { iconForSftpEntry } from "../../utils/sftpEntryPresentation.ts";
import { useSftpVisibleRows } from "../../composables/useSftpVisibleRows.ts";
import type { SftpRemoteEntry } from "../../services/sftp.ts";

interface SftpInlineEditState {
  active: boolean;
  mode: string;
  originalPath: string;
  value: string;
  committing: boolean;
}

interface SftpFileTableLabels {
  emptyFolder: string;
  file: string;
  folder: string;
  loading: string;
  modified: string;
  name: string;
  newFile: string;
  newFolder: string;
  rename: string;
  size: string;
  type: string;
}

const props = withDefaults(
  defineProps<{
    cancelInlineEdit: () => void;
    commitInlineEdit: (event?: Event) => void;
    creatingEntry?: boolean;
    creatingFolder?: boolean;
    dropDirectory?: string;
    dropAction?: string;
    dropTargetPath?: string;
    fileTypeLabel: (entry: SftpRemoteEntry) => string;
    filteredRemoteFiles?: SftpRemoteEntry[];
    formatModified: (seconds?: number | null) => string;
    inlineEdit: SftpInlineEditState;
    labels: SftpFileTableLabels;
    loading?: boolean;
    moveDropTargetPath?: string;
    parentDirectoryEntry?: SftpRemoteEntry | null;
    selectedNames: Set<string>;
    setInlineEditInputRef?: (element: Element | ComponentPublicInstance | null) => void;
    setTableBodyRef?: (element: Element | ComponentPublicInstance | null) => void;
  }>(),
  {
    creatingEntry: false,
    creatingFolder: false,
    dropDirectory: "",
    dropAction: "",
    dropTargetPath: "",
    filteredRemoteFiles: () => [],
    loading: false,
    moveDropTargetPath: "",
    parentDirectoryEntry: null,
    setInlineEditInputRef: () => {},
    setTableBodyRef: () => {},
  },
);

const emit = defineEmits<{
  clearSelection: [event: MouseEvent];
  domDragLeave: [event: DragEvent];
  domDragOver: [event: DragEvent];
  domDrop: [event: DragEvent];
  moveMouseDown: [event: MouseEvent];
  openEntry: [entry: SftpRemoteEntry];
  openParent: [];
  selectEntry: [entry: SftpRemoteEntry, event: MouseEvent];
  startRenameEntry: [entry: SftpRemoteEntry];
  suppressMoveClick: [event: MouseEvent];
  updateInlineEditValue: [value: string];
}>();

const scrollTop = ref(0);
const viewportHeight = ref(0);
let browserElement: HTMLElement | null = null;
let resizeObserver: ResizeObserver | null = null;
const scheduleViewportUpdate = createRafThrottle(applyViewport);

const { visibleRange, visibleRows } = useSftpVisibleRows(props, scrollTop, viewportHeight);
const editingPath = computed(() =>
  props.inlineEdit.active && props.inlineEdit.mode === "rename" ? props.inlineEdit.originalPath : null,
);
const isEmpty = computed(
  () => !props.parentDirectoryEntry && !props.filteredRemoteFiles.length && !props.creatingEntry,
);

function applyViewport(element: HTMLElement | null = browserElement) {
  if (!element) return;
  scrollTop.value = element.scrollTop;
  viewportHeight.value = element.clientHeight;
}

function updateViewport(event: Event) {
  browserElement = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  scheduleViewportUpdate();
}

function disconnectResizeObserver() {
  resizeObserver?.disconnect();
  resizeObserver = null;
}

function setBrowserRef(element: Element | ComponentPublicInstance | null) {
  const target = element instanceof HTMLElement ? element : null;
  if (browserElement === target) return;
  disconnectResizeObserver();
  browserElement = target;
  if (!target) return;
  applyViewport(target);
  if (typeof ResizeObserver === "undefined") return;
  resizeObserver = new ResizeObserver(() => scheduleViewportUpdate(target));
  resizeObserver.observe(target);
}

function updateInlineInputValue(event: Event) {
  emit("updateInlineEditValue", (event.currentTarget as HTMLInputElement).value);
}

onBeforeUnmount(() => {
  disconnectResizeObserver();
  scheduleViewportUpdate.cancel();
});
</script>

<template>
  <div class="sftp-browser-shell">
    <div
      v-if="dropDirectory"
      class="sftp-drop-hint"
      role="status"
    >
      <strong>{{ dropAction }}</strong>
      <span dir="rtl"><bdi>{{ dropDirectory }}</bdi></span>
    </div>
    <main
      :ref="setBrowserRef"
      class="sftp-browser"
      @click="$emit('clearSelection', $event)"
      @dragover="$emit('domDragOver', $event)"
      @dragleave="$emit('domDragLeave', $event)"
      @drop="$emit('domDrop', $event)"
      @scroll="updateViewport"
    >
      <span
        v-if="loading"
        class="sftp-skeleton-status"
        role="status"
        aria-live="polite"
      >{{
        labels.loading
      }}</span>
      <div
        class="sftp-table"
        role="table"
      >
        <div
          class="sftp-table-head"
          role="rowgroup"
        >
          <div
            class="sftp-header-row"
            role="row"
          >
            <div role="columnheader">
              {{ labels.name }}
            </div>
            <div role="columnheader">
              {{ labels.type }}
            </div>
            <div role="columnheader">
              {{ labels.size }}
            </div>
            <div
              role="columnheader"
              class="sftp-compact-hidden"
            >
              {{ labels.modified }}
            </div>
          </div>
        </div>
        <div
          :ref="setTableBodyRef"
          class="sftp-table-body"
          role="rowgroup"
          :aria-busy="loading ? 'true' : 'false'"
          @mousedown.capture="$emit('moveMouseDown', $event)"
          @click.capture="$emit('suppressMoveClick', $event)"
        >
          <template v-if="loading">
            <div
              v-for="row in 10"
              :key="`sftp-skeleton-${row}`"
              class="sftp-row sftp-skeleton-row"
              role="row"
              aria-hidden="true"
            >
              <div role="cell">
                <span class="sftp-name-cell">
                  <span class="sftp-skeleton-icon" />
                  <span class="sftp-skeleton-bar sftp-skeleton-name" />
                </span>
              </div>
              <div role="cell">
                <span class="sftp-skeleton-bar sftp-skeleton-type" />
              </div>
              <div role="cell">
                <span class="sftp-skeleton-bar sftp-skeleton-size" />
              </div>
              <div
                role="cell"
                class="sftp-compact-hidden"
              >
                <span class="sftp-skeleton-bar sftp-skeleton-modified" />
              </div>
            </div>
          </template>
          <div
            v-else-if="isEmpty"
            class="sftp-state-row"
            role="row"
          >
            <div
              class="sftp-state-cell"
              role="cell"
            >
              <div class="sftp-state">
                <Folder
                  :size="20"
                  stroke-width="1.7"
                />
                <span>{{ labels.emptyFolder }}</span>
              </div>
            </div>
          </div>
          <template v-else>
            <div
              v-if="visibleRange.top"
              class="sftp-virtual-spacer"
              :style="{ '--sftp-virtual-spacer-block': `${visibleRange.top}px` }"
            />
            <template
              v-for="row in visibleRows"
              :key="row.key"
            >
              <div
                v-if="row.type === 'parent'"
                tabindex="0"
                class="sftp-row sftp-parent-row is-dir"
                :class="{
                  'sftp-row-drop-target':
                    dropTargetPath === row.entry.path || moveDropTargetPath === row.entry.path,
                }"
                role="row"
                :data-path="row.entry.path"
                @dblclick="$emit('openParent')"
                @keydown.enter.prevent="$emit('openParent')"
              >
                <div role="cell">
                  <span class="sftp-name-cell">
                    <component
                      :is="iconForSftpEntry(row.entry)"
                      :size="16"
                      stroke-width="1.8"
                      class="text-accent"
                    />
                    <span>..</span>
                  </span>
                </div>
                <div role="cell">
                  {{ labels.folder }}
                </div>
                <div role="cell">
                  -
                </div>
                <div
                  role="cell"
                  class="sftp-compact-hidden"
                >
                  -
                </div>
              </div>
              <div
                v-else-if="row.type === 'creating'"
                class="sftp-row"
                aria-selected="true"
                :class="{ 'is-dir': creatingFolder }"
                role="row"
              >
                <div role="cell">
                  <span class="sftp-name-cell">
                    <component
                      :is="creatingFolder ? Folder : File"
                      :size="16"
                      stroke-width="1.8"
                      :class="{ 'text-accent': creatingFolder }"
                    />
                    <input
                      :ref="setInlineEditInputRef"
                      :value="inlineEdit.value"
                      class="sftp-inline-name-input"
                      :disabled="inlineEdit.committing"
                      :aria-label="creatingFolder ? labels.newFolder : labels.newFile"
                      @click.stop
                      @dblclick.stop
                      @input="updateInlineInputValue"
                      @keydown.enter.stop="shouldCommitEnter($event) && commitInlineEdit($event)"
                      @keydown.esc.prevent="cancelInlineEdit"
                      @blur="commitInlineEdit"
                    >
                  </span>
                </div>
                <div role="cell">
                  {{ creatingFolder ? labels.folder : labels.file }}
                </div>
                <div role="cell">
                  -
                </div>
                <div
                  role="cell"
                  class="sftp-compact-hidden"
                >
                  -
                </div>
              </div>
              <div
                v-else
                tabindex="0"
                class="sftp-row"
                :aria-selected="selectedNames.has(row.entry.name)"
                :class="{
                  'is-dir': row.entry.kind === 'dir',
                  'sftp-move-draggable': editingPath !== row.entry.path,
                  'sftp-row-drop-target':
                    dropTargetPath === row.entry.path || moveDropTargetPath === row.entry.path,
                }"
                role="row"
                :data-path="row.entry.path"
                @click="$emit('selectEntry', row.entry, $event)"
                @dblclick="$emit('openEntry', row.entry)"
                @keydown.enter.prevent="$emit('openEntry', row.entry)"
                @keydown.f2.prevent="$emit('startRenameEntry', row.entry)"
              >
                <div role="cell">
                  <span class="sftp-name-cell">
                    <component
                      :is="iconForSftpEntry(row.entry)"
                      :size="16"
                      stroke-width="1.8"
                      :class="{
                        'text-accent': row.entry.kind === 'dir' || row.entry.kind === 'symlink',
                      }"
                    />
                    <input
                      v-if="editingPath === row.entry.path"
                      :ref="setInlineEditInputRef"
                      :value="inlineEdit.value"
                      class="sftp-inline-name-input"
                      :disabled="inlineEdit.committing"
                      :aria-label="labels.rename"
                      @click.stop
                      @dblclick.stop
                      @input="updateInlineInputValue"
                      @keydown.enter.stop="shouldCommitEnter($event) && commitInlineEdit($event)"
                      @keydown.esc.prevent="cancelInlineEdit"
                      @blur="commitInlineEdit"
                    >
                    <MarqueeText
                      v-else
                      :text="row.entry.name"
                    />
                  </span>
                </div>
                <div role="cell">
                  {{ fileTypeLabel(row.entry) }}
                </div>
                <div role="cell">
                  {{ row.entry.kind === "dir" ? "-" : formatBytes(row.entry.size) }}
                </div>
                <div
                  role="cell"
                  class="sftp-compact-hidden"
                >
                  {{ formatModified(row.entry.modified) }}
                </div>
              </div>
            </template>
            <div
              v-if="visibleRange.bottom"
              class="sftp-virtual-spacer"
              :style="{ '--sftp-virtual-spacer-block': `${visibleRange.bottom}px` }"
            />
          </template>
        </div>
      </div>
    </main>
  </div>
</template>
