<script setup>
import { computed, defineAsyncComponent, watch } from "vue";
import { useWorkspaceUiStore } from "../../stores/workspaceUiStore";
import { releaseSessionFocus } from "../../utils/focusGuards";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { capabilitiesCan } from "../../utils/connectionCapabilities";
import { isRdpProtocol, isVncProtocol } from "../../utils/connectionProtocols";

const TerminalPanel = defineAsyncComponent(() => import("../../components/TerminalPanel.vue"));
const VncDesktopPane = defineAsyncComponent(() => import("../../components/VncDesktopPane.vue"));
const RdpDesktopPane = defineAsyncComponent(() => import("../../components/RdpDesktopPane.vue"));

const props = defineProps({
  activeConnectionId: { type: String, default: "" },
  foregroundSessionId: { type: String, default: "" },
  getRecordingActive: { type: Function, default: () => false },
  sessions: { type: Array, default: () => [] },
  terminalOptions: { type: Object, default: () => ({}) },
});

const emit = defineEmits([
  "fontSizeChange",
  "recordChunk",
  "resize",
  "retryConnection",
  "terminalReady",
]);

const { sessionRegistry } = useWorkspaceStore();
const workspaceUi = useWorkspaceUiStore();

// 在子面板收到后台状态前结束旧输入。此时已上屏的文字仍能发往原会话。
watch(
  () => props.foregroundSessionId,
  (id, previous) => {
    if (previous) releaseSessionFocus(previous);
    const request = workspaceUi.terminalSearchRequest;
    if (request && request.sessionId !== id) workspaceUi.terminalSearchRequest = null;
  },
);

// 桌面协议握手期间尚无能力信息，仍需挂载对应面板。
const panes = computed(() => {
  const vnc = [];
  const rdp = [];
  const terminal = [];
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
      :vnc-bridge="sessionRegistry.getVncBridge(session.id)"
      @retry-connection="(options) => emit('retryConnection', session.id, options)"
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
      :rdp-bridge="sessionRegistry.getRdpBridge(session.id)"
      @retry-connection="(options) => emit('retryConnection', session.id, options)"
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
      @terminal-font-size-change="emit('fontSizeChange', $event)"
      @terminal-resize="emit('resize', session.id, $event)"
      @terminal-record-chunk="emit('recordChunk', session.id, $event)"
      @terminal-ready="emit('terminalReady', session.id)"
      @retry-connection="emit('retryConnection', session.id)"
    />
  </section>
</template>
