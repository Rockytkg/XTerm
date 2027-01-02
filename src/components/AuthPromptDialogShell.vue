<script setup lang="ts">
import type { Component } from "vue";
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import { DialogDescription, DialogOverlay, DialogRoot, DialogTitle } from "reka-ui";

const props = withDefaults(
  defineProps<{
    open?: boolean;
    title: string;
    description?: string;
    icon: Component;
    iconClass?: string;
    contentClass?: string;
    asForm?: boolean;
    autocomplete?: string;
  }>(),
  {
    open: true,
    description: "",
    iconClass: "",
    contentClass: "",
    asForm: false,
    autocomplete: undefined,
  },
);

const emit = defineEmits<{
  submit: [];
}>();

function onSubmit(event: SubmitEvent) {
  if (!props.asForm) return;
  event.preventDefault();
  emit("submit");
}
</script>

<template>
  <DialogRoot :open="open">
    <ModalPortal>
      <DialogOverlay class="dialog-overlay auth-dialog-overlay" />
      <DialogContent
        class="dialog-content auth-dialog"
        :class="contentClass"
        @escape-key-down.prevent
        @pointer-down-outside.prevent
        @interact-outside.prevent
      >
        <component
          :is="asForm ? 'form' : 'div'"
          class="auth-dialog-form"
          :autocomplete="asForm ? autocomplete : undefined"
          @submit="onSubmit"
        >
          <header class="auth-dialog-header">
            <div
              class="auth-dialog-icon"
              :class="iconClass"
              aria-hidden="true"
            >
              <component
                :is="icon"
                :size="22"
                stroke-width="1.8"
              />
            </div>
            <div>
              <DialogTitle class="auth-dialog-title">
                {{ title }}
              </DialogTitle>
              <DialogDescription
                v-if="description"
                class="auth-dialog-desc"
              >
                {{ description }}
              </DialogDescription>
            </div>
          </header>

          <slot />

          <footer class="auth-dialog-actions">
            <slot name="footer" />
          </footer>
        </component>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
