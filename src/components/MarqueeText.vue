<script setup>
import AppTooltip from "./AppTooltip.vue";
import { shallowRef } from "vue";
import { motionEnabled } from "../utils/motion";
import "../styles/marquee-text.scss";

const props = defineProps({
  text: { type: String, default: "" },
  speed: { type: Number, default: 40 },
  disabled: { type: Boolean, default: false },
});

const scroll = shallowRef(null);

function onMouseEnter(event) {
  if (props.disabled || !motionEnabled()) return;
  const label = event.currentTarget;
  const overflow = label.firstElementChild.scrollWidth - label.clientWidth;
  if (overflow <= 0) return;
  scroll.value = {
    text: props.text,
    style: {
      "--marquee-offset": `${-overflow}px`,
      "--marquee-duration": `${Math.max(0.4, overflow / props.speed)}s`,
    },
  };
}
</script>

<template>
  <span
    class="marquee-text"
    @mouseenter="onMouseEnter"
    @mouseleave="scroll = null"
  >
    <AppTooltip
      v-if="!motionEnabled()"
      :content="text"
      overflow-only
      side="top"
    >
      <span class="marquee-text-track">{{ text }}</span>
    </AppTooltip>
    <span
      v-else
      class="marquee-text-track"
      :class="{ 'is-overflow': scroll?.text === text && !disabled }"
      :style="scroll?.style"
    >{{ text }}</span>
  </span>
</template>
