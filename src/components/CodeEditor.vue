<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowReactive, shallowRef, watch } from "vue";
import { ChevronDown, CircleAlert, ListOrdered, Search } from "@lucide/vue";
import { getSearchQuery, gotoLine, openSearchPanel, search } from "@codemirror/search";
import { indentUnit } from "@codemirror/language";
import { diagnosticCount, nextDiagnostic } from "@codemirror/lint";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { SearchQuery } from "@codemirror/search";
import { useI18n } from "vue-i18n";
import AppTooltip from "./AppTooltip.vue";
import EditorSearchPanel from "./EditorSearchPanel.vue";
import FileEditorHeader from "./FileEditorHeader.vue";
import { activeLineExtension, editorSetup } from "../utils/editorSetup.ts";
import { editorChromeTheme, editorThemeExtension } from "../utils/editorTheme.ts";
import {
  PLAIN_LANGUAGE_VALUE,
  editorLanguageNames,
  resolveLanguageDescription,
} from "../utils/editorLanguages.ts";
import { scriptCompletionsExtension } from "../services/scripting/scriptCompletions.ts";
import { isPrimaryModifier } from "../utils/platform.ts";

const props = withDefaults(
  defineProps<{
    backLabel: string;
    content?: string;
    dirty?: boolean;
    error?: string;
    fontFamily?: string;
    fontSize?: number;
    formattingEnabled?: boolean;
    highlightCurrentLine?: boolean;
    lineWrapping?: boolean;
    loading?: boolean;
    loadingLabel: string;
    path: string;
    readonly?: boolean;
    resolvedTheme?: string;
    saveLabel: string;
    saving?: boolean;
    scripting?: boolean;
    tabSize?: number;
    title: string;
  }>(),
  {
    content: "",
    dirty: false,
    error: "",
    fontFamily: "",
    fontSize: 14,
    formattingEnabled: false,
    highlightCurrentLine: true,
    lineWrapping: true,
    loading: false,
    readonly: false,
    resolvedTheme: "light",
    saving: false,
    scripting: false,
    tabSize: 2,
  },
);

const emit = defineEmits<{
  back: [];
  fontSizeChange: [size: number];
  "format-error": [error: unknown];
  formatted: [changed: boolean];
  save: [];
  saveAndBack: [];
  "update:content": [content: string];
}>();
const { t, locale } = useI18n();

interface SearchPanelData {
  dom: HTMLDivElement;
  editor: EditorView;
  query: SearchQuery;
}

const editorRoot = ref<HTMLElement | null>(null);
const searchPanel = shallowRef<SearchPanelData | null>(null);
const showReplace = ref(false);

const searchExtension: Extension = search({
  createPanel(editor) {
    const dom = document.createElement("div");
    const panel = shallowReactive<SearchPanelData>({
      dom,
      editor,
      query: getSearchQuery(editor.state),
    });
    searchPanel.value = panel;
    return {
      dom,
      top: true,
      update({ state }) {
        panel.query = getSearchQuery(state);
      },
      destroy() {
        searchPanel.value = null;
        showReplace.value = false;
      },
    };
  },
});

function openReplace(editor: EditorView) {
  if (editor.state.readOnly) return false;
  showReplace.value = true;
  return openSearchPanel(editor);
}

const readonlyCompartment = new Compartment();
const featureCompartment = new Compartment();
const languageCompartment = new Compartment();
const phrasesCompartment = new Compartment();
const themeCompartment = new Compartment();

let view: EditorView | null = null;
let scrollFrame = 0;
let languageLoadToken = 0;
let syncingExternalContent = false;
// 最近一次 emit 给父组件的内容，watch 中做 O(1) 跳过自身回写。
let lastEmittedContent = props.content;
const formatting = ref(false);

const cursorLine = ref(1);
const cursorCol = ref(1);
const cursorCount = ref(1);
const selectionLength = ref(0);
const lineCount = ref(1);
const problemCount = ref(0);
function firstLineOf(content: string): string {
  const lineEnd = content.search(/[\r\n]/);
  return content.slice(0, lineEnd < 0 ? 256 : Math.min(lineEnd, 256));
}
const firstLine = shallowRef(firstLineOf(props.content));
const detectedLanguage = computed(() => resolveLanguageDescription(props.path, "", firstLine.value));
// "" 自动检测；PLAIN_LANGUAGE_VALUE 强制纯文本；其余为 language-data 语言名。
const languageOverride = ref("");

