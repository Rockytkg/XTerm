<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useI18n } from "vue-i18n";
import { FolderTree } from "@lucide/vue";
import WorkspaceSidebarProxyView from "./workspace-sidebar/WorkspaceSidebarProxyView.vue";
import WorkspaceSidebarSessionView from "./workspace-sidebar/WorkspaceSidebarSessionView.vue";
import WorkspaceSidebarFileServiceView from "./workspace-sidebar/WorkspaceSidebarFileServiceView.vue";
import "../styles/workspace-sidebar.scss";

const WorkspaceSidebarPerformanceView = defineAsyncComponent(
  () => import("./workspace-sidebar/WorkspaceSidebarPerformanceView.vue"),
);

type SidebarActiveConnection = {
  id?: string | null;
  capabilities?: Record<string, boolean | undefined> | null;
};

const props = withDefaults(
  defineProps<{
    activeConnection?: SidebarActiveConnection | null;
    activeConnectionState?: Record<string, unknown> | null;
    runtimeMetrics?: Record<string, unknown> | null;
    activeView?: string | null;
    workingDirectory: string;
  }>(),
  {
    activeConnection: null,
    activeConnectionState: () => ({ status: "idle", error: null }),
    runtimeMetrics: null,
    activeView: null,
  },
);

const { t } = useI18n();

const hasActiveConnection = computed(() => !!props.activeConnection);
const showServiceView = computed(
  () => props.activeView === "proxy" || props.activeView === "file-service",
);
</script>

<template>
  <div
    class="workspace-sidebar-panel"
    :class="{
      'workspace-sidebar-panel-performance': activeView === 'performance',
    }"
  >
    <div
      v-if="!hasActiveConnection && !showServiceView"
      class="workspace-sidebar-empty"
    >
      <FolderTree
        :size="22"
        stroke-width="1.6"
        class="text-text-tertiary"
      />
      <div class="workspace-sidebar-empty-title">
        {{ t("dashboard.emptyTitle") }}
      </div>
      <div class="workspace-sidebar-empty-desc">
        {{ t("dashboard.emptyDesc") }}
      </div>
    </div>

    <template v-else>
      <WorkspaceSidebarSessionView
        v-if="activeView === 'session'"
        :active-connection="activeConnection ?? undefined"
        :active-connection-state="activeConnectionState ?? undefined"
        :working-directory="workingDirectory"
      />

      <WorkspaceSidebarPerformanceView
        v-else-if="activeView === 'performance'"
        :active-connection="activeConnection"
        :runtime-metrics="runtimeMetrics"
      />

      <WorkspaceSidebarProxyView v-else-if="activeView === 'proxy'" />

      <WorkspaceSidebarFileServiceView v-else-if="activeView === 'file-service'" />
    </template>
  </div>
</template>
