<script setup lang="ts">
import type { Component } from "vue";
import { AlertDialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import "../styles/confirm-dialog.scss";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import {
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogRoot,
  AlertDialogTitle,
} from "reka-ui";
import { AlertTriangle, CheckCircle2, Info, LoaderCircle } from "@lucide/vue";

type ConfirmTone = "danger" | "warning" | "info" | "success";
type FallbackFocus = Element | (() => Element | null) | null;

interface LatchedContent {
  title: string;
  description: string;
  confirmText: string;
  cancelText: string;
  secondaryText: string;
  showCancel: boolean;
  tone: ConfirmTone;
  icon: Component | null;
  confirmIcon: Component | null;
}

const props = withDefaults(
  defineProps<{
    open?: boolean;
    title: string;
    description?: string;
    confirmText?: string;
    cancelText?: string;
    secondaryText?: string;
    showCancel?: boolean;
    tone?: ConfirmTone;
    loading?: boolean;
    fallbackFocus?: FallbackFocus;
    icon?: Component | null;
    confirmIcon?: Component | null;
  }>(),
  {
    open: false,
    description: "",
    confirmText: "",
    cancelText: "",
    secondaryText: "",
    showCancel: true,
    tone: "danger",
    loading: false,
    fallbackFocus: null,
    icon: null,
    confirmIcon: null,
  },
);

const emit = defineEmits<{
  "update:open": [value: boolean];
  confirm: [];
  cancel: [];
  secondary: [];
}>();
const { t } = useI18n();
const cancelButton = ref<HTMLButtonElement | null>(null);
const confirmButton = ref<HTMLButtonElement | null>(null);

const fallbackIcons: Record<ConfirmTone, Component> = {
  danger: AlertTriangle,
  warning: AlertTriangle,
  info: Info,
  success: CheckCircle2,
};

function readContent(): LatchedContent {
  return {
    title: props.title,
    description: props.description,
    confirmText: props.confirmText,
    cancelText: props.cancelText,
    secondaryText: props.secondaryText,
    showCancel: props.showCancel,
    tone: props.tone,
    icon: props.icon,
    confirmIcon: props.confirmIcon,
  };
}

// 标题和描述由 Reka 的嵌套插槽独立渲染，退出时沿用上一次打开的文案。
const latchedContent = computed<LatchedContent>((previous) =>
  props.open ? readContent() : previous ?? readContent(),
);

const dialogIcon = computed(() => {
  const content = latchedContent.value;
  return content.icon || fallbackIcons[content.tone] || Info;
});
const cancelLabel = computed(() => latchedContent.value.cancelText || t("actions.cancel"));
const confirmLabel = computed(() => latchedContent.value.confirmText || t("actions.save"));
const toneClass = computed(() => `confirm-dialog-tone-${latchedContent.value.tone}`);

function setOpen(value: boolean) {
  if (value === props.open || props.loading) return;
  emit("update:open", value);
  if (!value) emit("cancel");
}

function confirm() {
  if (props.loading) return;
  emit("confirm");
}

function secondary() {
  if (props.loading) return;
  emit("secondary");
}

function preventCloseWhileLoading(event: Event) {
  if (props.loading) event.preventDefault();
}

function focusInitialAction(event: Event) {
  event.preventDefault();
  const content = latchedContent.value;
  const target =
    content.tone === "danger" && content.showCancel ? cancelButton.value : confirmButton.value;
  target?.focus({ preventScroll: true });
}
</script>

<template>
  <AlertDialogRoot
    :open="open"
    @update:open="setOpen"
  >
    <ModalPortal :fallback-focus="fallbackFocus">
      <AlertDialogOverlay
        class="dialog-overlay confirm-dialog-overlay z-[70] bg-[color-mix(in_oklch,var(--overlay-bg)_90%,transparent)]"
      />
      <AlertDialogContent
        class="dialog-content confirm-dialog-content"
        :class="toneClass"
        @escape-key-down="preventCloseWhileLoading"
        @open-auto-focus="focusInitialAction"
      >
        <header class="confirm-dialog-header">
          <div
            class="confirm-dialog-tone-icon"
            aria-hidden="true"
          >
            <component
              :is="dialogIcon"
              :size="20"
              stroke-width="1.9"
            />
          </div>
          <div class="confirm-dialog-copy">
            <AlertDialogTitle class="confirm-dialog-title">
              {{ latchedContent.title }}
            </AlertDialogTitle>
            <AlertDialogDescription
              v-if="latchedContent.description"
              class="confirm-dialog-description"
            >
              {{ latchedContent.description }}
            </AlertDialogDescription>
          </div>
        </header>

        <slot />

        <footer class="confirm-dialog-footer">
          <button
            v-if="latchedContent.showCancel"
            ref="cancelButton"
            type="button"
            class="confirm-dialog-action confirm-dialog-action-secondary"
            :disabled="loading"
            @click="setOpen(false)"
          >
            {{ cancelLabel }}
          </button>
          <button
            v-if="latchedContent.secondaryText"
            type="button"
            class="confirm-dialog-action confirm-dialog-action-secondary"
            :disabled="loading"
            @click="secondary"
          >
            {{ latchedContent.secondaryText }}
          </button>
          <button
            ref="confirmButton"
            type="button"
            class="confirm-dialog-action confirm-dialog-action-primary"
            :disabled="loading"
            @click="confirm"
          >
            <LoaderCircle
              v-if="loading"
              class="confirm-dialog-spinner"
              :size="13"
              stroke-width="2"
            />
            <component
              :is="latchedContent.confirmIcon"
              v-else-if="latchedContent.confirmIcon"
              :size="13"
              stroke-width="1.9"
            />
            {{ confirmLabel }}
          </button>
        </footer>
      </AlertDialogContent>
    </ModalPortal>
  </AlertDialogRoot>
</template>
