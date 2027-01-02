<script setup lang="ts">
import "../styles/ui-select.scss";
import { selectTriggerAttrs } from "../utils/selectTriggerAttrs.ts";
import {
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from "reka-ui";
import { Check, ChevronDown } from "@lucide/vue";
import { computed, useAttrs } from "vue";

type SelectOptionValue = string | number;
interface NormalizedSelectOption {
  label?: string | number;
  value: SelectOptionValue;
  disabled?: boolean;
}

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    modelValue?: SelectOptionValue;
    // 调用方存在透传未收窄的 unknown[]，在内部归一化为字符串/数字选项。
    options?: readonly unknown[];
    placeholder?: string;
    invalid?: boolean;
    disabled?: boolean;
  }>(),
  {
    modelValue: "",
    options: () => [],
    placeholder: "",
    invalid: false,
    disabled: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: SelectOptionValue];
  change: [value: SelectOptionValue];
}>();

const attrs = useAttrs();
const forwardedTriggerAttrs = computed(() =>
  selectTriggerAttrs({ class: undefined, style: undefined, ...attrs }),
);

function normalizeOption(option: unknown): NormalizedSelectOption | null {
  if (typeof option === "string" || typeof option === "number") {
    return { label: String(option), value: option };
  }
  if (!option || typeof option !== "object" || !("value" in option)) return null;
  const { value } = option;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const label =
    "label" in option && (typeof option.label === "string" || typeof option.label === "number")
      ? option.label
      : value;
  return {
    label,
    value,
    disabled: "disabled" in option && option.disabled === true,
  };
}

const normalizedOptions = computed(() =>
  props.options
    .map(normalizeOption)
    .filter((option): option is NormalizedSelectOption => option !== null),
);

const selectedOption = computed(
  () => normalizedOptions.value.find((option) => option.value === props.modelValue) ?? null,
);

function updateValue(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return;
  emit("update:modelValue", value);
  emit("change", value);
}
</script>

<template>
  <div
    class="ui-select-custom"
    :class="$attrs.class"
    :style="$attrs.style"
  >
    <SelectRoot
      :model-value="modelValue"
      :disabled="disabled"
      @update:model-value="updateValue"
    >
      <SelectTrigger
        v-bind="forwardedTriggerAttrs"
        :aria-invalid="invalid || undefined"
        class="ui-select-trigger"
        :class="{ 'conn-input-error': invalid }"
      >
        <SelectValue
          class="ui-select-value"
          :class="{ 'ui-select-placeholder': !selectedOption }"
        >
          {{ selectedOption?.label ?? placeholder }}
        </SelectValue>
        <SelectIcon as-child>
          <ChevronDown
            :size="14"
            stroke-width="1.8"
            class="ui-select-chevron"
          />
        </SelectIcon>
      </SelectTrigger>

      <SelectPortal>
        <SelectContent
          class="ui-select-menu"
          position="popper"
          :side-offset="6"
        >
          <SelectViewport class="ui-select-viewport">
            <SelectItem
              v-for="option in normalizedOptions"
              :key="option.value"
              :value="option.value"
              :disabled="option.disabled === true"
              :text-value="String(option.label ?? option.value ?? '')"
              class="ui-select-option"
            >
              <SelectItemText class="ui-select-option-label">
                {{ option.label }}
              </SelectItemText>
              <SelectItemIndicator>
                <Check
                  :size="13"
                  stroke-width="2"
                />
              </SelectItemIndicator>
            </SelectItem>
          </SelectViewport>
        </SelectContent>
      </SelectPortal>
    </SelectRoot>
  </div>
</template>
