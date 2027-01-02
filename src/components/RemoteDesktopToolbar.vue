<script setup lang="ts">
import type { Component } from "vue";
import { ClipboardPaste, Keyboard, Maximize } from "@lucide/vue";
import AppTooltip from "./AppTooltip.vue";

withDefaults(
  defineProps<{
    title: string;
    scaleModeLabel: string;
    scaleModeIcon: Component;
    ctrlAltDelLabel: string;
    sendClipboardLabel: string;
    scaleModeTooltip: string;
    fullscreenLabel: string;
    showClipboard?: boolean;
    ctrlAltDelDisabled?: boolean;
  }>(),
  {
    showClipboard: true,
    ctrlAltDelDisabled: false,
  },
);

const emit = defineEmits<{
  ctrlAltDel: [];
  sendClipboard: [];
  cycleScaleMode: [];
  toggleFullscreen: [];
}>();
</script>

<template>
  <div class="remote-desktop-toolbar">
    <AppTooltip
      overflow-only
      :content="title"
      side="top"
    >
      <span class="remote-desktop-toolbar-title">{{ title }}</span>
    </AppTooltip>
    <div class="remote-desktop-toolbar-actions">
      <slot name="leading-actions" />
      <AppTooltip
        :content="ctrlAltDelLabel"
        side="bottom"
      >
        <button
          type="button"
          class="ui-icon-button"
          :aria-label="ctrlAltDelLabel"
          :disabled="ctrlAltDelDisabled"
          @click="emit('ctrlAltDel')"
        >
          <Keyboard
            :size="15"
            stroke-width="1.8"
          />
        </button>
      </AppTooltip>
      <AppTooltip
        v-if="showClipboard"
        :content="sendClipboardLabel"
        side="bottom"
      >
        <button
          type="button"
          class="ui-icon-button"
          :aria-label="sendClipboardLabel"
          @click="emit('sendClipboard')"
        >
          <ClipboardPaste
            :size="15"
            stroke-width="1.8"
          />
        </button>
      </AppTooltip>
      <AppTooltip
        :content="scaleModeTooltip"
        side="bottom"
      >
        <button
          type="button"
          class="ui-icon-button"
          :aria-label="scaleModeTooltip"
          @click="emit('cycleScaleMode')"
        >
          <component
            :is="scaleModeIcon"
            :size="15"
            stroke-width="1.8"
          />
        </button>
      </AppTooltip>
      <AppTooltip
        :content="fullscreenLabel"
        side="bottom"
      >
        <button
          type="button"
          class="ui-icon-button"
          :aria-label="fullscreenLabel"
          @click="emit('toggleFullscreen')"
        >
          <Maximize
            :size="15"
            stroke-width="1.8"
          />
        </button>
      </AppTooltip>
    </div>
  </div>
</template>
