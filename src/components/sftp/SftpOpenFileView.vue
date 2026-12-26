<script setup>
import { defineAsyncComponent } from "vue";
import { useI18n } from "vue-i18n";
import { Download, Pencil } from "@lucide/vue";
import FileEditorHeader from "../FileEditorHeader.vue";
import { formatBytes } from "../../utils/formatBytes";
// 编辑器/预览外框（sftp-editor* 类）的样式定义在 sftp.scss，组件自行引入以保证脱离 SFTP 面板时可用。
import "../../styles/sftp.scss";
const CodeEditor = defineAsyncComponent(() => import("../CodeEditor.vue"));
const OpenFileViewer = defineAsyncComponent(() => import("./SftpOpenFileViewer.vue"));

defineProps({
  closeFile: { type: Function, required: true },
  convertToEdit: { type: Function, required: true },
  downloadFile: { type: Function, required: true },
  file: { type: Object, default: null },
  formatModified: { type: Function, required: true },
  fontSizeChange: { type: Function, required: true },
  markdownContext: { type: Object, default: null },
  preferences: { type: Object, required: true },
  resolvedEditorTheme: { type: String, default: "light" },
  saveFile: { type: Function, required: true },
  saveFileAndClose: { type: Function, required: true },
  updateContent: { type: Function, required: true },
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
          :source="file.source"
          :file="file.blob"
          :kind="file.previewKind"
          :file-name="file.name"
          :file-path="file.path || ''"
          :markdown-context="markdownContext"
        />
      </div>
    </section>
  </div>
</template>
