<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Minus, Plus, Search } from "@lucide/vue";
import { bindPreviewGestures, zoomAtPoint, clampZoom } from "./previewGestures.ts";
import PreviewGrid from "./PreviewGrid.vue";
import PreviewPlayer from "./PreviewPlayer.vue";
import { openWord } from "./wordPreview.ts";
import { findPreviewPage, readPreviewPage, previewSheets } from "../../services/sftp.ts";
import { openExternalUrl } from "../../services/appInfo.ts";
import { renderDocument } from "./renderDocument.ts";
import { documentSearch } from "./documentSearch.ts";
import { enhanceMarkdownContent } from "./markdownEnhancements.ts";
import { createMarkdownSftpResources } from "./markdownSftpLoader.ts";
import type { MarkdownSftpResourceOptions } from "./markdownSftpLoader.ts";
import type { DocumentSearchMatches } from "./documentSearch.ts";

interface PreviewSourceInfo {
  id: string;
  url?: string | null;
}

interface ZoomEventLike {
  type?: string;
  clientX?: number;
  clientY?: number;
}

type ZoomHandler = (percent: number, event?: ZoomEventLike) => void;

function zoomPoint(event?: ZoomEventLike) {
  return event && event.clientX != null && event.clientY != null
    ? { clientX: event.clientX, clientY: event.clientY }
    : undefined;
}

function errorMessage(cause: unknown): string | undefined {
  return (cause as { message?: string } | null | undefined)?.message;
}

const props = withDefaults(
  defineProps<{
    file?: Blob | null;
    source?: PreviewSourceInfo | null;
    fileName: string;
    filePath?: string;
    markdownContext?: Omit<MarkdownSftpResourceOptions, "filePath" | "signal"> | null;
    kind: string;
  }>(),
  {
    file: null,
    source: null,
    filePath: "",
    markdownContext: null,
  },
);

const { t } = useI18n();
// 外层按文件 id 重建，解析任务与 URL 的生命周期跟随该实例。
const { kind } = props;
const playable = kind === "audio" || kind === "video";
const image = kind === "image";
const media = playable || image;
const word = kind === "docx" || kind === "doc";
const sheet = kind === "sheet" || kind === "csv";
const sheets = ref<Array<{ name: string; rows: number; cols: number }> | null>(null);
const grid = ref<InstanceType<typeof PreviewGrid> | null>(null);
const dimensions = ref("");
const url = props.source?.url || (media && props.file ? URL.createObjectURL(props.file) : "");
const page = ref(1);
const pageCount = ref(1);
const paging = ref(false);
const container = ref<HTMLDivElement | null>(null);
const input = ref<HTMLInputElement | null>(null);
const query = ref("");
const matches = ref<Partial<DocumentSearchMatches>>({});
const zoom = ref(100);
const error = ref("");
const loading = ref(!media);
const controller = new AbortController();
let setZoom: ZoomHandler | undefined;
let cancelZoom: (() => void) | undefined;

let search: ((value: string, direction: number) => void) | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let pageHost: HTMLElement | undefined;
const scanning = ref(false);
let generation = 0;

function changeZoom(percent: number, event?: ZoomEventLike) {
  if (event?.type !== "wheel") cancelZoom?.();
  const next = clampZoom(percent);
  if (next === zoom.value) return;
  setZoom?.(next, event);
  zoom.value = next;
}

function bindViewport(viewport: HTMLElement) {
  const host = container.value;
  if (!host) return;
  const { signal } = controller;
  cancelZoom = bindPreviewGestures(viewport, { image, zoom, apply: changeZoom, signal });
  if (image || word || kind === "pdf") {
    // 分栏、工具栏和传输队列都会改变适配尺寸；仅尺寸真变时才重算缩放，
    // 跳过初次观察回调及高度未变的重复通知，避免多余的强制同步布局。
    let lastWidth = Math.round(host.clientWidth);
    let lastHeight = Math.round(host.clientHeight);
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        const width = Math.round(rect.width);
        const height = Math.round(rect.height);
        if (width === lastWidth && height === lastHeight) return;
        lastWidth = width;
        lastHeight = height;
      }
      setZoom?.(zoom.value);
    });
    observer.observe(host);
    signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  }
  setZoom?.(zoom.value);
}

