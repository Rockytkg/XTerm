<script setup lang="ts">
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { Copy, FolderOpen, RefreshCw, ScrollText, Trash2 } from "@lucide/vue";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import UiSelect from "./UiSelect.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { listLogFiles, openLogDir, pruneLogFiles, readLogTail } from "../services/logging.ts";
import type { LogFileEntry } from "../services/logging.ts";
import { useToasts } from "../composables/useToasts.ts";
import { createLogger } from "../utils/logger.ts";
import { formatBytes } from "../utils/formatBytes.ts";

const props = withDefaults(defineProps<{ open?: boolean }>(), {
  open: false,
});
const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const { showToast } = useToasts();
const logger = createLogger("frontend.settings.logs");

const files = ref<LogFileEntry[]>([]);
const selectedFile = ref("");
const content = ref("");
const loading = ref(false);
const pruning = ref(false);
const pruneConfirmOpen = ref(false);

const fileOptions = computed(() =>
  files.value.map((file) => ({
    label: `${file.name} (${formatBytes(file.sizeBytes)})`,
    value: file.name,
  })),
);

const selectedFileMeta = computed(
  () => files.value.find((file) => file.name === selectedFile.value) || null,
);

// Presence 卸载后再释放日志，快速重开时不能清掉新请求的结果。
function releaseLogContent() {
  if (!props.open) content.value = "";
}

function setOpen(value: boolean) {
  emit("update:open", value);
}

// 列表刷新和文件读取可以重叠，各自只接受最近一次请求。
let listVersion = 0;
let tailVersion = 0;
let visible = false;

async function loadTail(name: string) {
  const version = ++tailVersion;
  content.value = "";
  loading.value = Boolean(name);
  if (!name) return;
  try {
    const result = await readLogTail(name);
    if (version === tailVersion) content.value = result;
  } catch (error) {
    if (version !== tailVersion) return;
    logger.error("log-file.tail.failed", error);
    showToast({ type: "error", title: t("notifications.logLoadFailed"), message: String(error) });
  } finally {
    if (version === tailVersion) loading.value = false;
  }
}

async function refreshFiles() {
  if (!visible) return;
  const version = ++listVersion;
  try {
    const result = await listLogFiles();
    if (version !== listVersion) return;
    files.value = result;
    const stillThere = files.value.some((file) => file.name === selectedFile.value);
    if (!stillThere) {
      selectedFile.value = files.value[0]?.name || "";
    }
    await loadTail(selectedFile.value);
  } catch (error) {
    if (version !== listVersion) return;
    logger.error("log-files.list.failed", error);
    showToast({ type: "error", title: t("notifications.logLoadFailed"), message: String(error) });
  }
}

function selectFile(value: string | number) {
  if (!visible) return;
  const name = String(value);
  selectedFile.value = name;
  void loadTail(name);
}

async function copyContent() {
  if (!content.value) return;
  try {
    await writeClipboardText(content.value);
    showToast({ type: "success", title: t("notifications.logCopied") });
  } catch (error) {
    logger.error("log-file.copy.failed", error);
    showToast({ type: "error", title: t("notifications.logCopyFailed"), message: String(error) });
  }
}

async function openDirectory() {
  try {
    await openLogDir();
  } catch (error) {
    logger.error("log-dir.open.failed", error);
    showToast({
      type: "error",
      title: t("notifications.logDirOpenFailed"),
      message: String(error),
    });
  }
}

async function pruneOldLogs() {
  if (!visible || pruning.value) return;
  pruneConfirmOpen.value = false;
  pruning.value = true;
  try {
    const removed = await pruneLogFiles();
    showToast({
      type: "success",
      title: t("notifications.logsPruned"),
      message: t("notifications.logsPrunedCount", { count: removed }),
    });
  } catch (error) {
    logger.error("log-files.prune.failed", error);
    showToast({ type: "error", title: t("notifications.logPruneFailed"), message: String(error) });
  } finally {
    // 部分删除失败时也要同步实际剩余文件。
    await refreshFiles();
    pruning.value = false;
  }
}

