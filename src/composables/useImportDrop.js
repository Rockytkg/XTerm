import { onBeforeUnmount, onMounted, ref } from "vue";
import { createLogger } from "../utils/logger";
import { useTerminalDragDrop } from "./useTerminalDragDrop";

export function useImportDrop(extension, importFile, enabled) {
  const root = ref(null);
  const listener = useTerminalDragDrop({
    logger: createLogger("frontend.import.drop"),
    shouldListen: () => true,
    async handleDrop(paths, position) {
      if (!root.value?.getClientRects().length || !enabled()) return;
      const scale = window.devicePixelRatio || 1;
      if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y)) return;
      const target = document.elementFromPoint(position.x / scale, position.y / scale);
      if (!target || !root.value.contains(target)) return;
      for (const path of new Set(paths)) {
        if (!root.value?.getClientRects().length || !enabled()) break;
        if (path.toLowerCase().endsWith(extension)) await importFile(path);
      }
    },
  });
  onMounted(listener.attachDragDropListener);
  onBeforeUnmount(listener.disposeDragDropListener);
  return root;
}
