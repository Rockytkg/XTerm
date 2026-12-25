import { computed, onBeforeUnmount, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useWorkspaceUiStore } from "../stores/workspaceUiStore.js";
import { createRafThrottle } from "../utils/schedulers.js";
import {
  clampWorkspaceSidebarWidth,
  isServiceSidebarView,
  isSidebarOpenForView,
  resolveSidebarToggle,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../utils/workspaceSidebar.js";

export function useWorkspaceSidebar({ isShellTab, sessionTabs }) {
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

  function applyWorkspaceSplitLayout(layout) {
    if (!rightSidebarOpen.value) return;
    const nextWidth = clampWorkspaceSidebarWidth(layout?.[1]);
    if (nextWidth !== null) rightSidebarWidth.value = nextWidth;
  }

  const handleWorkspaceSplitLayout = createRafThrottle(applyWorkspaceSplitLayout);

  function toggleRightSidebarView(view) {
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
