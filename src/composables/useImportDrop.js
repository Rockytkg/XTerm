import { onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from "vue";
import { createLogger } from "../utils/logger";
import { useTerminalDragDrop } from "./useTerminalDragDrop";

export function useImportDrop(ext, importFile, enabled) {
  const importRoot = ref(null);
  const preview = shallowRef(null);
  let drag = null;

  function reset() {
    drag = null;
    preview.value = null;
  }

  function available() {
    return enabled() && importRoot.value?.getClientRects().length;
  }

  function inside(position) {
    if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y) || !available())
      return false;
    const scale = window.devicePixelRatio || 1;
    return importRoot.value.contains(
      document.elementFromPoint(position.x / scale, position.y / scale),
    );
  }

  function select(paths) {
    const unique = new Set(paths);
    const accepted = [...unique].filter((path) => path.toLowerCase().endsWith(ext));
    return { accepted, count: accepted.length, skipped: unique.size - accepted.length, ext };
  }

  const listener = useTerminalDragDrop({
    logger: createLogger("frontend.import.drop"),
    shouldListen: () => true,
    onDrag({ type, paths, position }) {
      if (type === "leave" || type === "drop") return reset();
      // Tauri 的 over 事件只带坐标，文件列表仅在 enter 时计算一次。
      if (type === "enter") drag = select(paths);
      preview.value = drag && inside(position) ? drag : null;
    },
    async handleDrop(paths, position) {
      if (!inside(position)) return;
      for (const path of select(paths).accepted) {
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
