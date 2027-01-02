<script setup lang="ts">
import { computed, ref } from "vue";
import { useSystemFonts } from "../composables/useSystemFonts.ts";
import "../styles/font-picker.scss";
import {
  ComboboxAnchor,
  ComboboxContent,
  ComboboxVirtualizer,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxPortal,
  ComboboxRoot,
  ComboboxTrigger,
  ComboboxViewport,
} from "reka-ui";
import { Check, ChevronDown, Type } from "@lucide/vue";

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    placeholder?: string;
    noResultsText?: string;
  }>(),
  {
    modelValue: "",
    placeholder: "Select font...",
    noResultsText: "No fonts found",
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
}>();

const { fonts, setOpen } = useSystemFonts();
const query = ref("");
function searchKey(name: string) {
  return name.normalize("NFKC").toLowerCase();
}

const keys = computed(() => fonts.value.map(searchKey));
const filtered = computed(() => {
  const term = searchKey(query.value.trim());
  if (!term) return fonts.value;
  const index = keys.value;
  return fonts.value.filter((_, i) => index[i].includes(term));
});

function onOpenChange(open: boolean) {
  if (!open) query.value = "";
  void setOpen(open);
}

function sampleFont(name: string) {
  return name === "monospace" ? name : `"${name.replace(/["\\]/g, "\\$&")}", monospace`;
}

function displayFont(value: unknown) {
  return typeof value === "string" ? value : "";
}

function updateFont(value: unknown) {
  if (typeof value === "string") {
    emit("update:modelValue", value);
  }
}
</script>

<template>
  <ComboboxRoot
    :model-value="modelValue"
    ignore-filter
    open-on-click
    open-on-focus
    reset-search-term-on-blur
    reset-search-term-on-select
    @update:open="onOpenChange"
    @update:model-value="updateFont"
  >
    <ComboboxAnchor class="font-picker">
      <div class="font-picker-trigger">
        <Type
          :size="15"
          stroke-width="1.8"
        />
        <ComboboxInput
          class="font-picker-input"
          :aria-label="placeholder"
          :display-value="displayFont"
          :placeholder="props.placeholder"
          @input="query = $event.target.value"
        />
        <ComboboxTrigger
          :aria-label="placeholder"
          class="font-picker-chevron-button"
        >
          <ChevronDown
            :size="14"
            stroke-width="1.8"
            class="font-picker-chevron"
          />
        </ComboboxTrigger>
      </div>
    </ComboboxAnchor>

    <ComboboxPortal>
      <ComboboxContent
        class="font-picker-menu"
        position="popper"
        align="start"
        :side-offset="6"
        :collision-padding="10"
      >
        <ComboboxViewport class="font-picker-list">
          <ComboboxVirtualizer
            v-if="filtered.length"
            v-slot="{ option }"
            :options="filtered"
            :estimate-size="36"
          >
            <ComboboxItem
              :key="option"
              :value="option"
              :text-value="option"
              class="font-picker-option"
            >
              <span
                class="font-picker-sample"
                :style="{ '--font-picker-sample-font': sampleFont(option) }"
              >Aa</span>
              <span class="font-picker-name">{{ option }}</span>
              <ComboboxItemIndicator class="font-picker-check">
                <Check
                  :size="13"
                  stroke-width="2"
                />
              </ComboboxItemIndicator>
            </ComboboxItem>
          </ComboboxVirtualizer>
          <div
            v-else
            class="font-picker-empty"
          >
            {{ noResultsText }}
          </div>
        </ComboboxViewport>
      </ComboboxContent>
    </ComboboxPortal>
  </ComboboxRoot>
</template>
