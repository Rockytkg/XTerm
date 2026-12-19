<script setup>
import { useI18n } from "vue-i18n";
import UiSwitch from "../UiSwitch.vue";

defineProps({
  service: { type: String, required: true },
  running: Boolean,
  busy: Boolean,
  endpoint: { type: String, required: true },
});
defineEmits(["toggle"]);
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
