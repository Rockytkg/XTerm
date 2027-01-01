<script setup>
import { onBeforeUnmount, ref, watch } from "vue";
import { DialogPortal, injectDialogRootContext } from "reka-ui";
import { modalStack } from "../composables/modalStack.js";
import { modalFocusManager } from "../services/modalFocusManager.js";

const props = defineProps({
  // 弹窗触发元素随操作被销毁时的显式回焦目标（元素或返回元素的函数）。
  fallbackFocus: { type: [Function, Object], default: null },
});

const { open } = injectDialogRootContext();
const { active, exiting, push, remove } = modalStack;
const id = Symbol();
const container = ref(null);

watch(
  open,
  (isOpen) => {
    if (isOpen) {
      modalFocusManager.layerOpened(id, {
        getContainer: () => container.value,
        fallbackFocus: props.fallbackFocus,
      });
      push(id);
    } else {
      modalFocusManager.layerClosed(id);
      remove(id);
    }
  },
  { immediate: true, flush: "sync" },
);

function onLayerFocusIn(event) {
  modalFocusManager.noteInnerFocus(id, event.target);
}

onBeforeUnmount(() => {
  modalFocusManager.layerClosed(id);
  remove(id, false);
});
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
