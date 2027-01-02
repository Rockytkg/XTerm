<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { previewWindow, findPreviewCell } from "../../services/sftp.ts";
import { columnName, covers, gridAxis, gridWindow } from "./gridViewport.ts";
import type { GridAxis, GridRange } from "./gridViewport.ts";
import type { DocumentSearchMatches } from "./documentSearch.ts";

interface PreviewSheetInfo {
  name: string;
  rows: number;
  cols: number;
}

type GridCell = [number, number, string];

const props = defineProps<{
  id: string;
  sheets: PreviewSheetInfo[];
  zoom: number;
}>();
const emit = defineEmits<{
  matches: [matches: Partial<DocumentSearchMatches>];
  error: [];
}>();
const { t } = useI18n();
const pane = ref<HTMLDivElement | null>(null);
const sheet = ref(0);
const current = computed(() => props.sheets[sheet.value]);
const width = ref(0);
const height = ref(0);
const left = ref(0);
const top = ref(0);
const x = computed(() =>
  gridAxis(current.value.cols, (144 * props.zoom) / 100, width.value, left.value),
);
const y = computed(() =>
  gridAxis(current.value.rows, (28 * props.zoom) / 100, height.value, top.value),
);
const cells = shallowRef<GridCell[]>([]);
const selected = shallowRef<{ row: number; col: number } | null>(null);
const value = ref("");
const cached = shallowRef<GridRange | null>(null);
let frame: number | undefined;
let pending = false;
let stopped = false;
let ticket = 0;
let query = "";
let index = 0;

// 滚动期间最多一个窗口请求在途，跳过中间位置，保留旧窗口直至新数据到达。
async function refresh() {
  if (
    stopped ||
    pending ||
    !width.value ||
    !height.value ||
    covers(cached.value, sheet.value, x.value, y.value)
  ) {
    return;
  }
  const range = gridWindow(sheet.value, x.value, y.value);
  pending = true;
  try {
    // 极低缩放下，超宽屏可能超过单次 IPC 的单元格上限。
    const result: GridCell[] = [];
    const step = Math.min(1024, Math.floor(32768 / range.cols));
    for (let i = 0; i < range.rows; i += step) {
      const chunk = await previewWindow(props.id, {
        ...range,
        row: range.row + i,
        rows: Math.min(step, range.rows - i),
      });
      if (stopped || !covers(range, sheet.value, x.value, y.value)) break;
      result.push(...chunk);
    }
    if (stopped) return;
    if (covers(range, sheet.value, x.value, y.value)) {
      cached.value = range;
      cells.value = result;
    }
  } catch {
    if (stopped) return;
    if (covers(range, sheet.value, x.value, y.value)) {
      emit("error");
      return;
    }
  } finally {
    pending = false;
  }
  if (!covers(cached.value, sheet.value, x.value, y.value)) schedule();
}

function measure() {
  frame = undefined;
  const el = pane.value;
  if (!el) return;
  width.value = el.clientWidth;
  height.value = el.clientHeight;
  left.value = el.scrollLeft;
  top.value = el.scrollTop;
  refresh();
}

function schedule() {
  frame ??= requestAnimationFrame(measure);
}

const translation = computed(() => {
  if (!cached.value) return "";
  const dx = cached.value.col * x.value.size - x.value.offset;
  const dy = cached.value.row * y.value.size - y.value.offset;
  return `translate(${dx}px,${dy}px)`;
});

const observer = new ResizeObserver(schedule);
onMounted(() => {
  if (pane.value) observer.observe(pane.value);
  measure();
});
onBeforeUnmount(() => {
  stopped = true;
  ticket++;
  observer.disconnect();
  if (frame !== undefined) cancelAnimationFrame(frame);
});

watch(
  () => props.zoom,
  async (_, old) => {
    await nextTick();
    const el = pane.value;
    if (stopped || !el) return;
    const ratio = props.zoom / old;
    const axis = (count: number, a: GridAxis, extent: number, scroll: number) =>
      (gridAxis(count, a.size / ratio, extent, scroll).offset * ratio) / a.scale;
    el.scrollTo(
      axis(current.value.cols, x.value, width.value, left.value),
      axis(current.value.rows, y.value, height.value, top.value),
    );
    schedule();
  },
);

function switchSheet(number: number, fromSearch = false) {
  if (!fromSearch) ticket++;
  sheet.value = number;
  cells.value = [];
  cached.value = null;
  selected.value = null;
  pane.value?.scrollTo(0, 0);
  schedule();
}

function onSheetChange(event: Event) {
  const selectEl = event.currentTarget as HTMLSelectElement | null;
  if (selectEl) switchSheet(Number(selectEl.value));
}

function selectCell(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const cell = target?.dataset.cell;
  if (cell == null || !cells.value[Number(cell)]) return;
  ticket++;
  select(...cells.value[Number(cell)]);
}

async function select(row: number, col: number, text = "") {
  const target = { row, col };
  selected.value = target;
  value.value = text;
  if (text && !text.endsWith("…")) return;
  try {
    const result = await previewWindow(props.id, {
      sheet: sheet.value,
      row,
      col,
      rows: 1,
      cols: 1,
    });
    if (!stopped && selected.value === target) value.value = result[0]?.[2] ?? "";
  } catch {
    if (!stopped && selected.value === target) emit("error");
  }
}

