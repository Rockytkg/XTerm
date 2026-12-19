<script>
import { shallowRef } from "vue";

const layers = new Set();
const active = shallowRef(null);
</script>

<script setup>
import { watch, onBeforeUnmount, ref, nextTick } from "vue";
import { DialogPortal, injectDialogRootContext } from "reka-ui";

const { open } = injectDialogRootContext();
const id = Symbol();
const container = ref(null);
let lastFocus;

function release() {
  if (!layers.delete(id) || active.value !== id) return;
  active.value = Array.from(layers).at(-1) ?? null;
}

watch(
  open,
  (open) => {
    if (!open) {
      lastFocus = null;
      return release();
    }
    layers.add(id);
    active.value = id;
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

onBeforeUnmount(release);
</script>

<template>
  <DialogPortal>
    <div ref="container" :hidden="active !== null && active !== id" :inert="active !== id">
      <slot />
    </div>
  </DialogPortal>
</template>
