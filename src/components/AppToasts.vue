<script setup>
import { useI18n } from "vue-i18n";
import { ToastClose, ToastDescription, ToastRoot, ToastTitle, ToastViewport } from "reka-ui";
import { AlertTriangle, CheckCircle2, CircleX, Info, LoaderCircle, X } from "@lucide/vue";
import { useToasts } from "../composables/useToasts";
import ScriptRunControls from "./ScriptRunControls.vue";
import "../styles/toast.scss";

const { t } = useI18n();
const { setPaused, dismissToast, toasts } = useToasts();

// 与 ConfirmDialog 的 tone 语义对齐：三角感叹号归 warning，error 用 CircleX 区分。
const icons = {
  error: CircleX,
  info: Info,
  loading: LoaderCircle,
  success: CheckCircle2,
  warning: AlertTriangle,
};

// Reka Toast 的 type 只接受 foreground/background，且非法值会直接抛错。
function rekaToastType(type) {
  return type === "error" ? "foreground" : "background";
}
</script>

<template>
  <!-- F8 留给远端程序；禁用 ToastViewport 默认抢焦热键。 -->
  <ToastViewport
    class="toast-viewport"
    :hotkey="[]"
  >
    <!-- duration 固定 Infinity（禁用 reka 内建关闭定时器）：倒计时由 useToasts 单一持有，
         因为 updateToast 需要在时长不变时也重新计时（如 loading→success 同默认时长），
         库内定时器只在 duration 变化时重排，无法表达该语义；此前双计时并存还会在
         悬停时互相矛盾（库暂停、手写照常引爆）。open 为受控属性，关闭统一经
         update:open → dismissToast。 -->
    <ToastRoot
      v-for="toast in toasts"
      :key="toast.id"
      :open="toast.open"
      :type="rekaToastType(toast.type)"
      class="toast-root"
      :class="`toast-${toast.type}`"
      :duration="Infinity"
      @pause="setPaused(true)"
      @resume="setPaused(false)"
      @update:open="
        (value) => {
          if (!value) dismissToast(toast.id);
        }
      "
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
