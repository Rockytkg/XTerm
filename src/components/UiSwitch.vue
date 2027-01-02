<script setup lang="ts">
import { SwitchRoot, SwitchThumb } from "reka-ui";
import "../styles/toggle.scss";

withDefaults(
  defineProps<{
    modelValue?: boolean;
    disabled?: boolean;
  }>(),
  {
    modelValue: false,
    disabled: false,
  },
);

defineEmits<{
  "update:modelValue": [value: boolean];
}>();
</script>

<template>
  <SwitchRoot
    class="ui-toggle"
    :model-value="modelValue"
    :disabled="disabled"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <SwitchThumb class="ui-toggle-thumb" />
  </SwitchRoot>
</template>
