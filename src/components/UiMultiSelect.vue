<script setup lang="ts">
import "../styles/ui-select.scss";
import { selectTriggerAttrs } from "../utils/selectTriggerAttrs.ts";
import { computed, ref, useAttrs } from "vue";
import { Check, ChevronDown, Search } from "@lucide/vue";
import {
  ListboxContent,
  ListboxFilter,
  ListboxItem,
  ListboxItemIndicator,
  ListboxRoot,
  ListboxVirtualizer,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from "reka-ui";

type MultiSelectOption = { label: string; value: string; disabled?: boolean };

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    modelValue?: string[];
    options?: readonly MultiSelectOption[];
    placeholder?: string;
    searchPlaceholder?: string;
    emptyText?: string;
    disabled?: boolean;
  }>(),
  {
    modelValue: () => [],
    options: () => [],
    placeholder: "",
    searchPlaceholder: "",
    emptyText: "",
    disabled: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string[]];
}>();

const attrs = useAttrs();
const forwardedTriggerAttrs = computed(() =>
  selectTriggerAttrs({ class: undefined, style: undefined, ...attrs }),
);
const searchTerm = ref("");

const selectedValues = computed(() => (Array.isArray(props.modelValue) ? props.modelValue : []));

const selectedLabel = computed(() => {
  const selected = new Set(selectedValues.value);
  if (!selected.size) return "";
  return props.options
    .filter((option) => selected.has(option.value))
    .map((option) => option.label)
    .join("、");
});

const filteredOptions = computed(() => {
  const term = searchTerm.value.trim().toLowerCase();
  if (!term) return [...props.options];
  return props.options.filter((option) => String(option.label).toLowerCase().includes(term));
});

function updateValue(value: unknown) {
  if (props.disabled) return;
  emit("update:modelValue", Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

// 关闭弹层时清空过滤词，避免下次打开残留上次的搜索状态
function onPopoverOpenChange(open: boolean) {
  if (!open) searchTerm.value = "";
}
</script>

<template>
  <div
    class="ui-select-custom"
    :class="$attrs.class"
    :style="$attrs.style"
  >
    <PopoverRoot @update:open="onPopoverOpenChange">
      <PopoverTrigger as-child>
        <button
          v-bind="forwardedTriggerAttrs"
          type="button"
          class="ui-select-trigger"
          :disabled="disabled"
        >
          <span
            class="ui-select-value"
            :class="{ 'ui-select-placeholder': !selectedLabel }"
          >
            {{ selectedLabel || placeholder }}
          </span>
          <span
            v-if="selectedValues.length"
            class="ui-multiselect-count"
          >
            {{ selectedValues.length }}
          </span>
          <ChevronDown
            :size="14"
            stroke-width="1.8"
            class="ui-select-chevron"
          />
        </button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          class="ui-multiselect-menu"
          side="bottom"
          align="start"
          :side-offset="6"
          :collision-padding="8"
        >
          <ListboxRoot
            class="ui-multiselect-body"
            :disabled="disabled"
            :model-value="selectedValues"
            multiple
            selection-behavior="toggle"
            highlight-on-hover
            @update:model-value="updateValue"
          >
            <div class="ui-multiselect-search">
              <Search
                :size="13"
                stroke-width="1.8"
                class="ui-multiselect-search-icon"
              />
              <ListboxFilter
                v-model="searchTerm"
                class="ui-multiselect-search-input"
                :placeholder="searchPlaceholder"
              />
            </div>
            <div
              v-if="!filteredOptions.length"
              class="ui-multiselect-empty"
            >
              {{ emptyText }}
            </div>
            <ListboxContent
              v-else
              class="ui-multiselect-list"
              :style="{ height: `${Math.min(filteredOptions.length * 34 + 8, 240)}px` }"
            >
              <ListboxVirtualizer
                v-slot="{ option }"
                :options="filteredOptions"
                :estimate-size="34"
              >
                <ListboxItem
                  :disabled="option.disabled === true"
                  :value="option.value"
                  class="ui-select-option"
                >
                  <span class="ui-multiselect-check">
                    <ListboxItemIndicator>
                      <Check
                        :size="13"
                        stroke-width="2"
                      />
                    </ListboxItemIndicator>
                  </span>
                  <span class="ui-select-option-label">{{ option.label }}</span>
                </ListboxItem>
              </ListboxVirtualizer>
            </ListboxContent>
          </ListboxRoot>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
  </div>
</template>
