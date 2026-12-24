<script setup>
import { ref } from "vue";
import { TooltipContent, TooltipPortal, TooltipRoot, TooltipTrigger } from "reka-ui";
import "../styles/tooltip.scss";

const props = defineProps({
  overflowOnly: Boolean,
  content: {
    type: String,
    required: true,
  },
  side: {
    type: String,
    default: "right",
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  sideOffset: {
    type: Number,
    default: 10,
  },
});

const trigger = ref(null);
const open = ref(false);

function updateOpen(value) {
  // 仅在请求打开时测量，列表中的每一行都无需监听尺寸变化。
  const el = trigger.value?.$el;
  open.value = value && (!props.overflowOnly || el?.scrollWidth > el?.clientWidth);
}
</script>

<template>
  <TooltipRoot
    :disabled="disabled || !content"
    :open="open && !!content && !disabled"
    @update:open="updateOpen"
  >
    <TooltipTrigger
      ref="trigger"
      as-child
    >
      <slot />
    </TooltipTrigger>
    <TooltipPortal>
      <TooltipContent
        :side="side"
        :side-offset="sideOffset"
        class="tooltip-content z-50 rounded-[12px] border border-border bg-bg-secondary px-[12px] py-[8px] text-[0.8571em] text-text-primary shadow-md"
      >
        {{ content }}
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
</template>
