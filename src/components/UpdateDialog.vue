<script setup lang="ts">
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { getUpdateReleaseNotes } from "../services/update.ts";
import { useI18n } from "vue-i18n";
import {
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { BellOff, Download, ExternalLink, PackageOpen } from "@lucide/vue";
import {
  closeUpdateDialog,
  downloadUpdate,
  openUpdateReleasePage,
  skipUpdateVersion,
  updateState,
} from "../composables/useUpdateChecker.ts";

const ReleaseNotes = defineAsyncComponent(() => import("./ReleaseNotes.vue"));

const { t, locale } = useI18n();
const status = computed(() => updateState.status);
const dialogOpen = computed(() => updateState.dialogOpen);

const releaseTitle = computed(
  () => status.value?.releaseName || `v${status.value?.latestVersion || ""}`,
);

const publishedAtText = computed(() => {
  const raw = status.value?.publishedAt;
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale.value);
});

const cumulativeNotes = ref("");
const loadingNotes = ref(false);
const releaseNotes = computed(() => cumulativeNotes.value || status.value?.releaseNotes?.trim());

watch(
  () => (dialogOpen.value ? status.value?.latestVersion : null),
  async (version, _, onCleanup) => {
    cumulativeNotes.value = "";
    loadingNotes.value = Boolean(version);
    if (!version) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    const notes = await getUpdateReleaseNotes(version).catch(() => null);
    if (!active) return;
    cumulativeNotes.value = notes || "";
    loadingNotes.value = false;
  },
  { immediate: true },
);

function setOpen(value: boolean) {
  if (!value) closeUpdateDialog();
}

const resolving = ref(false);

async function handleDownload() {
  if (resolving.value) return;
  resolving.value = true;
  try {
    await downloadUpdate();
    closeUpdateDialog();
  } finally {
    resolving.value = false;
  }
}
</script>

<template>
  <DialogRoot
    :open="dialogOpen"
    @update:open="setOpen"
  >
    <ModalPortal>
      <DialogOverlay class="dialog-overlay conn-dialog-overlay" />
      <DialogContent class="dialog-content conn-dialog">
        <header class="conn-dialog-header">
          <div
            class="conn-dialog-header-icon"
            aria-hidden="true"
          >
            <PackageOpen
              :size="16"
              stroke-width="1.8"
            />
          </div>
          <div class="flex-1 min-w-0 [overflow-wrap:anywhere]">
            <DialogTitle class="conn-dialog-title">
              {{ t("settings.about.update.dialog.title", { version: status?.latestVersion }) }}
            </DialogTitle>
            <DialogDescription class="conn-dialog-desc">
              {{ releaseTitle }}
              <template v-if="publishedAtText">
                · {{ t("settings.about.update.dialog.publishedAt", { date: publishedAtText }) }}
              </template>
            </DialogDescription>
          </div>
        </header>

        <div class="conn-dialog-body flex flex-col gap-[10px] min-h-0">
          <div class="flex flex-wrap items-center justify-between gap-2 text-base font-medium">
            <span>{{ t("settings.about.update.dialog.notes") }}</span>
            <button
              v-if="status?.releaseUrl"
              type="button"
              class="flex items-center gap-1 text-accent hover:underline"
              @click="openUpdateReleasePage"
            >
              {{ t("settings.about.update.dialog.viewRelease") }}
              <ExternalLink :size="13" />
            </button>
          </div>
          <div class="min-h-[120px] max-h-[46vh] overflow-auto rounded-[6px] bg-[var(--bg-secondary)] px-[16px] py-[14px] text-md leading-[1.7] text-[var(--text-secondary)] select-text">
            <span
              v-if="loadingNotes"
              role="status"
            >
              {{ t("settings.about.update.dialog.loadingNotes") }}
            </span>
            <ReleaseNotes
              v-else-if="releaseNotes"
              :source="releaseNotes"
            />
            <template v-else>
              {{ t("settings.about.update.dialog.noNotes") }}
            </template>
          </div>
        </div>

        <footer class="conn-dialog-footer">
          <button
            type="button"
            class="ui-button-secondary flex items-center gap-[6px]"
            @click="skipUpdateVersion"
          >
            <BellOff
              :size="13"
              stroke-width="1.8"
            />
            {{ t("settings.about.update.dialog.skipVersion") }}
          </button>
          <button
            type="button"
            class="ui-button-secondary"
            @click="closeUpdateDialog"
          >
            {{ t("settings.about.update.dialog.later") }}
          </button>
          <button
            type="button"
            class="ui-button-primary flex items-center gap-[6px]"
            :disabled="resolving"
            @click="handleDownload"
          >
            <Download
              :size="13"
              stroke-width="1.8"
            />
            {{ resolving ? t("settings.about.update.dialog.connecting") : t("settings.about.update.dialog.download") }}
          </button>
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
