<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { ref, watch } from "vue";
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui";
import { useI18n } from "vue-i18n";

const props = withDefaults(
  defineProps<{
    showQueue?: boolean;
    collapsed?: boolean;
  }>(),
  {
    showQueue: false,
    collapsed: false,
  },
);

const { t } = useI18n();
const headerHeight = 42;
const defaultHeight = 180;
const queuePanel = ref<InstanceType<typeof SplitterPanel> | null>(null);
let expandedHeight = defaultHeight;

// 折叠时只保留标题。等待面板解除高度限制后再恢复用户拖动过的高度。
watch(
  () => props.collapsed,
  (collapsed) => {
    if (!collapsed) queuePanel.value?.resize(expandedHeight);
  },
  { flush: "post" },
);

function rememberHeight(height: number) {
  if (!props.collapsed && height > headerHeight) expandedHeight = height;
}
</script>

<template>
  <SplitterGroup
    direction="vertical"
    class="sftp-transfer-split"
  >
    <SplitterPanel
      :order="1"
      :min-size="40"
      class="sftp-main-pane"
    >
      <slot />
    </SplitterPanel>
    <template v-if="showQueue">
      <AppTooltip
        :disabled="collapsed"
        :content="t('sftp.resizeQueue')"
        side="top"
      >
        <SplitterResizeHandle
          class="sftp-queue-divider"
          :disabled="collapsed"
          :tabindex="collapsed ? -1 : 0"
          :aria-label="t('sftp.resizeQueue')"
          @dblclick="!collapsed && queuePanel?.resize(defaultHeight)"
        />
      </AppTooltip>
      <SplitterPanel
        ref="queuePanel"
        :order="2"
        size-unit="px"
        :default-size="collapsed ? headerHeight : expandedHeight"
        :min-size="collapsed ? headerHeight : 112"
        :max-size="collapsed ? headerHeight : undefined"
        @resize="rememberHeight"
      >
        <slot name="queue" />
      </SplitterPanel>
    </template>
  </SplitterGroup>
</template>
