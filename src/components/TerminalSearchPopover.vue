<script setup lang="ts">
import { isCompositionKey, shouldCommitEnter } from "../utils/keyboardComposition.ts";
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { PopoverAnchor, PopoverContent, PopoverRoot } from "reka-ui";
import { ChevronDown, ChevronUp, Search, X } from "@lucide/vue";
import { createDebounced } from "../utils/schedulers.ts";

const props = withDefaults(
  defineProps<{
    term?: string;
    resultLabel: string;
    isEmpty?: boolean;
  }>(),
  {
    term: "",
    isEmpty: false,
  },
);

const emit = defineEmits<{
  "update:term": [value: string];
  run: [payload: { previous: boolean }];
  close: [];
  dismiss: [];
}>();
const { t } = useI18n();
const debouncedRunSearch = createDebounced(() => run(false), 120);
const inputRef = ref<HTMLInputElement | null>(null);

// 面板已打开时重复触发搜索请求只把焦点带回输入框。
function focusInput() {
  inputRef.value?.focus();
}
defineExpose({ focusInput });

function run(previous = false) {
  emit("run", { previous });
}

function runNow(previous = false) {
  debouncedRunSearch.cancel();
  run(previous);
}

function closeSearch() {
  debouncedRunSearch.cancel();
  emit("close");
}

function updateOpen(value: boolean) {
  if (!value) {
    debouncedRunSearch.cancel();
    emit("dismiss");
  }
}

function onEnterKeydown(event: KeyboardEvent) {
  if (shouldCommitEnter(event)) runNow(event.shiftKey);
}

// 先接管 Reka 的 Esc dismiss：IME 组合输入中只让输入法取消候选，普通 Esc 走 close 回焦终端。
function onEscapeKeyDown(event: KeyboardEvent) {
  event.preventDefault();
  if (isCompositionKey(event)) return;
  closeSearch();
}

function onCloseAutoFocus(event: Event) {
  // 阻止 Popover 卸载时聚焦不存在的 trigger；显式关闭的终端聚焦由 closeSearchPanel 负责。
  event.preventDefault();
}

// 原生 input 的 v-model 会等输入法确认后才写入，避免搜索未上屏的拼音。
const query = computed({
  get: () => props.term,
  set(value) {
    if (value === props.term) return;
    emit("update:term", value);
    if (value) debouncedRunSearch();
    else debouncedRunSearch.cancel();
  },
});

onBeforeUnmount(debouncedRunSearch.cancel);
</script>

<template>
  <PopoverRoot
    :open="true"
    @update:open="updateOpen"
  >
    <PopoverAnchor as-child>
      <span class="terminal-search-anchor" />
    </PopoverAnchor>
    <PopoverContent
      as-child
      side="bottom"
      align="end"
      :side-offset="0"
      :collision-padding="10"
      @escape-key-down="onEscapeKeyDown"
      @close-auto-focus="onCloseAutoFocus"
    >
      <form
        class="terminal-search-popover"
        role="search"
        @submit.prevent="runNow(false)"
      >
        <div class="terminal-search-input-wrap">
          <Search
            :size="14"
            stroke-width="1.9"
            class="terminal-search-icon"
          />
          <input
            ref="inputRef"
            v-model="query"
            class="terminal-search-input"
            :placeholder="t('terminal.searchPlaceholder')"
            @keydown.enter.stop="onEnterKeydown"
          >
        </div>
        <span
          class="terminal-search-count"
          :class="{ 'terminal-search-count-empty': isEmpty }"
        >
          {{ resultLabel }}
        </span>
        <div
          class="terminal-search-actions"
          :aria-label="t('terminal.searchActions')"
        >
          <button
            type="button"
            class="terminal-search-button"
            :aria-label="t('terminal.searchPrevious')"
            :disabled="!props.term"
            @mousedown.prevent
            @click="runNow(true)"
          >
            <ChevronUp
              :size="14"
              stroke-width="2"
            />
          </button>
          <button
            type="button"
            class="terminal-search-button"
            :aria-label="t('terminal.searchNext')"
            :disabled="!props.term"
            @mousedown.prevent
            @click="runNow(false)"
          >
            <ChevronDown
              :size="14"
              stroke-width="2"
            />
          </button>
          <button
            type="button"
            class="terminal-search-button"
            :aria-label="t('terminal.searchClose')"
            @click="closeSearch"
          >
            <X
              :size="14"
              stroke-width="2"
            />
          </button>
        </div>
      </form>
    </PopoverContent>
  </PopoverRoot>
</template>
