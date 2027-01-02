import { onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from "vue";
import { createLogger } from "../utils/logger.ts";
import { useTerminalDragDrop } from "./useTerminalDragDrop.ts";

export function useImportDrop(
  ext: string,
  importFile: (path: string) => unknown | Promise<unknown>,
  enabled: () => boolean,
) {
  const importRoot = ref<HTMLElement | null>(null);
  const preview = shallowRef<{
    accepted: string[];
    count: number;
    skipped: number;
    ext: string;
  } | null>(null);
  let drag: { accepted: string[]; count: number; skipped: number; ext: string } | null = null;

  function reset() {
    drag = null;
    preview.value = null;
  }

  function available() {
    return enabled() && importRoot.value?.getClientRects().length;
  }

  function inside(position: { x?: number; y?: number } | null | undefined) {
    const root = importRoot.value;
    if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y) || !available() || !root)
      return false;
    const scale = window.devicePixelRatio || 1;
    return root.contains(
      document.elementFromPoint((position?.x ?? 0) / scale, (position?.y ?? 0) / scale),
    );
  }

  function select(paths: string[]) {
    const unique = new Set(paths);
    const accepted = [...unique].filter((path) => path.toLowerCase().endsWith(ext));
    return { accepted, count: accepted.length, skipped: unique.size - accepted.length, ext };
  }

  const listener = useTerminalDragDrop({
    logger: createLogger("frontend.import.drop"),
    shouldListen: () => true,
    onDrag({
      type,
      paths,
      position,
    }: {
      type?: string;
      paths?: string[];
      position?: { x: number; y: number };
    }) {
      if (type === "leave" || type === "drop") return reset();
      // Tauri 的 over 事件只带坐标，文件列表仅在 enter 时计算一次。
      if (type === "enter") drag = select(paths ?? []);
      preview.value = drag && inside(position) ? drag : null;
    },
    async handleDrop(paths: string[], position: { x: number; y: number }) {
      if (!inside(position)) return;
      for (const path of select(paths ?? []).accepted) {
        if (!available()) break;
        await importFile(path);
      }
    },
  });
  watch(enabled, reset);
  onDeactivated(reset);
  onMounted(listener.attachDragDropListener);
  onBeforeUnmount(listener.disposeDragDropListener);
  return { importRoot, preview };
}
