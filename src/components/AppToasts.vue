<script setup lang="ts">
import type { Component, Ref } from "vue";
import { useI18n } from "vue-i18n";
import { ToastClose, ToastDescription, ToastRoot, ToastTitle, ToastViewport } from "reka-ui";
import { AlertTriangle, CheckCircle2, CircleX, Info, LoaderCircle, X } from "@lucide/vue";
import { useToasts } from "../composables/useToasts.ts";
import ScriptRunControls from "./ScriptRunControls.vue";
import "../styles/toast.scss";

type ToastType = "error" | "info" | "loading" | "success" | "warning";

interface ToastViewItem {
  id: string;
  open: boolean;
  type: ToastType;
  title?: string;
  message?: string;
  run?: Record<string, unknown> | null;
}

const { t } = useI18n();
const { setPaused, dismissToast, toasts } = useToasts();
const toastItems = toasts as unknown as Ref<ToastViewItem[]>;

// 与 ConfirmDialog 的 tone 语义对齐：三角感叹号归 warning，error 用 CircleX 区分。
const icons: Record<ToastType, Component> = {
  error: CircleX,
  info: Info,
  loading: LoaderCircle,
  success: CheckCircle2,
  warning: AlertTriangle,
};

// Reka Toast 的 type 只接受 foreground/background，且非法值会直接抛错。
function rekaToastType(type: ToastType): "foreground" | "background" {
  return type === "error" ? "foreground" : "background";
}

function onToastOpenChange(id: string, open: boolean) {
  if (!open) dismissToast(id);
}
</script>

<template>
  <!-- F8 留给远端程序；禁用 ToastViewport 默认抢焦热键。 -->
  <ToastViewport
    class="toast-viewport"
    :hotkey="[]"
  >
    <!-- duration 固定 Infinity：倒计时由 useToasts 单一持有，避免与库内定时器互相矛盾。 -->
    <ToastRoot
      v-for="toast in toastItems"
      :key="toast.id"
      :open="toast.open"
      :type="rekaToastType(toast.type)"
      class="toast-root"
      :class="`toast-${toast.type}`"
      :duration="Infinity"
      @pause="setPaused(true)"
      @resume="setPaused(false)"
      @update:open="onToastOpenChange(toast.id, $event)"
    >
      <ScriptRunControls
        v-if="toast.run"
        :run="toast.run"
      />
      <template v-else>
        <div class="toast-icon">
          <component
            :is="icons[toast.type] || Info"
            :size="17"
            stroke-width="1.9"
            :class="{ 'animate-spin': toast.type === 'loading' }"
          />
        </div>
        <div class="toast-body">
          <ToastTitle
            v-if="toast.title"
            class="toast-title"
          >
            {{ toast.title }}
          </ToastTitle>
          <ToastDescription
            v-if="toast.message"
            class="toast-desc"
          >
            {{ toast.message }}
          </ToastDescription>
        </div>
      </template>
      <ToastClose
        class="toast-close"
        :aria-label="t('actions.close')"
      >
        <X
          :size="14"
          stroke-width="1.9"
        />
      </ToastClose>
    </ToastRoot>
  </ToastViewport>
</template>
