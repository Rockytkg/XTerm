import { computed, onBeforeUnmount, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useWorkspaceUiStore } from "../stores/workspaceUiStore.ts";
import { createRafThrottle } from "../utils/schedulers.ts";
import {
  clampWorkspaceSidebarWidth,
  isServiceSidebarView,
  isSidebarOpenForView,
  resolveSidebarToggle,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../utils/workspaceSidebar.ts";

export function useWorkspaceSidebar({
  isShellTab,
  sessionTabs,
}: {
  isShellTab: { value: boolean };
  sessionTabs: { readonly value: readonly unknown[] };
}) {
  const { rightSidebarView } = storeToRefs(useWorkspaceUiStore());
  const rightSidebarWidth = ref(WORKSPACE_SIDEBAR_MIN_WIDTH);
  const hasSession = computed(() => sessionTabs.value.length > 0);
  const rightSidebarOpen = computed(() =>
    isSidebarOpenForView(rightSidebarView.value, isShellTab.value, hasSession.value),
  );

  watch(
    hasSession,
    (value) => {
      if (!value && !isServiceSidebarView(rightSidebarView.value)) {
        rightSidebarView.value = null;
      }
    },
    { immediate: true },
  );

  function applyWorkspaceSplitLayout(layout?: number[] | null) {
    if (!rightSidebarOpen.value) return;
    const nextWidth = clampWorkspaceSidebarWidth(layout?.[1]);
    if (nextWidth !== null) rightSidebarWidth.value = nextWidth;
  }

  const handleWorkspaceSplitLayout = createRafThrottle(applyWorkspaceSplitLayout);

  function toggleRightSidebarView(view: string | null) {
    if (!isShellTab.value) return;
    rightSidebarView.value = resolveSidebarToggle(
      rightSidebarOpen.value ? rightSidebarView.value : null,
      view,
      hasSession.value,
    );
  }

  onBeforeUnmount(() => {
    handleWorkspaceSplitLayout.cancel();
  });

  return {
    handleWorkspaceSplitLayout,
    rightSidebarOpen,
    rightSidebarView,
    rightSidebarWidth,
    toggleRightSidebarView,
  };
}