function loadImage(event: Event) {
  const img = event.target as HTMLImageElement | null;
  const viewport = container.value;
  if (!img || !viewport) return;
  const { naturalWidth: width, naturalHeight: height } = img;
  dimensions.value = width + " × " + height;
  setZoom = (percent, zoomEvent) => {
    // 用外框尺寸计算适配宽度，避免滚动条出现后反过来改变基准倍率。
    const fit = Math.min(
      1,
      (viewport.offsetWidth - 32) / width,
      (viewport.offsetHeight - 32) / height,
    );
    if (fit <= 0) return;
    zoomAtPoint(viewport, img, percent / zoom.value, zoomPoint(zoomEvent), () => {
      img.style.width = (width * fit * percent) / 100 + "px";
    });
  };
  bindViewport(viewport);
}

// 输入时只定位当前页，显式查找上/下一处时才跨页扫描远程文件。
async function navigate(direction: number) {
  if (!search || !query.value || scanning.value || paging.value) return;
  const sourceId = props.source?.id;
  if (!sourceId) return;
  const value = query.value;
  if (searchTimer != null) {
    cancelSearchTimer();
    search(value, direction);
    if (pageCount.value === 1 || matches.value.current) return;
  }
  const { current, total } = matches.value;
  if (
    pageCount.value === 1 ||
    (direction > 0
      ? (current ?? 0) < Number.parseInt(String(total ?? 0))
      : (current ?? 0) > 1)
  ) {
    search(value, direction);
    return;
  }
  const ticket = ++generation;
  scanning.value = true;
  try {
    const last = pageCount.value;
    for (let offset = 1; offset < last;) {
      const index = (page.value - 1 + last + direction * offset) % last;
      const count = Math.min(8, last - offset, direction > 0 ? last - index : index + 1);
      const found = await findPreviewPage(sourceId, value, index, direction < 0, count);
      if (ticket !== generation || controller.signal.aborted) return;
      if (found != null) {
        await showPage(found + 1);
        if (direction < 0 && query.value === value && !controller.signal.aborted && !error.value) {
          search(value, -1);
        }
        return;
      }
      offset += count;
    }
    search(value, direction);
  } catch {
    if (ticket === generation && !controller.signal.aborted) fail();
  } finally {
    if (ticket === generation) scanning.value = false;
  }
}

async function showPage(number: number) {
  if (paging.value || (search && number === page.value)) return;
  if (!Number.isInteger(number) || number < 1 || number > pageCount.value) return;
  const sourceId = props.source?.id;
  if (!sourceId) return;
  cancelSearchTimer();
  generation++;
  scanning.value = false;
  paging.value = true;
  try {
    const data = await readPreviewPage(sourceId, number - 1);
    const host = container.value;
    if (controller.signal.aborted || !host) return;
    page.value = number;
    pageCount.value = data.count;
    pageHost?.replaceChildren(data.text);
    host.scrollTo(0, 0);
    search = documentSearch(host, updateMatches);
    search(query.value, 0);
  } catch (cause) {
    if (!controller.signal.aborted) {
      fail();
      if (cause === "tooLarge") error.value = "tooLarge";
    }
  } finally {
    paging.value = false;
  }
}

function updateMatches(value: Partial<DocumentSearchMatches>) {
  matches.value = value;
}

function fail() {
  controller.abort();
  error.value = "loadFailed";
  loading.value = false;
}

