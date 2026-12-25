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
import {
  WORKSPACE_SIDEBAR_MAX_WIDTH,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../../utils/workspaceSidebar";

const props = defineProps({
  handleWorkspaceSplitLayout: { type: Function, default: () => {} },
  handleWorkspaceTabbarAction: { type: Function, default: () => {} },
  onConnectionCreated: { type: Function, default: () => {} },
  onConnectTo: { type: Function, default: () => {} },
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

// collapsible 固定开启，避免展开时 reka 先按 min-size 重算再被 resize 覆盖；
// default-size 固定初始折叠值，开关只产生一次目标布局。
watch(
  [showRightSidebar, rightSidebarPanel],
  ([open, panel]) => {
    if (!panel) return;
    if (open) panel.resize(props.rightSidebarWidth);
    else panel.collapse();
  },
  { flush: "post" },
);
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
      collapsible
      :collapsed-size="0"
      :order="2"
      :default-size="0"
      :min-size="WORKSPACE_SIDEBAR_MIN_WIDTH"
      :max-size="WORKSPACE_SIDEBAR_MAX_WIDTH"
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
