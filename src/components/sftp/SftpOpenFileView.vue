<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useI18n } from "vue-i18n";
import { Download, Pencil } from "@lucide/vue";
import FileEditorHeader from "../FileEditorHeader.vue";
import { formatBytes } from "../../utils/formatBytes.ts";
import type { SftpRemoteEntry } from "../../services/sftp.ts";
import type { MarkdownSftpResourceOptions } from "./markdownSftpLoader.ts";
// 编辑器/预览外框（sftp-editor* 类）的样式定义在 sftp.scss，组件自行引入以保证脱离 SFTP 面板时可用。
import "../../styles/sftp.scss";
const CodeEditor = defineAsyncComponent(() => import("../CodeEditor.vue"));
const OpenFileViewer = defineAsyncComponent(() => import("./SftpOpenFileViewer.vue"));

interface OpenFileViewTab {
  id: number;
  path: string;
  name: string;
  mode: string;
  editable: boolean;
  tooLarge: boolean;
  size: number | null;
  modified: number | null;
  content: string;
  savedContent: string;
  contentLoaded: boolean;
  blob: Blob | null;
  loading: boolean;
  saving: boolean;
  error: string;
  previewKind?: string;
  source?: unknown;
}

interface EditorPreferences {
  editorFontFamily?: string;
  editorFontSize?: number;
  editorHighlightActiveLine?: boolean;
  editorLineWrapping?: boolean;
  editorTabSize?: number;
  [key: string]: unknown;
}

const props = withDefaults(
  defineProps<{
    closeFile: () => unknown;
    convertToEdit: () => unknown;
    downloadFile: (entry: SftpRemoteEntry) => unknown;
    file?: OpenFileViewTab | null;
    formatModified: (seconds?: number | null) => string;
    fontSizeChange: (size: number) => unknown;
    markdownContext?: Omit<MarkdownSftpResourceOptions, "filePath" | "signal"> | null;
    preferences: EditorPreferences;
    resolvedEditorTheme?: string;
    saveFile: () => unknown;
    saveFileAndClose: () => unknown;
    updateContent: (content: string) => void;
  }>(),
  {
    file: null,
    markdownContext: null,
    resolvedEditorTheme: "light",
  },
);

const viewerSource = computed<{ id: string; url?: string | null } | null>(() => {
  const source = props.file?.source;
  if (!source || typeof source !== "object" || !("id" in source) || typeof source.id !== "string") {
    return null;
  }
  return source as { id: string; url?: string | null };
});

const { t } = useI18n();
</script>

<template>
  <div
    v-if="file"
    class="sftp-editor-panel"
  >
    <CodeEditor
      v-if="file.mode === 'edit'"
      :key="file.id"
      :back-label="t('sftp.editor.backToFiles')"
      :content="file.content"
      :dirty="file.content !== file.savedContent"
      :error="file.error"
      :font-family="preferences.editorFontFamily"
      :font-size="preferences.editorFontSize"
      :highlight-current-line="preferences.editorHighlightActiveLine"
      :line-wrapping="preferences.editorLineWrapping"
      :loading="file.loading"
      :loading-label="t('sftp.editor.loading')"
      :path="file.path"
      :readonly="!file.contentLoaded"
      :resolved-theme="resolvedEditorTheme"
      :save-label="t('actions.save')"
      :saving="file.saving"
      :tab-size="preferences.editorTabSize"
      :title="file.name"
      @back="closeFile()"
      @font-size-change="fontSizeChange"
      @save="saveFile()"
      @save-and-back="saveFileAndClose()"
      @update:content="updateContent($event)"
    />

    <section
      v-else
      class="sftp-editor"
    >
      <FileEditorHeader
        :back-label="t('sftp.editor.backToFiles')"
        :title="file.name"
        :path="file.path"
        @back="closeFile()"
      >
        <button
          v-if="file.editable && !file.tooLarge"
          type="button"
          class="sftp-button"
          :disabled="file.loading"
          :aria-label="t('actions.edit')"
          @click="convertToEdit()"
        >
          <Pencil :size="15" /><span>{{ t("actions.edit") }}</span>
        </button>
        <button
          type="button"
          class="sftp-button sftp-button-primary"
          :aria-label="t('sftp.download')"
          @click="downloadFile({ name: file.name, path: file.path, kind: 'file' })"
        >
          <Download :size="16" /><span>{{ t("sftp.download") }}</span>
        </button>
      </FileEditorHeader>
      <div
        v-if="file.error"
        class="sftp-editor-error"
      >
        {{ file.error }}
      </div>
      <div
        v-if="file.loading && !file.error"
        class="sftp-editor-loading"
      >
        {{ t("sftp.editor.loading") }}
      </div>
      <div
        v-if="!file.loading"
        class="sftp-preview-body"
      >
        <div
          v-if="file.tooLarge || file.previewKind === 'unsupported'"
          class="sftp-preview-fallback"
        >
          <p class="sftp-preview-fallback-message">
            {{ t(file.tooLarge ? "sftp.preview.tooLarge" : "sftp.preview.unsupported") }}
          </p>
          <dl class="sftp-preview-fallback-meta">
            <dt>{{ t("sftp.name") }}</dt>
            <dd>{{ file.name }}</dd>
            <dt>{{ t("sftp.preview.sizeLabel") }}</dt>
            <dd>{{ formatBytes(file.size) }}</dd>
            <dt>{{ t("sftp.preview.modifiedLabel") }}</dt>
            <dd>{{ formatModified(file.modified) }}</dd>
          </dl>
        </div>
        <OpenFileViewer
          v-else-if="file.blob || file.source"
          :key="file.id"
          :source="viewerSource"
          :file="file.blob"
          :kind="file.previewKind || ''"
          :file-name="file.name"
          :file-path="file.path || ''"
          :markdown-context="markdownContext"
        />
      </div>
    </section>
  </div>
</template>