const plainTextLabel = computed(() => t("sftp.editor.status.plainText"));
const languageSelectOptions = computed(() => [
  {
    value: "",
    label: t("sftp.editor.status.autoLanguage", {
      name: detectedLanguage.value?.name || plainTextLabel.value,
    }),
  },
  { value: PLAIN_LANGUAGE_VALUE, label: plainTextLabel.value },
  ...editorLanguageNames.map((name) => ({ value: name, label: name })),
]);

async function configureLanguage() {
  const token = ++languageLoadToken;
  const description = languageOverride.value
    ? resolveLanguageDescription(props.path, languageOverride.value)
    : detectedLanguage.value;
  const support = await description?.load().catch(() => null);
  if (!view || token !== languageLoadToken) return;
  view.dispatch({ effects: languageCompartment.reconfigure(support ?? []) });
}

async function formatContent() {
  if (!view || formatting.value || !props.formattingEnabled || props.readonly || props.loading) {
    return;
  }
  const editorView = view;
  const doc = editorView.state.doc;
  const path = props.path;
  const isCurrent = () =>
    view?.state.doc === doc &&
    props.path === path &&
    props.formattingEnabled &&
    !props.readonly &&
    !props.loading;
  formatting.value = true;
  try {
    const { formatScriptWithCursor } = await import("../services/scripting/scriptFormatter.ts");
    if (!isCurrent()) return;
    const original = doc.toString();
    const result = await formatScriptWithCursor(original, editorView.state.selection.main.head, {
      tabWidth: props.tabSize,
    });
    if (!isCurrent()) return;
    const changed = result.formatted !== original;
    if (changed) {
      editorView.dispatch({
        changes: { from: 0, to: editorView.state.doc.length, insert: result.formatted },
        selection: EditorSelection.cursor(Math.min(result.cursorOffset, result.formatted.length)),
        scrollIntoView: true,
      });
    }
    emit("formatted", changed);
  } catch (error) {
    if (isCurrent()) emit("format-error", error);
  } finally {
    formatting.value = false;
  }
}

function readonlyExtension(readonly: boolean) {
  return [EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)];
}

function normalizedTabSize(value: number) {
  return Math.min(8, Math.max(1, Math.round(Number(value) || 2)));
}

function featureExtensions(): Extension[] {
  const tabSize = normalizedTabSize(props.tabSize);
  return [
    EditorState.tabSize.of(tabSize),
    indentUnit.of(" ".repeat(tabSize)),
    props.lineWrapping ? EditorView.lineWrapping : [],
    activeLineExtension(props.highlightCurrentLine),
  ];
}

function editorPhrasesExtension() {
  return EditorState.phrases.of({
    "current match": t("sftp.editor.search.currentMatch"),
    "Go to line": t("sftp.editor.search.goToLine"),
    go: t("sftp.editor.search.go"),
    "on line": t("sftp.editor.search.onLine"),
    "replaced $ matches": t("sftp.editor.search.replacedMatches"),
    "replaced match on line $": t("sftp.editor.search.replacedMatchOnLine"),
    "Syntax error": t("sftp.editor.diagnostics.syntaxError"),
    Diagnostics: t("sftp.editor.diagnostics.title"),
    "No diagnostics": t("sftp.editor.diagnostics.empty"),
    close: t("actions.close"),
    Completions: t("sftp.editor.completion.label"),
    "Folded lines": t("sftp.editor.fold.folded"),
    "Unfolded lines": t("sftp.editor.fold.unfolded"),
    to: t("sftp.editor.fold.to"),
    "folded code": t("sftp.editor.fold.code"),
    unfold: t("sftp.editor.fold.unfold"),
    "Fold line": t("sftp.editor.fold.foldLine"),
    "Unfold line": t("sftp.editor.fold.unfoldLine"),
  });
}

const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;

function clampFontSize(value: number) {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(Number(value) || 14)));
}

function cssFontFamily(fontFamily: string) {
  const value = String(fontFamily || "").trim();
  if (!value) return "monospace";
  return `"${value.replaceAll('"', '\\"')}", monospace`;
}

// Ctrl+滚轮缩放的字号覆盖值（null = 跟随 prop），变化时通知父级持久化。
const zoomedFontSize = ref<number | null>(null);
const effectiveFontSize = computed(() => clampFontSize(zoomedFontSize.value ?? props.fontSize));

function handleEditorWheel(event: WheelEvent) {
  if (!isPrimaryModifier(event)) return;
  event.preventDefault();
  const next = clampFontSize(effectiveFontSize.value + (event.deltaY < 0 ? 1 : -1));
  if (next === effectiveFontSize.value) return;
  zoomedFontSize.value = next;
  emit("fontSizeChange", next);
}

