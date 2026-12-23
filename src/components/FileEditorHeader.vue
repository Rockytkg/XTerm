<script setup>
import { ArrowLeft } from "@lucide/vue";

defineProps({
  backLabel: { type: String, required: true },
  path: { type: String, required: true },
  title: { type: String, required: true },
});
defineEmits(["back"]);
</script>

<template>
  <header class="sftp-editor-toolbar">
    <button
      type="button"
      class="sftp-editor-back"
      :title="backLabel"
      :aria-label="backLabel"
      @click="$emit('back')"
    >
      <ArrowLeft
        :size="16"
        stroke-width="2"
      />
      <span>{{ backLabel }}</span>
    </button>
    <div
      class="sftp-editor-title"
      :title="path"
    >
      <span class="sftp-editor-title-text">{{ title }}</span>
      <span class="sftp-editor-path">{{ path }}</span>
    </div>
    <div class="sftp-editor-actions">
      <slot />
    </div>
  </header>
</template>

<style scoped lang="scss">
.sftp-editor-actions :deep(.sftp-button) {
  min-width: 0;
  white-space: nowrap;
}

@container sftp-panel (max-width: 460px) {
  .sftp-editor-back span,
  .sftp-editor-actions :deep(.sftp-button:has(svg) span) {
    display: none;
  }

  .sftp-editor-back,
  .sftp-editor-actions :deep(.sftp-button:has(svg)) {
    padding-inline: 7px;
  }
}
</style>
