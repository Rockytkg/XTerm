<script setup>
import { DialogContent } from "./ModalContent.js";
import ModalPortal from "./ModalPortal.vue";
import {
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { ShieldCheck, ShieldQuestion } from "@lucide/vue";

defineProps({
  prompt: { type: Object, required: true },
  title: { type: String, default: "Host Key Verification" },
  description: { type: String, default: "" },
  algorithmLabel: { type: String, default: "Algorithm" },
  fingerprintLabel: { type: String, default: "Fingerprint" },
  cancelLabel: { type: String, default: "Cancel" },
  onceLabel: { type: String, default: "Trust Once" },
  saveLabel: { type: String, default: "Trust & Save" },
});

const emit = defineEmits(["answer"]);
</script>

<template>
  <DialogRoot :open="true">
    <ModalPortal>
      <DialogOverlay class="dialog-overlay auth-dialog-overlay" />
      <DialogContent
        class="dialog-content auth-dialog"
        @escape-key-down.prevent
        @pointer-down-outside.prevent
        @interact-outside.prevent
      >
        <header class="auth-dialog-header">
          <div
            class="auth-dialog-icon"
            aria-hidden="true"
          >
            <ShieldQuestion
              :size="22"
              stroke-width="1.8"
            />
          </div>
          <div>
            <DialogTitle class="auth-dialog-title">
              {{ title }}
            </DialogTitle>
            <DialogDescription class="auth-dialog-desc">
              {{ description }}
            </DialogDescription>
          </div>
        </header>
        <dl class="auth-dialog-body host-key-details">
          <div>
            <dt>{{ algorithmLabel }}</dt>
            <dd>{{ prompt.algorithm }}</dd>
          </div>
          <div>
            <dt>{{ fingerprintLabel }}</dt>
            <dd
              class="host-key-fingerprint"
              dir="ltr"
            >
              {{ prompt.fingerprint }}
            </dd>
          </div>
        </dl>
        <footer class="auth-dialog-actions">
          <button
            type="button"
            class="ui-button-secondary"
            @click="emit('answer', 'cancel')"
          >
            {{ cancelLabel }}
          </button>
          <button
            type="button"
            class="ui-button-secondary"
            @click="emit('answer', 'once')"
          >
            {{ onceLabel }}
          </button>
          <button
            type="button"
            class="ui-button-primary auth-dialog-primary"
            @click="emit('answer', 'save')"
          >
            <ShieldCheck
              :size="14"
              stroke-width="1.9"
            />
            {{ saveLabel }}
          </button>
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
