<script setup lang="ts">
import { CircleX, FileUp } from "@lucide/vue";
import { useI18n } from "vue-i18n";

interface ImportDropPreview {
  count: number;
  skipped?: number;
  ext?: string;
}

withDefaults(
  defineProps<{
    preview?: ImportDropPreview | null;
  }>(),
  { preview: null },
);
const { t } = useI18n();
</script>

<template>
  <div
    v-if="preview"
    class="import-drop"
    :class="{ invalid: !preview.count }"
    role="status"
  >
    <div class="import-drop-card">
      <component
        :is="preview.count ? FileUp : CircleX"
        :size="28"
        :stroke-width="1.6"
        aria-hidden="true"
      />
      <strong>{{ t(preview.count ? "common.dropFiles" : "common.dropInvalid", { count: preview.count, ext: preview.ext }) }}</strong>
      <span v-if="preview.count && preview.skipped">
        {{ t("common.dropSkipped", { count: preview.skipped }) }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.import-drop {
  --tone: var(--accent);

  position: absolute;
  z-index: 5;
  inset: 8px;
  display: grid;
  place-items: center;
  pointer-events: none;
  border: 2px dashed var(--tone);
  border-radius: 12px;
  background: color-mix(in oklch, var(--tone) 9%, transparent);
}

.import-drop.invalid {
  --tone: var(--danger);
}

.import-drop-card {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 20px 28px;
  border: 1px solid var(--tone);
  border-radius: 12px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--font-size-md);
  box-shadow: 0 8px 32px rgb(0 0 0 / 14%);
}

.import-drop-card svg {
  color: var(--tone);
}

.import-drop-card span {
  color: var(--text-secondary);
  font-size: var(--font-size-base);
}
</style>