onMounted(async () => {
  if (!loading.value) return;
  const { signal } = controller;
  const initialViewport = container.value;
  if (!initialViewport) return;
  try {
    let pages: HTMLElement | undefined;
    let viewport: HTMLElement = initialViewport;
    if (kind === "pdf") {
      const { openPdf } = await import("./pdfPreview.ts");
      if (signal.aborted) return;
      const pdf = await openPdf(initialViewport, url, signal, updateMatches);
      setZoom = (percent, event) => pdf.zoom(percent, event as MouseEvent | undefined);
      search = pdf.find;
    } else if (word) {
      if (!props.file) throw new Error("Missing preview blob");
      ({ pages, viewport } = await openWord(viewport, props.file, kind, signal, onPreviewKey, props.fileName));
    } else {
      let content: string | DocumentFragment | undefined;
      if (props.file) {
        try {
          content = kind === "text"
            ? await props.file.text()
            : await renderDocument(props.file, kind, signal);
        } catch (cause) {
          if (!sheet || !props.source || errorMessage(cause) !== "tooLarge") throw cause;
        }
        if (signal.aborted) return;
      }
      if (content == null && sheet) {
        const sourceId = props.source?.id;
        if (!sourceId) return fail();
        const items = await previewSheets(sourceId);
        if (signal.aborted) return;
        if (!items.length) return fail();
        sheets.value = items;
        search = (value, direction) => {
          void grid.value?.find(value, direction);
        };
        loading.value = false;
        await nextTick();
        const gridPane = grid.value?.pane;
        if (!signal.aborted && gridPane) bindViewport(gridPane);
        return;
      }
      pages = document.createElement("div");
      viewport.append(pages);
      if (content != null) {
        pages.append(content);
        if (kind === "markdown") {
          const ctx = props.markdownContext;
          const resources =
            ctx?.connectionId && ctx?.sessionId && props.filePath
              ? createMarkdownSftpResources({
                  ...ctx,
                  filePath: props.filePath,
                  signal,
                })
              : null;
          enhanceMarkdownContent(pages, {
            t,
            signal,
            filePath: props.filePath,
            loadImage: resources?.loadImage,
            onOpenRelative: resources?.openRelativeFile,
            onOpenExternal: openExternalUrl,
          });
        }
      } else {
        pageHost = pages;
        await showPage(1);
        if (signal.aborted || error.value) return;
      }
    }
    if (pages) {
      const target = pages;
      setZoom = (percent, event) => {
        const fit = word ? Math.min(1, viewport.clientWidth / (target.offsetWidth || 1)) : 1;
        zoomAtPoint(viewport, target, percent / zoom.value, zoomPoint(event), () => {
          target.style.zoom = String((percent / 100) * fit);
        });
      };
      search ??= documentSearch(viewport, updateMatches);
    }
    if (signal.aborted) return;
    bindViewport(viewport);
    loading.value = false;
  } catch (cause) {
    if (!signal.aborted) {
      fail();
      if (cause === "tooLarge" || errorMessage(cause) === "tooLarge") error.value = "tooLarge";
    }
  }
});

onBeforeUnmount(() => {
  controller.abort();
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
});

function cancelSearchTimer() {
  clearTimeout(searchTimer);
  searchTimer = undefined;
}

watch(query, (value, _, cleanup) => {
  generation++;
  scanning.value = false;
  matches.value = {};
  if (paging.value) return;
  if (!value) return search?.("", 0);
  searchTimer = setTimeout(() => {
    searchTimer = undefined;
    search?.(value, 0);
  }, 180);
  cleanup(cancelSearchTimer);
});

function onPageInput(event: Event) {
  const target = event.currentTarget as HTMLInputElement | null;
  if (!target) return;
  void showPage(Number(target.value));
  target.value = String(page.value);
}

function onPreviewKey(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || loading.value || playable || error.value) return;
  const steps: Record<string, number> = { "+": 25, "=": 25, "-": -25, "0": 0 };
  const step = steps[event.key];
  if (step !== undefined) {
    event.preventDefault();
    event.stopPropagation();
    changeZoom(step ? zoom.value + step : 100);
    return;
  }
  if (event.key === "f" && input.value) {
    event.preventDefault();
    event.stopPropagation();
    input.value.focus();
    input.value.select();
  }
}
</script>

