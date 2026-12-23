<script setup>
import { computed, defineAsyncComponent } from "vue";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { capabilitiesCan } from "../../utils/connectionCapabilities";
import { isRdpProtocol, isVncProtocol } from "../../utils/connectionProtocols";

const TerminalPanel = defineAsyncComponent(() => import("../../components/TerminalPanel.vue"));
const VncDesktopPane = defineAsyncComponent(() => import("../../components/VncDesktopPane.vue"));
const RdpDesktopPane = defineAsyncComponent(() => import("../../components/RdpDesktopPane.vue"));

const props = defineProps({
  activeConnectionId: { type: String, default: "" },
  runtimeModeFor: { type: Function, required: true },
  getRecordingActive: { type: Function, default: () => false },
  searchOpenToken: { type: Number, default: 0 },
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
      :frontend-session-id="session.id"
      :rdp-bridge="sessionRegistry.getRdpBridge(session.id)"
      @retry-connection="(options) => emit('retryConnection', session.id, options)"
    />
    <TerminalPanel
      v-for="session in panes.terminal"
      v-show="session.id === activeConnectionId"
      :key="session.terminalKey || session.id"
      v-bind="terminalOptions"
      class="absolute inset-0"
      :active-connection="session"
      :connection-state="session.connectionState"
      :session-id="session.sessionId || ''"
      :visible="session.id === activeConnectionId"
      :runtime-mode="runtimeModeFor(session.id)"
      :recording-active="getRecordingActive(session.id)"
      :search-open-token="searchOpenToken"
      @terminal-font-size-change="emit('fontSizeChange', $event)"
      @terminal-resize="emit('resize', session.id, $event)"
      @terminal-record-chunk="emit('recordChunk', session.id, $event)"
      @terminal-ready="emit('terminalReady', session.id)"
      @retry-connection="emit('retryConnection', session.id)"
    />
  </section>
</template>
