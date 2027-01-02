<script setup lang="ts">
import { onBeforeUnmount } from "vue";
import { ToastProvider, TooltipProvider } from "reka-ui";
import AppShell from "./layouts/AppShell.vue";
import AppToasts from "./components/AppToasts.vue";
import ContextMenu from "./components/ContextMenu.vue";
import UpdateDialog from "./components/UpdateDialog.vue";
import { initializeContextMenuService } from "./services/contextMenu.ts";
import { scheduleAutoUpdateCheck } from "./composables/useUpdateChecker.ts";
import { useWorkspaceStore } from "./stores/workspaceStore.ts";

useWorkspaceStore().init();
const disposeContextMenuService = initializeContextMenuService();
onBeforeUnmount(disposeContextMenuService);
scheduleAutoUpdateCheck();
</script>

<template>
  <TooltipProvider
    :delay-duration="60"
    :disable-hoverable-content="true"
    :ignore-non-keyboard-focus="true"
  >
    <ToastProvider
      label="Notifications"
      swipe-direction="up"
    >
      <AppShell />
      <AppToasts />
      <!-- 启动自动检测与设置页手动检测共用的更新提示模态框 -->
      <UpdateDialog />
      <!-- 窗口内右键菜单（所有平台统一的渲染形态） -->
      <ContextMenu />
    </ToastProvider>
  </TooltipProvider>
</template>