<template>
  <div
    class="sftp-preview-viewer"
    @keydown="onPreviewKey"
  >
    <p
      v-if="error"
      role="alert"
      class="sftp-preview-fallback"
    >
      {{ t("sftp.preview." + error) }}
    </p>
    <PreviewPlayer
      v-else-if="playable"
      :kind="kind"
      :src="url"
      :name="fileName"
      @error="fail"
    />
    <template v-else>
      <div
        v-if="!loading"
        class="preview-tools"
      >
        <span v-if="image">{{ dimensions }}</span>
        <span
          v-if="image"
          class="gesture-hint"
        >{{ t("sftp.preview.imageHint") }}</span>
        <div
          v-else
          class="search-tools"
        >
          <label class="sftp-search">
            <Search :size="15" />
            <input
              ref="input"
              v-model="query"
              type="search"
              :maxlength="sheet || pageCount > 1 ? 1024 : undefined"
              :placeholder="t(pageCount > 1 ? 'sftp.preview.findPage' : 'sftp.editor.search.find')"
              :aria-label="t(pageCount > 1 ? 'sftp.preview.findPage' : 'sftp.editor.search.find')"
              @keydown.enter="!$event.isComposing && navigate($event.shiftKey ? -1 : 1)"
              @keydown.esc.stop="query = ''"
            >
            <span v-if="scanning || paging">…</span>
            <span v-else-if="query">{{ matches.current || 0 }}/{{ matches.total || 0 }}</span></label>
          <AppTooltip
            :content="t('sftp.editor.search.previous')"
            side="top"
          >
            <button
              :aria-label="t('sftp.editor.search.previous')"
              type="button"
              class="sftp-icon-button"
              :disabled="!query || scanning || paging"
              @click="navigate(-1)"
            >
              <ChevronUp />
            </button>
          </AppTooltip>
          <AppTooltip
            :content="t('sftp.editor.search.next')"
            side="top"
          >
            <button
              :aria-label="t('sftp.editor.search.next')"
              type="button"
              class="sftp-icon-button"
              :disabled="!query || scanning || paging"
              @click="navigate(1)"
            >
              <ChevronDown />
            </button>
          </AppTooltip>
        </div>
        <div
          v-if="pageCount > 1"
          class="page-tools"
        >
          <AppTooltip
            :content="t('sftp.preview.previousPage')"
            side="top"
          >
            <button
              :aria-label="t('sftp.preview.previousPage')"
              type="button"
              class="sftp-icon-button"
              :disabled="paging || page === 1"
              @click="showPage(page - 1)"
            >
              <ChevronLeft />
            </button>
          </AppTooltip>
          <input
            type="number"
            :value="page"
            min="1"
            :max="pageCount"
            :disabled="paging"
            :aria-label="t('sftp.preview.page')"
            @change="onPageInput"
            @keydown.enter.prevent="onPageInput"
          >
          / {{ pageCount }}
          <AppTooltip
            :content="t('sftp.preview.nextPage')"
            side="top"
          >
            <button
              :aria-label="t('sftp.preview.nextPage')"
              type="button"
              class="sftp-icon-button"
              :disabled="paging || page === pageCount"
              @click="showPage(page + 1)"
            >
              <ChevronRight />
            </button>
          </AppTooltip>
        </div>
        <div class="zoom-tools">
          <AppTooltip
            :content="t('sftp.preview.zoomOut')"
            side="top"
          >
            <button
              :aria-label="t('sftp.preview.zoomOut')"
              type="button"
              class="sftp-icon-button"
              :disabled="zoom <= 25"
              @click="changeZoom(zoom - 25)"
            >
              <Minus />
            </button>
          </AppTooltip>
          <AppTooltip
            :content="t('sftp.preview.reset') + '\n' + t(image ? 'sftp.preview.imageHint' : 'sftp.preview.documentHint')"
            side="top"
          >
            <button
              :aria-label="t('sftp.preview.reset')"
              type="button"
              class="sftp-icon-button reset"
              @click="changeZoom(100)"
            >
              {{ zoom }}%
            </button>
          </AppTooltip>
          <AppTooltip
            :content="t('sftp.preview.zoomIn')"
            side="top"
          >
            <button
              :aria-label="t('sftp.preview.zoomIn')"
              type="button"
              class="sftp-icon-button"
              :disabled="zoom >= 400"
              @click="changeZoom(zoom + 25)"
            >
              <Plus />
            </button>
          </AppTooltip>
        </div>
      </div>
      <div class="preview-stage">
        <PreviewGrid
          v-if="sheets"
          :id="source?.id || ''"
          ref="grid"
          :sheets="sheets"
          :zoom="zoom"
          @matches="updateMatches"
          @error="fail"
        />
        <div
          v-else-if="image"
          ref="container"
          class="preview-viewport preview-media"
          :class="{ enlarged: zoom > 100 }"
          tabindex="0"
          @dblclick.left="changeZoom(zoom === 100 ? 200 : 100, $event)"
        >
          <img
            :src="url"
            decoding="async"
            :alt="fileName"
            draggable="false"
            @load="loadImage"
            @error="fail"
          >
        </div>
        <div
          v-else-if="word"
          ref="container"
          class="preview-viewport"
        />
        <div
          v-else-if="kind === 'pdf'"
          ref="container"
          class="preview-viewport"
          tabindex="0"
        >
          <div class="pdfViewer" />
        </div>
        <div
          v-else
          ref="container"
          class="preview-viewport preview-content"
          :class="{ plain: kind === 'text', markdown: kind === 'markdown', sheet }"
          tabindex="0"
        />
        <p
          v-if="loading"
          role="status"
          class="sftp-preview-fallback"
        >
          {{ t("sftp.editor.loading") }}
        </p>
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.sftp-preview-viewer {
  place-self: stretch;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  color: var(--text-primary);
  container-type: inline-size;
}