function syncStatus(state: EditorState) {
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  cursorLine.value = line.number;
  cursorCol.value = main.head - line.from + 1;
  cursorCount.value = state.selection.ranges.length;
  selectionLength.value = state.selection.ranges.reduce(
    (sum, range) => sum + range.to - range.from,
    0,
  );
  lineCount.value = state.doc.lines;
}

function goToLine() {
  if (!view) return;
  gotoLine(view);
}

function goToNextProblem() {
  if (!view) return;
  nextDiagnostic(view);
}

function createEditorState(): EditorState {
  return EditorState.create({
    doc: props.content,
    extensions: [
      searchExtension,
      editorSetup,
      props.scripting ? scriptCompletionsExtension : [],
      editorChromeTheme,
      themeCompartment.of(editorThemeExtension(props.resolvedTheme)),
      languageCompartment.of([]),
      phrasesCompartment.of(editorPhrasesExtension()),
      readonlyCompartment.of(readonlyExtension(props.readonly || props.loading)),
      featureCompartment.of(featureExtensions()),
      keymap.of([
        { key: "Mod-h", mac: "Mod-Alt-f", run: openReplace, scope: "editor search-panel" },
        {
          key: "Mod-s",
          preventDefault: true,
          run() {
            if (!props.loading && !props.saving && !props.readonly) emit("save");
            return true;
          },
        },
        {
          key: "Mod-Shift-f",
          preventDefault: true,
          run() {
            if (!props.formattingEnabled) return false;
            void formatContent();
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          lastEmittedContent = update.state.doc.toString();
          const header = firstLineOf(lastEmittedContent);
          if (header !== firstLine.value) firstLine.value = header;
          if (!syncingExternalContent) emit("update:content", lastEmittedContent);
        }
        if (update.docChanged || update.selectionSet) syncStatus(update.state);
        if (update.transactions.length) problemCount.value = diagnosticCount(update.state);
      }),
    ],
  });
}

function reconfigureEditorTheme(theme: string) {
  if (!view) return;
  const scrollDom = view.scrollDOM;
  const scroll = {
    left: scrollDom.scrollLeft,
    top: scrollDom.scrollTop,
  };
  view.dispatch({
    effects: themeCompartment.reconfigure(editorThemeExtension(theme)),
  });
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    scrollDom.scrollLeft = scroll.left;
    scrollDom.scrollTop = scroll.top;
  });
}

function replaceEditorContent(content: string) {
  if (!view) return;
  const doc = view.state.doc;
  if (content.length === doc.length && content === doc.toString()) return;
  syncingExternalContent = true;
  try {
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: content },
    });
  } finally {
    syncingExternalContent = false;
  }
}

onMounted(() => {
  const parent = editorRoot.value;
  if (!parent) return;
  view = new EditorView({
    parent,
    state: createEditorState(),
  });
  syncStatus(view.state);
  configureLanguage();
});

watch(
  () => props.content,
  (content) => {
    if (content === lastEmittedContent) return;
    replaceEditorContent(content);
  },
);

watch(
  () => [props.readonly, props.loading],
  () => {
    if (!view) return;
    view.dispatch({
      effects: readonlyCompartment.reconfigure(readonlyExtension(props.readonly || props.loading)),
    });
  },
);

watch(
  () => [props.tabSize, props.lineWrapping, props.highlightCurrentLine],
  () => {
    if (!view) return;
    view.dispatch({
      effects: featureCompartment.reconfigure(featureExtensions()),
    });
  },
);

watch(() => props.resolvedTheme, reconfigureEditorTheme, { flush: "post" });

watch(
  () => props.fontSize,
  () => {
    zoomedFontSize.value = null;
  },
);

watch(locale, () => {
  if (!view) return;
  view.dispatch({
    effects: phrasesCompartment.reconfigure(editorPhrasesExtension()),
  });
});

watch(
  [() => props.path, detectedLanguage],
  ([path], [previous]) => {
    if (path !== previous && languageOverride.value) languageOverride.value = "";
    else configureLanguage();
  },
);

watch(languageOverride, configureLanguage);

onBeforeUnmount(() => {
  cancelAnimationFrame(scrollFrame);
  languageLoadToken += 1;
  view?.destroy();
  view = null;
});
</script>

