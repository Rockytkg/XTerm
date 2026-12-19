<script>
import { createModalStack } from "../composables/modalStack.js";

const { active, exiting, push, remove } = createModalStack();
</script>

<script setup>
import { watch, onBeforeUnmount, ref, nextTick } from "vue";
import { DialogPortal, injectDialogRootContext } from "reka-ui";

const { open } = injectDialogRootContext();
const id = Symbol();
const container = ref(null);
let lastFocus;

watch(
  open,
  (open) => {
    if (!open) {
      lastFocus = null;
      return remove(id);
    }
    push(id);
  },
  { immediate: true },
);

watch(
  active,
  (current, previous) => {
    if (previous === id && open.value && container.value?.contains(document.activeElement)) {
      lastFocus = document.activeElement;
    }
    if (current === id && lastFocus) {
      const target = lastFocus;
      lastFocus = null;
      nextTick(() => {
        if (active.value !== id || !open.value) return;
        const root = container.value;
        if (!root || root.contains(document.activeElement)) return;
        // 子弹窗可能删除了原来的列表项，焦点应留在父弹窗内。
        const fallback = root.querySelector('[role="dialog"], [role="alertdialog"]');
        const canRestore = root.contains(target) && !target.matches(":disabled") && target.getClientRects().length;
        (canRestore ? target : fallback)?.focus({ preventScroll: true });
      });
    }
  },
  { flush: "sync" },
);

onBeforeUnmount(() => remove(id, false));
</script>

<template>
  <DialogPortal v-if="open || exiting === id">
    <div
      ref="container"
      :hidden="active !== id && exiting !== id"
      :inert="active !== id"
    >
      <slot />
    </div>
  </DialogPortal>
</template>