.sftp-preview-fallback {
  margin: auto;
}

.preview-tools,
.page-tools,
.search-tools,
.zoom-tools {
  display: flex;
  align-items: center;
  gap: 2px;
}

.preview-tools {
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 12px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-light);
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);

  svg {
    width: 16px;
    height: 16px;
    flex: none;
  }

  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .reset {
    width: 48px;
    color: var(--text-primary);
  }
}

.search-tools {
  flex: 1;
  min-width: min(190px, 100%);
  max-width: 340px;
}

.sftp-search {
  flex: 1;

  &:focus-within {
    border-color: var(--accent);
  }

  input {
    flex: 1;
    width: 0;
    border: 0;
    background: transparent;
    color: var(--text-primary);
    outline: none;
  }
}

.page-tools input {
  width: 5em;
  height: 28px;
  padding-inline: 5px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  text-align: right;
  color: var(--text-primary);
  outline: none;

  &:focus {
    border-color: var(--accent);
  }
}

.zoom-tools {
  margin-left: auto;
}

.gesture-hint {
  margin-left: 12px;
}

@container (width < 480px) {
  .search-tools {
    flex-basis: 100%;
    max-width: none;
  }

  .gesture-hint {
    display: none;
  }
}

.preview-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: grid;
  user-select: text;

  > .sftp-preview-fallback {
    position: relative;
    padding: 10px 16px;
    border: 1px solid var(--border-light);
    z-index: 1;
    background: var(--bg-primary);
    border-radius: var(--radius-md);
  }
}

.preview-viewport {
  position: absolute;
  inset: 0;
  overflow: auto;
}

.preview-media {
  display: flex;
  padding: 16px;
  cursor: zoom-in;
  user-select: none;
  overflow-anchor: none;
  overscroll-behavior: contain;

  &.enlarged {
    cursor: grab;
  }

  img {
    margin: auto;
    flex: none;
    max-width: none;
    height: auto;
    background: repeating-conic-gradient(#ececec 0 25%, #fff 0 50%) 0 / 16px 16px;
    box-shadow:
      0 0 0 1px rgb(0 0 0 / 7%),
      0 4px 18px rgb(0 0 0 / 12%);
  }
}

/* 文字预览默认继承 UI 字体、UI 字号与主题色（tokens.scss 根默认值）。 */
.preview-content {
  padding: clamp(12px, 3cqi, 24px);
  overflow-wrap: anywhere;

  &.plain {
    font-family: var(--font-mono);
    line-height: 1.6;
    tab-size: 4;
    white-space: pre-wrap;
  }

  &.sheet {
    :deep(table) {
      width: max-content;
      margin-bottom: 0.8em;
      border-collapse: collapse;
      font-variant-numeric: tabular-nums;
      line-height: 1.45;
    }

    :deep(td) {
      padding: 3px 8px;
      border: 1px solid var(--border);
      white-space: pre;
      vertical-align: bottom;
    }

    :deep(tr:hover) {
      background: var(--accent-light);
    }

    :deep(h2) {
      margin-bottom: 0.8em;
      font-size: 1.1em;
      font-weight: 600;
    }
  }
}
</style>

<style lang="scss" src="./markdownPreview.scss"></style>
