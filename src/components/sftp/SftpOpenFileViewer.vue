<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Minus, Plus, Search } from "@lucide/vue";
import PreviewGrid from "./PreviewGrid.vue";
import PreviewPlayer from "./PreviewPlayer.vue";
import { openWord } from "./wordPreview";
import { findPreviewPage, readPreviewPage, previewSheets } from "../../services/sftp";
import { renderDocument } from "./renderDocument";
import { documentSearch } from "./documentSearch";

const props = defineProps({
  file: { type: Blob, default: null },
  source: { type: Object, default: null },
  fileName: { type: String, required: true },
  kind: { type: String, required: true },
});

const { t } = useI18n();
// 外层按文件 id 重建，解析任务与 URL 的生命周期跟随该实例。
const { kind } = props;
const playable = kind === "audio" || kind === "video";
const media = playable || kind === "image";
const word = kind === "docx" || kind === "doc";
const sheet = kind === "sheet" || kind === "csv";
const sheets = ref(null);
const grid = ref(null);
const dimensions = ref("");
const url = props.source?.url || (media ? URL.createObjectURL(props.file) : "");
const page = ref(1);
const pageCount = ref(1);
const paging = ref(false);
const container = ref(null);
const input = ref(null);
const query = ref("");
const matches = ref({});
const zoom = ref(100);
const error = ref("");
const loading = ref(!media);
const controller = new AbortController();
let setZoom;
let search;
let pageHost;
const scanning = ref(false);
let generation = 0;

// 输入时只定位当前页，显式查找上/下一处时才跨页扫描远程文件。
async function navigate(direction) {
  if (!query.value || scanning.value || paging.value) return;
  const value = query.value;
  const { current, total } = matches.value;
  if (pageCount.value === 1 || (direction > 0 ? current < Number.parseInt(total) : current > 1)) {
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
      const found = await findPreviewPage(props.source.id, value, index, direction < 0, count);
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

async function showPage(number) {
  if (paging.value || !Number.isInteger(number) || number < 1 || number > pageCount.value) return;
  generation++;
  scanning.value = false;
  paging.value = true;
  try {
    const data = await readPreviewPage(props.source.id, number - 1);
    if (controller.signal.aborted) return;
    page.value = number;
    pageCount.value = data.count;
    pageHost.replaceChildren(data.text);
    container.value.scrollTo(0, 0);
    search = documentSearch(container.value, updateMatches);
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

function updateMatches(value) {
  matches.value = value;
}

function fail() {
  error.value = "loadFailed";
  loading.value = false;
}

onMounted(async () => {
  if (!loading.value) return;
  const { signal } = controller;
  try {
    let pages;
    let viewport = container.value;
    if (kind === "pdf") {
      const { openPdf } = await import("./pdfPreview");
      if (signal.aborted) return;
      const pdf = await openPdf(container.value, url, signal, updateMatches);
      setZoom = pdf.zoom;
      search = pdf.find;
    } else if (word) {
      ({ pages, viewport } = await openWord(viewport, props.file, kind, signal, focusSearch));
    } else {
      let content;
      if (props.file) {
        try {
          content = kind === "text"
            ? await props.file.text()
            : await renderDocument(props.file, kind, signal);
        } catch (cause) {
          if (!sheet || !props.source || cause.message !== "tooLarge") throw cause;
        }
        if (signal.aborted) return;
      }
      if (content == null && sheet) {
        sheets.value = await previewSheets(props.source.id);
        search = (value, direction) => grid.value?.find(value, direction);
        loading.value = false;
        return;
      }
      pages = document.createElement("div");
      viewport.append(pages);
      if (content != null) {
        pages.append(content);
      } else {
        pageHost = pages;
        await showPage(1);
        if (signal.aborted || error.value) return;
      }
    }
    if (pages) {
      setZoom = (percent) => {
        const fit = word ? Math.min(1, viewport.clientWidth / (pages.offsetWidth || 1)) : 1;
        pages.style.zoom = (percent / 100) * fit;
      };
      search ??= documentSearch(viewport, updateMatches);
    }
    // 分栏和传输队列会改变可用空间，100% 以适合当前面板的页宽为基准。
    if (word || kind === "pdf") {
      const observer = new ResizeObserver(() => setZoom(zoom.value));
      observer.observe(container.value);
      signal.addEventListener("abort", () => observer.disconnect());
    }
    setZoom(zoom.value);
    loading.value = false;
  } catch (cause) {
    if (!signal.aborted) {
      controller.abort();
      fail();
      if (cause === "tooLarge" || cause.message === "tooLarge") error.value = "tooLarge";
    }
  }
});

onBeforeUnmount(() => {
  controller.abort();
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
});

watch(zoom, (value) => setZoom?.(value));
watch(query, (value, _, cleanup) => {
  generation++;
  scanning.value = false;
  const timer = setTimeout(() => search(value, 0), 180);
  cleanup(() => clearTimeout(timer));
});

function focusSearch(event) {
  if ((event.ctrlKey || event.metaKey) && event.key === "f" && input.value) {
    event.preventDefault();
    input.value.focus();
    input.value.select();
  }
}
</script>

<template>
  <div
    class="sftp-preview-viewer"
    @keydown="focusSearch"
  >
    <p
      v-if="error"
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
        <span v-if="kind === 'image'">{{ dimensions }}</span>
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
              @keydown.enter.prevent="navigate($event.shiftKey ? -1 : 1)"
            >
            <span v-if="scanning">…</span>
            <span v-else-if="query">{{ matches.current || 0 }}/{{ matches.total || 0 }}</span></label>
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.editor.search.previous')"
            :disabled="!query || scanning || paging"
            @click="navigate(-1)"
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.editor.search.next')"
            :disabled="!query || scanning || paging"
            @click="navigate(1)"
          >
            <ChevronDown />
          </button>
        </div>
        <div
          v-if="pageCount > 1"
          class="page-tools"
        >
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.preview.previousPage')"
            :disabled="paging || page === 1"
            @click="showPage(page - 1)"
          >
            <ChevronLeft />
          </button>
          <input
            type="number"
            :value="page"
            min="1"
            :max="pageCount"
            :disabled="paging"
            :aria-label="t('sftp.preview.page')"
            @change="showPage(+$event.target.value); $event.target.value = page"
            @keydown.enter="$event.target.blur()"
          >
          / {{ pageCount }}
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.preview.nextPage')"
            :disabled="paging || page === pageCount"
            @click="showPage(page + 1)"
          >
            <ChevronRight />
          </button>
        </div>
        <div class="zoom-tools">
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.preview.zoomOut')"
            :disabled="zoom <= 25"
            @click="zoom -= 25"
          >
            <Minus />
          </button>
          <button
            type="button"
            class="sftp-icon-button reset"
            :title="t('sftp.preview.reset')"
            @click="zoom = 100"
          >
            {{ zoom }}%
          </button>
          <button
            type="button"
            class="sftp-icon-button"
            :title="t('sftp.preview.zoomIn')"
            :disabled="zoom >= 400"
            @click="zoom += 25"
          >
            <Plus />
          </button>
        </div>
      </div>
      <div class="preview-stage">
        <PreviewGrid
          v-if="sheets"
          :id="source.id"
          ref="grid"
          :sheets="sheets"
          :zoom="zoom"
          @matches="updateMatches"
          @error="fail"
        />
        <div
          v-else-if="kind === 'image'"
          class="preview-media"
        >
          <img
            :src="url"
            :alt="fileName"
            :style="{ zoom: zoom / 100, maxWidth: zoom + '%', maxHeight: zoom + '%' }"
            @load="dimensions = $event.target.naturalWidth + ' × ' + $event.target.naturalHeight"
            @dblclick="zoom = zoom === 100 ? 200 : 100"
            @error="fail"
          >
        </div>
        <div
          v-else-if="word"
          ref="container"
          :title="fileName"
          class="preview-word"
        />
        <div
          v-else-if="kind === 'pdf'"
          ref="container"
          class="preview-pdf"
          tabindex="0"
        >
          <div class="pdfViewer" />
        </div>
        <div
          v-else
          ref="container"
          class="preview-content"
          :class="{ plain: kind === 'text', sheet }"
          tabindex="0"
        />
        <p
          v-if="loading"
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
  background: var(--bg-secondary);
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
  padding: 5px 10px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-primary);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);

  svg {
    width: 16px;
    height: 16px;
    flex: none;
  }

  .reset {
    width: 48px;
    color: var(--text-primary);
  }
}

.search-tools {
  flex: 1;
  min-width: 170px;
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
    color: var(--text-primary);
    outline: none;
  }
}

