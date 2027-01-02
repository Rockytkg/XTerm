import { computed } from "vue";

const ROW_HEIGHT = 34;
const OVERSCAN_ROWS = 8;
const VIRTUALIZE_AFTER = 80;

export function useSftpVisibleRows(
  props: {
    parentDirectoryEntry?: any;
    creatingEntry?: unknown;
    loading?: boolean;
    filteredRemoteFiles: any[];
  },
  scrollTop: { value: number },
  viewportHeight: { value: number },
) {
  const leadingRows = computed<Array<{ type: string; key: string; entry?: any }>>(() => {
    const rows: Array<{ type: string; key: string; entry?: any }> = [];
    if (props.parentDirectoryEntry) {
      rows.push({ type: "parent", key: "parent", entry: props.parentDirectoryEntry });
    }
    if (props.creatingEntry) rows.push({ type: "creating", key: "creating" });
    return rows;
  });

  // 先计算窗口，再包装可见条目。仅跨行滚动时更新窗口。
  const firstRow = computed(() => Math.floor(scrollTop.value / ROW_HEIGHT));
  const visibleRange = computed(() => {
    const count = props.loading ? 0 : leadingRows.value.length + props.filteredRemoteFiles.length;
    if (count <= VIRTUALIZE_AFTER) return { start: 0, end: count, top: 0, bottom: 0 };

    const visibleCount =
      Math.max(1, Math.ceil(viewportHeight.value / ROW_HEIGHT) - 1) + OVERSCAN_ROWS * 2;
    const start = Math.max(0, Math.min(count - visibleCount, firstRow.value - OVERSCAN_ROWS));
    const end = Math.min(count, start + visibleCount);
    return { start, end, top: start * ROW_HEIGHT, bottom: (count - end) * ROW_HEIGHT };
  });

  const visibleRows = computed(() => {
    const { start, end } = visibleRange.value;
    const prefix = leadingRows.value;
    const rows = prefix.slice(start, end);
    for (let i = Math.max(start, prefix.length); i < end; i++) {
      const entry = props.filteredRemoteFiles[i - prefix.length];
      rows.push({ type: "entry", key: entry.path, entry });
    }
    return rows;
  });

  return { visibleRange, visibleRows };
}