async function find(term: string, direction: number) {
  if (term === query && !direction) return;
  const request = ++ticket;
  index = term === query ? index + direction : direction < 0 ? -1 : 0;
  query = term;
  selected.value = null;
  emit("matches", {});
  if (!term) return;
  try {
    const hit = (await findPreviewCell(props.id, term, index)) as {
      sheet: number;
      row: number;
      col: number;
      current: number;
      total: number;
    } | null;
    if (request !== ticket || !hit) return;
    index = hit.current - 1;
    emit("matches", hit);
    if (hit.sheet !== sheet.value) switchSheet(hit.sheet, true);
    await nextTick();
    const el = pane.value;
    if (request !== ticket || !el) return;
    const center = (i: number, a: GridAxis, extent: number) => ((i + 0.5) * a.size - extent / 2) / a.scale;
    el.scrollTo(
      center(hit.col, x.value, width.value),
      center(hit.row, y.value, height.value),
    );
    schedule();
    void select(hit.row, hit.col);
  } catch {
    if (request === ticket) emit("error");
  }
}
defineExpose({ find, pane });
</script>

<template>
  <div class="preview-grid">
    <div class="grid-bar">
      <select
        v-if="sheets.length > 1 || current.name"
        :value="sheet"
        :aria-label="t('sftp.preview.worksheet')"
        @change="onSheetChange"
      >
        <option
          v-for="(item, i) in sheets"
          :key="i"
          :value="i"
        >
          {{ item.name }}
        </option>
      </select>
      <span v-if="selected">{{ columnName(selected.col) }}{{ selected.row + 1 }}</span>
      <div :key="selected ? selected.row + '-' + selected.col : undefined">
        {{ selected ? value : "" }}
      </div>
    </div>
    <div class="grid-head columns">
      <span
        v-for="i in x.end - x.first"
        :key="x.first + i"
        :style="{ left: (x.first + i - 1) * x.size - x.offset + 'px' }"
      >{{ columnName(x.first + i - 1) }}</span>
    </div>
    <div class="grid-head rows">
      <span
        v-for="i in y.end - y.first"
        :key="y.first + i"
        :style="{ top: (y.first + i - 1) * y.size - y.offset + 'px' }"
      >{{ y.first + i }}</span>
    </div>
    <div
      ref="pane"
      class="grid-pane"
      tabindex="0"
      @scroll.passive="schedule"
    >
      <div :style="{ width: x.length + 'px', height: y.length + 'px' }">
        <div
          class="grid-layer"
          :style="{
            width: width + 'px',
            height: height + 'px',
            backgroundPosition: -x.offset + 'px ' + -y.offset + 'px',
          }"
        >
          <div
            v-if="cached"
            :style="{ transform: translation }"
          >
            <div
              v-memo="[cells, zoom]"
              @click="selectCell"
            >
              <div
                v-for="([r, c, text], i) in cells"
                :key="r * 16384 + c"
                class="grid-cell"
                :data-cell="i"
                :style="{
                  top: (r - cached.row) * y.size + 'px',
                  left: (c - cached.col) * x.size + 'px',
                }"
              >
                {{ text }}
              </div>
            </div>
          </div>
          <div
            v-if="selected"
            class="grid-selection"
            :style="{
              left: selected.col * x.size - x.offset + 'px',
              top: selected.row * y.size - y.offset + 'px',
            }"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.preview-grid {
  --cw: v-bind("x.size + 'px'");
  --rh: v-bind("y.size + 'px'");

  position: absolute;
  inset: 0;
  display: grid;
  grid-template: 30px 24px minmax(0, 1fr) / 64px minmax(0, 1fr);
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
}

.grid-bar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);

  select {
    max-width: 40%;
    padding: 2px 6px;
    border: 1px solid var(--border-light);
    border-radius: var(--radius-sm);
    color: inherit;
    background: var(--bg-secondary);
  }

  span {
    color: var(--accent);
    font-weight: 600;
  }

  div {
    flex: 1;
    height: 100%;
    line-height: 28px;
    white-space: pre;
    overflow: auto;
  }
}

.grid-head {
  position: relative;
  overflow: hidden;
  text-align: center;
  color: var(--text-secondary);

  span {
    position: absolute;
    border: 1px solid var(--border);
    overflow: hidden;
  }
}

.columns {
  grid-column: 2;
  line-height: 22px;

  span {
    width: var(--cw);
  }
}

.rows span {
  left: 0;
  width: 100%;
  height: var(--rh);
  line-height: var(--rh);
  font-size: min(12px, var(--rh));
}

.grid-pane {
  overflow: auto;
  overscroll-behavior: contain;
}

.grid-layer {
  position: sticky;
  top: 0;
  left: 0;
  overflow: hidden;
  background-image:
    linear-gradient(to left, var(--border-light) 1px, transparent 1px),
    linear-gradient(to top, var(--border-light) 1px, transparent 1px);
  background-size: var(--cw) var(--rh);
}

.grid-cell {
  position: absolute;
  width: var(--cw);
  height: var(--rh);
  line-height: var(--rh);
  font-size: calc(var(--rh) / 2);
  padding-inline: 0.35em;
  overflow: hidden;
  white-space: pre;
  text-overflow: ellipsis;

  &:hover {
    background: var(--accent-light);
  }
}

.grid-selection {
  position: absolute;
  width: var(--cw);
  height: var(--rh);
  pointer-events: none;
  box-shadow: inset 0 0 0 2px var(--accent);
}
</style>