.page-tools input {
  width: 5em;
  text-align: right;
  color: var(--text-primary);
}

.zoom-tools {
  margin-left: auto;
}

.preview-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  user-select: text;
  display: grid;
}

.preview-media,
.preview-word,
.preview-pdf,
.preview-content {
  position: absolute;
  inset: 0;
  overflow: auto;
}

.preview-media {
  display: flex;
  padding: 16px;
  background: repeating-conic-gradient(var(--bg-secondary) 0 25%, var(--bg-primary) 0 50%) 0 / 20px
    20px;

  img {
    margin: auto;
    flex: none;
    cursor: zoom-in;
    box-shadow: 0 2px 12px rgb(0 0 0 / 12%);
  }
}

.preview-content {
  background: var(--bg-primary);
  padding: 1.5em;
  font-size: 15px;
  line-height: 1.6;
  overflow-wrap: anywhere;

  &.sheet :deep(table) {
    width: max-content;
    font-size: 14px;
    border-collapse: collapse;
    color: #202124;
    background: white;
    line-height: 1.25;
  }

  &.sheet :deep(td) {
    padding: 2px 5px;
    border-color: #d4d7dc;
    vertical-align: bottom;
  }

  &.plain,
  :deep(pre) {
    white-space: pre-wrap;
    font-family: monospace;
  }

  :deep(h1) {
    font-size: 2em;
  }

  :deep(h2) {
    font-size: 1.5em;
  }

  :deep(:is(h1, h2, h3, h4, h5, h6, th, strong)) {
    font-weight: 600;
  }

  :deep(:is(p, pre, table, ul, ol, blockquote, h1, h2, h3)) {
    margin-bottom: 0.8em;
  }

  :deep(ul) {
    list-style: disc;
    padding-left: 2em;
  }

  :deep(ol) {
    list-style: decimal;
    padding-left: 2em;
  }

  :deep(:is(th, td)) {
    border: 1px solid var(--border);
    padding: 0.3em 0.7em;
    white-space: pre;
  }

  :deep(:is(pre, code, th, blockquote)) {
    background: var(--bg-secondary);
  }

  :deep(:is(pre, blockquote)) {
    padding: 0.7em;
  }
}
</style>