watch(
  () => props.open,
  (open, _, onCleanup) => {
    if (!open) return;
    content.value = "";
    visible = true;
    onCleanup(() => {
      visible = false;
      ++listVersion;
      ++tailVersion;
      loading.value = false;
      pruneConfirmOpen.value = false;
    });
    void refreshFiles();
  },
  { immediate: true },
);
</script>

<template>
  <DialogRoot
    :open="open"
    @update:open="setOpen"
  >
    <ModalPortal>
      <DialogOverlay class="dialog-overlay conn-dialog-overlay" />
      <DialogContent class="dialog-content conn-dialog dialog-logs">
        <header class="conn-dialog-header">
          <div
            class="conn-dialog-header-icon"
            aria-hidden="true"
          >
            <ScrollText
              :size="16"
              stroke-width="1.8"
            />
          </div>
          <div class="flex-1 min-w-0">
            <DialogTitle class="conn-dialog-title">
              {{ t("settings.general.logViewer.title") }}
            </DialogTitle>
            <DialogDescription class="conn-dialog-desc">
              {{ t("settings.general.logViewer.description") }}
            </DialogDescription>
          </div>
        </header>

        <div
          class="conn-dialog-body flex flex-col gap-[10px] min-h-0"
          @vue:unmounted="releaseLogContent"
        >
          <div class="flex items-center gap-[8px]">
            <UiSelect
              :model-value="selectedFile"
              :options="fileOptions"
              class="flex-1"
              @update:model-value="selectFile"
            />
            <button
              type="button"
              class="ui-button-secondary flex items-center gap-[6px] text-base"
              :disabled="loading || !selectedFile"
              @click="loadTail(selectedFile)"
            >
              <RefreshCw
                :size="13"
                stroke-width="1.8"
              />
              {{ t("settings.general.logViewer.refresh") }}
            </button>
          </div>
          <div
            v-if="selectedFileMeta?.modifiedAt"
            class="text-sm text-[var(--text-secondary)]"
          >
            {{ selectedFileMeta.modifiedAt }} · {{ formatBytes(selectedFileMeta.sizeBytes) }}
          </div>
          <div
            v-if="!files.length"
            class="ui-empty-state px-[16px] py-[28px] text-base"
          >
            <p>{{ t("settings.general.logViewer.empty") }}</p>
          </div>
          <pre
            v-else
            class="dialog-log-output"
            tabindex="0"
          >{{ content || t("settings.general.logViewer.emptyContent") }}</pre>
        </div>

        <footer class="conn-dialog-footer">
          <button
            type="button"
            class="ui-button-secondary flex items-center gap-[6px]"
            :disabled="pruning"
            @click="pruneConfirmOpen = true"
          >
            <Trash2
              :size="13"
              stroke-width="1.8"
            />
            {{ t("settings.general.logViewer.prune") }}
          </button>
          <button
            type="button"
            class="ui-button-secondary flex items-center gap-[6px]"
            @click="openDirectory"
          >
            <FolderOpen
              :size="13"
              stroke-width="1.8"
            />
            {{ t("settings.general.logViewer.openDir") }}
          </button>
          <button
            type="button"
            class="ui-button-secondary flex items-center gap-[6px]"
            :disabled="!content"
            @click="copyContent"
          >
            <Copy
              :size="13"
              stroke-width="1.8"
            />
            {{ t("settings.general.logViewer.copy") }}
          </button>
          <button
            type="button"
            class="ui-button-primary"
            @click="setOpen(false)"
          >
            {{ t("actions.close") }}
          </button>
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>

  <ConfirmDialog
    v-model:open="pruneConfirmOpen"
    tone="warning"
    :title="t('settings.general.logViewer.pruneConfirmTitle')"
    :description="t('settings.general.logViewer.pruneConfirmDescription')"
    :confirm-text="t('settings.general.logViewer.prune')"
    :loading="pruning"
    @confirm="pruneOldLogs"
  />
</template>
