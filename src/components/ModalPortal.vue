<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { DialogPortal, injectDialogRootContext } from "reka-ui";
import { modalStack } from "../composables/modalStack.ts";

type FallbackFocus = Element | (() => Element | null) | null;

const props = withDefaults(
  defineProps<{
    // 弹窗触发元素随操作被销毁时的显式回焦目标（元素或返回元素的函数）。
    fallbackFocus?: FallbackFocus;
  }>(),
  { fallbackFocus: null },
);

const { open } = injectDialogRootContext();
const { active, exiting, push, remove, noteInnerFocus } = modalStack;
const id = Symbol("modal-portal");
const container = ref<HTMLElement | null>(null);

watch(
  open,
  (isOpen) => {
    if (isOpen) {
      push(id, {
        getContainer: () => container.value,
        fallbackFocus: props.fallbackFocus,
      });
    } else {
      remove(id);
    }
  },
  { immediate: true, flush: "sync" },
);

function onLayerFocusIn(event: FocusEvent) {
  noteInnerFocus(id, event.target);
}

onBeforeUnmount(() => remove(id, false));
</script>

<template>
  <DialogPortal v-if="open || exiting === id">
    <div
      ref="container"
      :hidden="active !== id && exiting !== id"
      :inert="active !== id"
      @focusin="onLayerFocusIn"
    >
      <slot />
    </div>
  </DialogPortal>
</template>
