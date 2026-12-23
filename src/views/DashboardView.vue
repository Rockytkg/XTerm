<script setup>
import { storeToRefs } from "pinia";
import { useWorkspaceStore } from "../stores/workspaceStore";
import SftpPanel from "../components/SftpPanel.vue";
import TerminalWorkspacePane from "./workspace/TerminalWorkspacePane.vue";
import WorkspaceEmptyState from "./workspace/WorkspaceEmptyState.vue";
import { useWorkspaceDecks } from "./workspace/useWorkspaceDecks";

const workspace = useWorkspaceStore();

const props = defineProps({
  searchOpenToken: { type: Number, default: 0 },
});

const {
  activeConnectionInfo,
  activeRemoteWorkingDirectory,
  activeTab,
  activeTerminalSize,
  isDark,
  openSessions,
  preferences,
  sessionRecordings,
} = storeToRefs(workspace);

const { activeConnectionId, sftpConnection, runtimeModeFor, terminalOptions } = useWorkspaceDecks({
  activeConnectionInfo,
  activeTab,
  isDark,
  preferences,
});

// “无 SFTP 能力则切回 shell”由常驻的 AppShell 壳层控制器
// （useWorkspaceShellController 的 capabilities watch）统一负责，这里不再重复。

/**
 * Handles terminal resize events from TerminalWorkspacePane.
 * Guards against invalid dimensions before updating the store.
 * Geometry reporting is a pure data flow: it must never trigger connection
 * lifecycle actions. Reconnects only come from explicit intents (Enter retry
 * via workspace.reconnectSession, session clicks, deep-links, credential prompts).
 * @param {string} sessionId - The terminal session ID that triggered the resize
 * @param {{ cols?: number, rows?: number }} size - The new terminal dimensions
 */
function handleTerminalResize(sessionId, size) {
  if (activeConnectionId.value !== sessionId) return;
  const cols = Math.round(Number(size?.cols));
  const rows = Math.round(Number(size?.rows));
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
  if (activeTerminalSize.value.cols !== cols || activeTerminalSize.value.rows !== rows) {
    activeTerminalSize.value = { cols, rows };
  }
}

/**
 * Checks whether a terminal session currently has an active recording.
 * @param {string} sessionId - The terminal session ID to check
 */
function isRecordingActive(sessionId) {
  return !!sessionRecordings.value.get(sessionId)?.active;
}
</script>

<template>
  <div class="flex ui-fill-block flex-col overflow-hidden">
    <WorkspaceEmptyState v-if="!activeConnectionInfo" />

    <template v-else>
      <!-- v-show (not v-if): xterm.js addon attaches to the DOM and cannot
           tolerate being removed/re-added on tab switch. Pane stays mounted but hidden. -->
      <TerminalWorkspacePane
        v-show="activeTab === 'shell'"
        :active-connection-id="activeConnectionId"
        :runtime-mode-for="runtimeModeFor"
        :get-recording-active="isRecordingActive"
        :search-open-token="props.searchOpenToken"
        :sessions="openSessions"
        :terminal-options="terminalOptions"
        @font-size-change="preferences.terminalFontSize = $event"
        @record-chunk="workspace.recordTerminalChunk"
        @resize="handleTerminalResize"
        @retry-connection="workspace.reconnectSession"
        @terminal-ready="workspace.markTerminalPresentationReady"
      />

      <section
        v-if="sftpConnection"
        class="relative flex flex-1 min-h-0 overflow-hidden"
      >
        <SftpPanel
          :key="activeConnectionId"
          class="absolute inset-0"
          :connection="sftpConnection"
          :session-id="sftpConnection.sessionId"
          :working-directory="activeRemoteWorkingDirectory"
          visible
        />
      </section>
    </template>
  </div>
</template>
