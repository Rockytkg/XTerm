<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { Download, FolderSync, RefreshCw, Upload } from "@lucide/vue";
import { useI18n } from "vue-i18n";

withDefaults(
  defineProps<{
    busy?: boolean;
    canDownload?: boolean;
    endpointLabel: string;
    selected: number;
    total: number;
  }>(),
  { busy: false, canDownload: false },
);

defineEmits<{
  download: [];
  refresh: [];
  upload: [];
}>();
const { t } = useI18n();
</script>

<template>
  <header
    class="sftp-toolbar"
    :aria-busy="busy"
  >
    <div class="sftp-title">
      <span class="sftp-title-icon"><FolderSync :size="17" /></span>
      <div class="min-w-0 grid">
        <AppTooltip
          overflow-only
          :content="endpointLabel || ''"
          side="top"
        >
          <strong
            class="truncate"
          >{{ endpointLabel || t('sftp.title') }}</strong>
        </AppTooltip>
        <small class="truncate text-text-tertiary">
          {{ t('sftp.title') }} · {{ t(selected ? 'sftp.selectionCount' : 'sftp.visibleCount', { count: selected || total }) }}
        </small>
      </div>
    </div>
    <div class="sftp-toolbar-actions">
      <AppTooltip
        :content="t('sftp.refresh')"
        side="top"
      >
        <button
          type="button"
          class="sftp-icon-button"
          :aria-label="t('sftp.refresh')"
          :disabled="busy"
          @click="$emit('refresh')"
        >
          <RefreshCw
            :size="15"
            :class="{ 'animate-spin': busy }"
          />
        </button>
      </AppTooltip>
      <button
        type="button"
        class="sftp-button"
        :disabled="busy || !canDownload"
        :aria-label="t('sftp.download')"
        @click="$emit('download')"
      >
        <Download :size="15" />
        <span>{{ t('sftp.download') }}</span>
      </button>
      <button
        type="button"
        class="sftp-button sftp-button-primary"
        :disabled="busy"
        :aria-label="t('sftp.upload')"
        @click="$emit('upload')"
      >
        <Upload :size="15" />
        <span>{{ t('sftp.upload') }}</span>
      </button>
    </div>
  </header>
</template>
