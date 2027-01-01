<script setup>
import { storeToRefs } from "pinia";
import { useWorkspaceStore } from "../stores/workspaceStore";
import SftpPanel from "../components/SftpPanel.vue";
import TerminalWorkspacePane from "./workspace/TerminalWorkspacePane.vue";
import WorkspaceEmptyState from "./workspace/WorkspaceEmptyState.vue";
import { useWorkspaceDecks } from "./workspace/useWorkspaceDecks";

const workspace = useWorkspaceStore();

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

const { activeConnectionId, sftpConnection, foregroundSessionId, terminalOptions } = useWorkspaceDecks({
  activeConnectionInfo,
  activeTab,
  isDark,
  preferences,
});

// “无 SFTP 能力则切回 shell”由常驻的 AppShell 壳层控制器
// （useWorkspaceShellController 的 capabilities watch）统一负责，这里不再重复。

/**
 * 处理终端尺寸上报：仅在校验尺寸有效且属于当前连接后更新 store，不触发重连等生命周期操作；
 * 重连只由显式操作（回车重试、点击会话、深链、凭证弹窗）发起。
 * @param {string} sessionId - 触发尺寸变化的终端会话 ID
 * @param {{ cols?: number, rows?: number }} size - 新的终端尺寸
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

function isRecordingActive(sessionId) {
  return !!sessionRecordings.value.get(sessionId)?.active;
}
</script>

<template>
  <div class="flex ui-fill-block flex-col overflow-hidden">
    <WorkspaceEmptyState v-if="!activeConnectionInfo" />

    <template v-else>
      <!-- 用 v-show 而非 v-if：xterm.js 插件挂载在 DOM 上，切换标签时不能承受节点移除再插入，面板保持挂载仅隐藏。 -->
      <TerminalWorkspacePane
        v-show="activeTab === 'shell'"
        :active-connection-id="activeConnectionId"
        :foreground-session-id="foregroundSessionId"
        :get-recording-active="isRecordingActive"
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
