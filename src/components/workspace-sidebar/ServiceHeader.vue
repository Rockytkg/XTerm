<script setup lang="ts">
import { useI18n } from "vue-i18n";
import UiSwitch from "../UiSwitch.vue";

withDefaults(
  defineProps<{
    service: string;
    running?: boolean;
    busy?: boolean;
    endpoint: string;
  }>(),
  { running: false, busy: false },
);
defineEmits<{
  toggle: [enabled: boolean];
}>();
const { t } = useI18n();
</script>

<template>
  <header
    class="workspace-sidebar-section"
    :aria-busy="busy"
  >
    <div class="workspace-sidebar-section-head">
      <div class="workspace-sidebar-section-icon">
        <slot />
      </div>
      <div class="min-w-0">
        <div class="service-title">
          {{ t(`sidebar.${service}.title`) }}
        </div>
        <span
          role="status"
          class="service-status"
          :class="{ 'is-running': running }"
        >
          {{ t(`sidebar.${service}.${running ? "running" : "stopped"}`) }}
        </span>
      </div>
      <UiSwitch
        :model-value="running"
        :disabled="busy"
        :aria-label="t(`sidebar.${service}.power`)"
        @update:model-value="$emit('toggle', $event)"
      />
    </div>
    <code class="service-address">{{ endpoint }}</code>
  </header>
</template>