<template>
  <section
    class="sftp-editor"
    :data-editor-theme="resolvedTheme"
    :style="{
      '--sftp-editor-font-family': cssFontFamily(fontFamily),
      '--sftp-editor-font-size': `${effectiveFontSize}px`,
    }"
  >
    <FileEditorHeader
      :back-label="backLabel"
      :title="title"
      :path="path"
      @back="$emit('back')"
    >
      <AppTooltip
        :content="t('sftp.editor.search.find')"
        side="bottom"
      >
        <button
          type="button"
          class="sftp-button"
          :aria-label="t('sftp.editor.search.find')"
          :aria-expanded="!!searchPanel"
          @click="view && openSearchPanel(view)"
        >
          <Search :size="15" />
        </button>
      </AppTooltip>
      <AppTooltip
        :content="t('sftp.editor.search.goToLine')"
        side="bottom"
      >
        <button
          type="button"
          class="sftp-button"
          :aria-label="t('sftp.editor.search.goToLine')"
          @click="goToLine"
        >
          <ListOrdered :size="15" />
        </button>
      </AppTooltip>
      <slot name="actions">
        <button
          v-if="formattingEnabled"
          type="button"
          class="sftp-button"
          :disabled="loading || saving || formatting || readonly"
          @click="formatContent"
        >
          {{ t("scripts.format") }}{{ formatting ? "…" : "" }}
        </button>
        <button
          type="button"
          class="sftp-button"
          :disabled="loading || saving || readonly"
          @click="$emit('saveAndBack')"
        >
          {{ saving ? `${saveLabel}...` : saveLabel }}
        </button>
      </slot>
    </FileEditorHeader>
    <div
      v-if="error"
      class="sftp-editor-error"
    >
      {{ error }}
    </div>
    <div
      v-else-if="loading"
      class="sftp-editor-loading"
    >
      {{ loadingLabel }}
    </div>
    <div
      ref="editorRoot"
      class="sftp-editor-root"
      @wheel="handleEditorWheel"
    />
    <Teleport
      v-if="searchPanel"
      :to="searchPanel.dom"
    >
      <EditorSearchPanel
        v-model:expanded="showReplace"
        :panel="searchPanel"
        :readonly="readonly || loading"
      />
    </Teleport>
    <footer class="sftp-editor-statusbar">
      <div class="sftp-editor-status-group">
        <span
          class="sftp-editor-status-item"
          :class="{ 'is-dirty': dirty }"
        >
          <span
            v-if="dirty"
            class="sftp-editor-status-dot"
            aria-hidden="true"
          />
          {{ dirty ? t("sftp.editor.status.unsaved") : t("sftp.editor.status.saved") }}
        </span>
        <AppTooltip
          v-if="problemCount"
          :content="t('sftp.editor.status.nextProblem')"
          side="top"
        >
          <button
            type="button"
            class="sftp-editor-status-item sftp-editor-status-button is-problem"
            :aria-label="t('sftp.editor.status.nextProblem')"
            @click="goToNextProblem"
          >
            <CircleAlert :size="12" />
            <span>{{ problemCount }}</span>
          </button>
        </AppTooltip>
      </div>
      <div class="sftp-editor-status-group sftp-editor-status-meta">
        <AppTooltip
          :content="t('sftp.editor.search.goToLine')"
          side="top"
        >
          <button
            type="button"
            class="sftp-editor-status-item sftp-editor-status-button"
            :aria-label="t('sftp.editor.search.goToLine')"
            @click="goToLine"
          >
            {{ t("sftp.editor.status.position", { line: cursorLine, col: cursorCol }) }}
          </button>
        </AppTooltip>
        <span
          v-if="selectionLength"
          class="sftp-editor-status-item sftp-editor-status-selection"
        >
          {{ t("sftp.editor.status.selected", { count: selectionLength }) }}
        </span>
        <span
          v-if="cursorCount > 1"
          class="sftp-editor-status-item sftp-editor-status-optional"
        >
          {{ t("sftp.editor.status.cursors", { count: cursorCount }) }}
        </span>
        <AppTooltip
          :content="t('sftp.editor.status.selectLanguage')"
          side="top"
        >
          <label
            class="sftp-editor-language-picker"
            :class="{ 'is-overridden': !!languageOverride }"
          >
            <select
              v-model="languageOverride"
              class="sftp-editor-language-select"
              :aria-label="t('sftp.editor.status.selectLanguage')"
            >
              <option
                v-for="option in languageSelectOptions"
                :key="option.value || 'auto'"
                v-memo="[option]"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
            <ChevronDown
              :size="11"
              aria-hidden="true"
            />
          </label>
        </AppTooltip>
        <span class="sftp-editor-status-item sftp-editor-status-optional">
          {{ t("sftp.editor.status.indent", { size: tabSize }) }}
        </span>
        <span class="sftp-editor-status-item sftp-editor-status-lines">
          {{ t("sftp.editor.status.lines", { count: lineCount }) }}
        </span>
      </div>
    </footer>
  </section>
</template>
