<script setup lang="ts">
import { ref } from "vue";
import { TooltipContent, TooltipPortal, TooltipRoot, TooltipTrigger } from "reka-ui";
import "../styles/tooltip.scss";

type TooltipSide = "top" | "right" | "bottom" | "left";

const props = withDefaults(
  defineProps<{
    overflowOnly?: boolean;
    content: string;
    side?: TooltipSide;
    disabled?: boolean;
    sideOffset?: number;
  }>(),
  {
    overflowOnly: false,
    side: "right",
    disabled: false,
    sideOffset: 10,
  },
);

const trigger = ref<InstanceType<typeof TooltipTrigger> | null>(null);
const open = ref(false);

function updateOpen(value: boolean) {
  // 仅在请求打开时测量，列表中的每一行都无需监听尺寸变化。
  const el = trigger.value?.$el as HTMLElement | undefined;
  open.value = Boolean(value && (!props.overflowOnly || (el && el.scrollWidth > el.clientWidth)));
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
        class="tooltip-content z-50 rounded-[12px] border border-border bg-bg-secondary px-[12px] py-[8px] text-base text-text-primary shadow-md"
      >
        {{ content }}
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
</template>
