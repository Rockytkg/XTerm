<script setup>
import { computed, ref, watch } from "vue";
import { RouterView, useRoute } from "vue-router";
import { storeToRefs } from "pinia";
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui";
import { useI18n } from "vue-i18n";
import WorkspaceSidebar from "../../components/WorkspaceSidebar.vue";
import WorkspaceTabbar from "../../components/WorkspaceTabbar.vue";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { focusTerminal } from "../../services/scripting/bridges";
import { blurActiveElement } from "../../utils/focusGuards";

const props = defineProps({
  handleWorkspaceSplitLayout: { type: Function, default: () => { } },
  handleWorkspaceTabbarAction: { type: Function, default: () => { } },
  onConnectionCreated: { type: Function, default: () => { } },
  onConnectTo: { type: Function, default: () => { } },
  rightSidebarMaxWidth: { type: Number, required: true },
  rightSidebarMinWidth: { type: Number, required: true },
  rightSidebarOpen: { type: Boolean, default: false },
  rightSidebarSearchToken: { type: Number, default: 0 },
  rightSidebarView: { type: String, default: null },
  rightSidebarWidth: { type: Number, required: true },
  tabbarSideButtons: { type: Array, default: () => [] },
});

const { t } = useI18n();
const route = useRoute();
const workspace = useWorkspaceStore();
const {
  activeConnection,
  activeConnectionInfo,
  activeConnectionState,
  activeRemoteWorkingDirectory,
  activeRuntimeMetrics,
  activeTab,
  connectionProfiles,
  openSessions: sessionTabs,
} = storeToRefs(workspace);

const isWorkspace = computed(() => route.name === "workspace");
const isShellWorkspace = computed(() => isWorkspace.value && activeTab.value === "shell");
const showRightSidebar = computed(() => isShellWorkspace.value && props.rightSidebarOpen);
const rightSidebarPanel = ref(null);

function selectSession(id) {
  // 标签阻止了鼠标默认聚焦，主动选择会话时需结束侧栏编辑。
  if (isShellWorkspace.value) {
    blurActiveElement({ within: ".app-right-sidebar-shell" });
    if (id === activeConnection.value) {
      focusTerminal(id);
      return;
    }
  }
  workspace.selectConnection(id);
}

// 等 SplitterPanel 收到新的 collapsible 后再折叠，避免动画期间反复调整终端尺寸。
function syncSidebarPanel() {
  const panel = rightSidebarPanel.value;
  if (!panel) return;
  if (showRightSidebar.value) panel.resize(props.rightSidebarWidth);
  else panel.collapse();
}

watch(showRightSidebar, syncSidebarPanel, { flush: "post" });
</script>

<template>
  <SplitterGroup
    direction="horizontal"
    class="app-workspace-split"
    @layout="handleWorkspaceSplitLayout"
  >
    <SplitterPanel
      :order="1"
      :min-size="35"
      class="app-main-panel"
    >
      <WorkspaceTabbar
        v-if="isWorkspace"
        :tabs="sessionTabs"
        :active-id="activeConnection"
        :allow-create-connection="activeTab !== 'sftp'"
        :connections="connectionProfiles"
        :connect-protocol-filter="activeTab === 'sftp' ? 'ssh' : ''"
        :side-buttons="tabbarSideButtons"
        :new-connection-label="t('header.newConnection')"
        :no-sessions-label="t('workspace.noActiveSessions')"
        :close-label="t('actions.close')"
        @select="selectSession"
        @close="workspace.closeSession"
        @reorder="workspace.reorderSessionTabs"
        @connect="onConnectTo"
        @connection-created="onConnectionCreated"
        @side-action="handleWorkspaceTabbarAction"
      />
      <RouterView v-slot="{ Component }">
        <KeepAlive>
          <component
            :is="Component"
            v-if="route.name === 'workspace'"
            :search-open-token="rightSidebarSearchToken"
          />
        </KeepAlive>
        <component
          :is="Component"
          v-if="route.name !== 'workspace'"
        />
      </RouterView>
    </SplitterPanel>

    <SplitterResizeHandle
      class="app-right-resize-handle"
      :class="{ 'app-right-resize-handle-hidden': !showRightSidebar }"
      :disabled="!showRightSidebar"
      :tabindex="showRightSidebar ? 0 : -1"
    >
      <div class="app-right-resize-handle-grip" />
    </SplitterResizeHandle>

    <SplitterPanel
      ref="rightSidebarPanel"
      :collapsible="!showRightSidebar"
      :collapsed-size="0"
      :order="2"
      :default-size="showRightSidebar ? rightSidebarWidth : 0"
      :min-size="rightSidebarMinWidth"
      :max-size="rightSidebarMaxWidth"
      size-unit="px"
      class="app-right-gutter"
      :class="{ 'app-right-gutter-open': showRightSidebar }"
    >
      <aside class="app-right-sidebar-shell">
        <WorkspaceSidebar
          v-if="showRightSidebar"
          :active-connection="activeConnectionInfo"
          :active-connection-state="activeConnectionState"
          :active-view="rightSidebarView"
          :runtime-metrics="rightSidebarView === 'performance' ? activeRuntimeMetrics : null"
          :working-directory="activeRemoteWorkingDirectory"
        />
      </aside>
    </SplitterPanel>
  </SplitterGroup>
</template>
