import { ref } from "vue";
import { defineStore } from "pinia";

export const useWorkspaceUiStore = defineStore("workspaceUi", () => {
  const navExpanded = ref(false);
  const rightSidebarView = ref<string | null>(null);
  const terminalSearchRequest = ref<{ sessionId: string } | null>(null);

  function toggleNavExpanded() {
    navExpanded.value = !navExpanded.value;
  }

  function requestTerminalSearch(sessionId: string) {
    if (sessionId) terminalSearchRequest.value = { sessionId };
  }

  return {
    navExpanded,
    rightSidebarView,
    terminalSearchRequest,
    toggleNavExpanded,
    requestTerminalSearch,
  };
});
