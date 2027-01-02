<script setup lang="ts">
import { computed, defineAsyncComponent, watch } from "vue";
import { useWorkspaceUiStore } from "../../stores/workspaceUiStore.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import type { ProjectedSession } from "../../stores/connectionTypes.ts";
import { capabilitiesCan } from "../../utils/connectionCapabilities.ts";
import { isRdpProtocol, isVncProtocol } from "../../utils/connectionProtocols.ts";
import type { TerminalPanelOptionValues } from "./useWorkspaceDecks.ts";

const TerminalPanel = defineAsyncComponent(() => import("../../components/TerminalPanel.vue"));
const VncDesktopPane = defineAsyncComponent(() => import("../../components/VncDesktopPane.vue"));
const RdpDesktopPane = defineAsyncComponent(() => import("../../components/RdpDesktopPane.vue"));

interface TerminalResizePayload {
  cols: number;
  rows: number;
  widthPx: number;
  heightPx: number;
}

const props = withDefaults(
  defineProps<{
    activeConnectionId?: string;
    foregroundSessionId?: string;
    getRecordingActive?: (sessionId: string) => boolean;
    sessions?: ProjectedSession[];
    terminalOptions?: Partial<TerminalPanelOptionValues>;
  }>(),
  {
    activeConnectionId: "",
    foregroundSessionId: "",
    getRecordingActive: () => false,
    sessions: () => [],
    terminalOptions: () => ({}),
  },
);

const emit = defineEmits<{
  fontSizeChange: [fontSize: number];
  recordChunk: [sessionId: string, chunk: string];
  resize: [sessionId: string, size: TerminalResizePayload];
  retryConnection: [sessionId: string, options?: Record<string, unknown>];
  terminalReady: [sessionId: string];
}>();

const { getSessionVncBridge, getSessionRdpBridge } = useWorkspaceStore();
const workspaceUi = useWorkspaceUiStore();

// 在子面板收到后台状态前结束旧输入。此时已上屏的文字仍能发往原会话。
watch(
  () => props.foregroundSessionId,
  (id) => {
    const request = workspaceUi.terminalSearchRequest;
    if (request && request.sessionId !== id) workspaceUi.terminalSearchRequest = null;
  },
);

// 桌面协议握手期间尚无能力信息，仍需挂载对应面板。
const panes = computed(() => {
  const vnc: ProjectedSession[] = [];
  const rdp: ProjectedSession[] = [];
  const terminal: ProjectedSession[] = [];
  for (const session of props.sessions) {
    if (isVncProtocol(session.protocol)) vnc.push(session);
    else if (isRdpProtocol(session.protocol)) rdp.push(session);
    else if (!capabilitiesCan(session.capabilities, "video")) terminal.push(session);
  }
  // 标签栏拖动只改变导航顺序。Vue 移动带焦点的 DOM 子树会触发 blur，
  // 面板绝对定位，按稳定标识排列可让已挂载的输入框始终留在原节点上。
  terminal.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { vnc, rdp, terminal };
});

function onDesktopRetryConnection(sessionId: string, options?: Record<string, unknown>) {
  emit("retryConnection", sessionId, options);
}

function onTerminalFontSizeChange(fontSize: number) {
  emit("fontSizeChange", fontSize);
}

function onTerminalResize(sessionId: string, size: TerminalResizePayload) {
  emit("resize", sessionId, size);
}

function onTerminalRecordChunk(sessionId: string, chunk: string) {
  emit("recordChunk", sessionId, chunk);
}

function onTerminalReady(sessionId: string) {
  emit("terminalReady", sessionId);
}

function onRetryConnection(sessionId: string) {
  emit("retryConnection", sessionId);
}
</script>

<template>
  <section class="relative flex flex-1 min-h-0 overflow-hidden">
    <!-- 桌面会话渲染远程桌面面板替代终端；tab 切换复用会话切换。 -->
    <VncDesktopPane
      v-for="session in panes.vnc"
      v-show="session.id === activeConnectionId"
      :key="session.terminalKey || session.id"
      class="absolute inset-0"
      :active-connection="session"
      :connection-state="session.connectionState"
      :foreground="session.id === foregroundSessionId"
      :frontend-session-id="session.id"
      :vnc-bridge="getSessionVncBridge(session.id)"
      @retry-connection="onDesktopRetryConnection(session.id, $event)"
    />
    <RdpDesktopPane
      v-for="session in panes.rdp"
      v-show="session.id === activeConnectionId"
      :key="session.terminalKey || session.id"
      class="absolute inset-0"
      :active-connection="session"
      :connection-state="session.connectionState"
      :foreground="session.id === foregroundSessionId"
      :frontend-session-id="session.id"
      :rdp-bridge="getSessionRdpBridge(session.id)"
      @retry-connection="onDesktopRetryConnection(session.id, $event)"
    />
    <TerminalPanel
      v-for="session in panes.terminal"
      :key="session.terminalKey || session.id"
      v-bind="terminalOptions"
      class="absolute inset-0"
      :active-connection="session"
      :connection-state="session.connectionState"
      :session-id="session.sessionId || ''"
      :foreground="session.id === foregroundSessionId"
      :recording-active="getRecordingActive(session.id)"
      @terminal-font-size-change="onTerminalFontSizeChange"
      @terminal-resize="onTerminalResize(session.id, $event)"
      @terminal-record-chunk="onTerminalRecordChunk(session.id, $event)"
      @terminal-ready="onTerminalReady(session.id)"
      @retry-connection="onRetryConnection(session.id)"
    />
  </section>
</template>
