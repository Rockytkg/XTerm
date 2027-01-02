<script setup lang="ts">
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
import { useI18n } from "vue-i18n";

const props = defineProps<{
  modelValue: string;
  protocols: readonly string[];
}>();

const emit = defineEmits<{
  "update:modelValue": [protocol: string];
}>();
const { t } = useI18n();

function selectProtocol(value: unknown) {
  if (typeof value !== "string" || !value || value === props.modelValue) return;
  emit("update:modelValue", value);
}
</script>

<template>
  <div class="conn-field-group">
    <span class="conn-field-label">{{ t("connectionDialog.fields.protocol") }}</span>
    <ToggleGroupRoot
      :model-value="modelValue"
      type="single"
      class="conn-protocol-grid"
      :style="{ gridTemplateColumns: `repeat(${protocols.length}, minmax(0, 1fr))` }"
      @update:model-value="selectProtocol"
    >
      <ToggleGroupItem
        v-for="protocol in protocols"
        :key="protocol"
        :value="protocol"
        class="conn-protocol-card"
      >
        {{ protocol.toUpperCase() }}
      </ToggleGroupItem>
    </ToggleGroupRoot>
  </div>
</template>
