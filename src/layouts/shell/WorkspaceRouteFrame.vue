<script setup lang="ts">
import { computed, nextTick } from "vue";
import { RouterView, useRoute } from "vue-router";
import { storeToRefs } from "pinia";
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui";
import { useI18n } from "vue-i18n";
import WorkspaceSidebar from "../../components/WorkspaceSidebar.vue";
import WorkspaceTabbar from "../../components/WorkspaceTabbar.vue";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import { focusSessionInputSurface } from "../../services/sessionFocusRegistry.ts";
import { useWorkspaceShellContext } from "../../composables/workspaceShellContext.ts";
import {
  WORKSPACE_SIDEBAR_MAX_WIDTH,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../../utils/workspaceSidebar.ts";

const {
  handleWorkspaceSplitLayout,
  handleWorkspaceTabbarAction,
  onConnectionCreated,
  onConnectTo,
  rightSidebarOpen,
  rightSidebarView,
  rightSidebarWidth,
  tabbarSideButtons,
} = useWorkspaceShellContext();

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
const showRightSidebar = computed(() => isShellWorkspace.value && rightSidebarOpen.value);
const sidebarActiveConnection = computed(() => activeConnectionInfo.value ?? undefined);
const sidebarRuntimeMetrics = computed(() =>
  rightSidebarView.value === "performance" ? (activeRuntimeMetrics.value ?? undefined) : undefined,
);

function selectSession(id: string) {
  workspace.selectConnection(id);
  // 标签阻止了 mousedown 默认聚焦；点击标签是显式切换会话意图，DOM 提交后把焦点交给目标输入面。
  if (isShellWorkspace.value) {
    nextTick(() => focusSessionInputSurface(id));
  }
}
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
          />
        </KeepAlive>
        <component
          :is="Component"
          v-if="route.name !== 'workspace'"
        />
      </RouterView>
    </SplitterPanel>

    <SplitterResizeHandle
      v-if="showRightSidebar"
      class="app-right-resize-handle"
    >
      <div class="app-right-resize-handle-grip" />
    </SplitterResizeHandle>

    <SplitterPanel
      v-if="showRightSidebar"
      :order="2"
      :default-size="rightSidebarWidth"
      :min-size="WORKSPACE_SIDEBAR_MIN_WIDTH"
      :max-size="WORKSPACE_SIDEBAR_MAX_WIDTH"
      size-unit="px"
      class="app-right-gutter"
    >
      <aside class="app-right-sidebar-shell">
        <WorkspaceSidebar
          :active-connection="sidebarActiveConnection"
          :active-connection-state="activeConnectionState"
          :active-view="rightSidebarView ?? undefined"
          :runtime-metrics="sidebarRuntimeMetrics"
          :working-directory="activeRemoteWorkingDirectory"
        />
      </aside>
    </SplitterPanel>
  </SplitterGroup>
</template>
