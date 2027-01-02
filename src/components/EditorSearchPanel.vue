<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import type { Component } from "vue";
import { useI18n } from "vue-i18n";
import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, Regex, WholeWord, X } from "@lucide/vue";
import { runScopeHandlers } from "@codemirror/view";
import type { Command } from "@codemirror/view";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  replaceAll,
  replaceNext,
  selectMatches,
} from "@codemirror/search";
import type { SearchQuery } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import AppTooltip from "./AppTooltip.vue";
import { updateSearchQuery } from "../utils/editorSearch.ts";

const props = withDefaults(
  defineProps<{
    panel: { dom: HTMLElement; editor: EditorView; query: SearchQuery };
    readonly?: boolean;
  }>(),
  {
    readonly: false,
  },
);
const { editor } = props.panel;
const query = computed(() => props.panel.query);
const expanded = defineModel<boolean>("expanded", { default: false });
const { t } = useI18n();
const label = (key: string) => t(`sftp.editor.search.${key}`);
type ToggleKey = "caseSensitive" | "wholeWord" | "regexp";
const options: ReadonlyArray<readonly [ToggleKey, string, Component]> = [
  ["caseSensitive", "matchCase", CaseSensitive],
  ["wholeWord", "byWord", WholeWord],
  ["regexp", "regexp", Regex],
];
const navigation: ReadonlyArray<readonly [string, Component, Command]> = [
  ["previous", ChevronUp, findPrevious],
  ["next", ChevronDown, findNext],
];
const field = ref<HTMLInputElement | null>(null);
const replacement = ref(query.value.replace);
const message = ref("");
const term = computed({
  get: () => query.value.search,
  set: (search: string) => updateSearchQuery(editor, { search }),
});

onMounted(() => {
  field.value?.focus();
  field.value?.select();
});
watch(query, () => {
  message.value = "";
}, { flush: "sync" });

function run(command: Command) {
  if (!query.value.valid) return;
  if (command === replaceNext || command === replaceAll) {
    if (editor.state.readOnly) return;
    updateSearchQuery(editor, { replace: replacement.value });
  }
  const success = command(editor);
  message.value = success ? "" : command === selectMatches ? "selectFailed" : "missing";
  if (success && command === selectMatches) editor.focus();
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  const target = event.target;
  if (event.key === "Enter" && target instanceof HTMLInputElement) {
    event.preventDefault();
    if (target === field.value) run(event.shiftKey ? findPrevious : findNext);
    else run(replaceNext);
  } else if (runScopeHandlers(editor, event, "search-panel")) {
    event.preventDefault();
  }
}
</script>

<template>
  <div
    class="editor-search"
    role="search"
    @keydown="onKeydown"
  >
    <div class="search-row">
      <AppTooltip
        v-if="!readonly"
        :content="label('replace')"
        side="bottom"
      >
        <button
          type="button"
          :aria-expanded="expanded"
          :aria-label="label('replace')"
          @click="expanded = !expanded"
        >
          <component
            :is="expanded ? ChevronDown : ChevronRight"
            :size="16"
          />
        </button>
      </AppTooltip>
      <div class="search-input">
        <input
          ref="field"
          v-model="term"
          :placeholder="label('find')"
          :aria-label="label('find')"
          :aria-invalid="!!term && !query.valid"
          spellcheck="false"
        >
        <AppTooltip
          v-for="[key, name, icon] in options"
          :key="key"
          :content="label(name)"
          side="bottom"
        >
          <button
            type="button"
            :aria-pressed="query[key]"
            :aria-label="label(name)"
            @click="updateSearchQuery(editor, { [key]: !query[key] })"
          >
            <component
              :is="icon"
              :size="16"
            />
          </button>
        </AppTooltip>
      </div>
      <div class="search-actions">
        <AppTooltip
          v-for="[name, icon, command] in navigation"
          :key="name"
          :content="label(name)"
          side="bottom"
        >
          <button
            type="button"
            :aria-label="label(name)"
            :disabled="!query.valid"
            @click="run(command)"
          >
            <component
              :is="icon"
              :size="16"
            />
          </button>
        </AppTooltip>
        <button
          type="button"
          :disabled="!query.valid"
          @click="run(selectMatches)"
        >
          {{ label("all") }}
        </button>
        <AppTooltip
          :content="label('close')"
          side="bottom"
        >
          <button
            type="button"
            :aria-label="label('close')"
            @click="closeSearchPanel(editor)"
          >
            <X :size="16" />
          </button>
        </AppTooltip>
      </div>
    </div>
    <div
      v-if="expanded && !readonly"
      class="search-row replace-row"
    >
      <div class="search-input">
        <input
          v-model="replacement"
          :placeholder="label('replace')"
          :aria-label="label('replace')"
          spellcheck="false"
        >
      </div>
      <div class="search-actions">
        <button
          type="button"
          :disabled="!query.valid"
          @click="run(replaceNext)"
        >
          {{ label("replace") }}
        </button>
        <button
          type="button"
          :disabled="!query.valid"
          @click="run(replaceAll)"
        >
          {{ label("replaceAll") }}
        </button>
      </div>
    </div>
    <span
      v-if="term && !query.valid"
      class="search-message is-error"
      role="alert"
    >{{ label("invalid") }}</span>
    <span
      v-else-if="message"
      class="search-message"
      role="status"
    >{{ label(message) }}</span>
  </div>
</template>

<style scoped lang="scss">
/* 外层容器边框和背景由 CodeMirror 的 .cm-panels / .cm-panels-top 主题统一提供，避免叠出双边框。 */
.editor-search {
  container-type: inline-size;
  padding: 8px;
  font-size: var(--font-size-base);
}

.search-message {
  display: block;
  margin-top: 5px;
  color: var(--text-secondary);

  &.is-error {
    color: var(--danger);
  }
}

.search-row,
.search-actions,
.search-input,
button {
  display: flex;
  align-items: center;
  gap: 4px;
}

.search-row {
  justify-content: flex-end;
}

.search-actions {
  flex: 0 0 164px;
  justify-content: flex-end;
}

.replace-row {
  margin-top: 6px;
  padding-inline-start: 32px;
}

.search-input {
  flex: 1;
  min-height: 34px;
  min-width: 0;
  padding: 2px 3px 2px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-primary);

  &:focus-within {
    border-color: var(--accent);
  }
}

input {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font: var(--font-size-md) var(--sftp-editor-font-family);
}

button {
  justify-content: center;
  min-width: 28px;
  height: 28px;
  padding: 0 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  cursor: pointer;

  &:disabled {
    opacity: 0.45;
    cursor: default;
  }

  &:hover:enabled, &[aria-pressed="true"] {
    background: var(--accent-light);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 1px solid var(--accent);
  }
}

@container (max-width: 390px) {
  .search-row:first-child {
    flex-wrap: wrap;

    .search-input {
      flex-basis: calc(100% - 36px);
    }
  }

  .replace-row {
    padding-inline-start: 0;

    .search-actions {
      flex-basis: auto;
    }
  }
}
</style>
