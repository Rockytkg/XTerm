import { ref } from "vue";
import { useSortableList } from "./useSortableList.ts";

export function useWorkspaceTabDragSort({
  getTabIds,
  onReorder,
}: {
  getTabIds: () => string[];
  onReorder: (nextOrder: string[]) => unknown | Promise<unknown>;
}) {
  const listRef = ref<HTMLElement | null>(null);
  const { dragging, isClickSuppressed } = useSortableList({
    listRef,
    ids: getTabIds,
    draggable: ".workspace-session-tab-item",
    filter: ".tab-close-btn",
    delay: 170,
    delayOnTouchOnly: false,
    direction: "horizontal",
    scrollSensitivity: 42,
    scrollSpeed: 12,
    swapThreshold: 0.58,
    minItems: 1,
    classNames: {
      chosen: "ui-session-tab-sortable-chosen",
      ghost: "ui-session-tab-sortable-ghost",
      drag: "ui-session-tab-sortable-drag",
      fallback: "ui-session-tab-sortable-fallback",
    },
    onReorder,
  });

  return { dragging, isSelectionSuppressed: isClickSuppressed, listRef };
}
