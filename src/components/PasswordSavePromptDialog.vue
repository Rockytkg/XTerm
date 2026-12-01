<script setup>
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import { LockKeyhole, Save, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";

defineProps({
  prompt: { type: Object, required: true },
  busy: { type: Boolean, default: false },
});
const emit = defineEmits(["save", "keepLocal"]);
const { t } = useI18n();
</script>

<template>
  <DialogRoot :open="true">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay host-key-dialog-overlay" />
      <DialogContent
        class="dialog-content host-key-dialog"
        @escape-key-down.prevent
        @pointer-down-outside.prevent
        @interact-outside.prevent
      >
        <header class="host-key-dialog-header">
          <div
            class="host-key-dialog-icon ssh-credential-dialog-icon"
            aria-hidden="true"
          >
            <LockKeyhole
              :size="22"
              stroke-width="1.8"
            />
          </div>
          <div>
            <DialogTitle class="host-key-dialog-title">
              {{ t("passwordSavePrompt.title") }}
            </DialogTitle>
            <DialogDescription class="host-key-dialog-desc">
              {{ t("passwordSavePrompt.description") }}
            </DialogDescription>
          </div>
        </header>

        <footer class="host-key-dialog-actions">
          <button
            type="button"
            class="ui-button-secondary"
            :disabled="busy"
            @click="emit('keepLocal')"
          >
            <X
              :size="14"
              stroke-width="1.9"
            />
            {{ t("passwordSavePrompt.keepLocal") }}
          </button>
          <button
            type="button"
            class="ui-button-primary host-key-save"
            :disabled="busy"
            @click="emit('save')"
          >
            <Save
              :size="14"
              stroke-width="1.9"
            />
            {{ t("passwordSavePrompt.save") }}
          </button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
