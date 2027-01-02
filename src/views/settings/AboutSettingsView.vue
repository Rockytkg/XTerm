<script setup lang="ts">
import { computed, ref, onActivated } from "vue";
import { useI18n } from "vue-i18n";
import { Bug, ExternalLink, GitBranch as Github, Info, RefreshCw } from "@lucide/vue";
import { storeToRefs } from "pinia";
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
import { getAppMetadata, openExternalUrl } from "../../services/appInfo.ts";
import type { AppMetadata } from "../../services/appInfo.ts";
import type { Component } from "vue";
import {
  runManualUpdateCheck,
  runSilentUpdateCheck,
  useUpdateChecker,
} from "../../composables/useUpdateChecker.ts";
import { showToast } from "../../composables/useToasts.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
// 本组件独立渲染，需单独引入该样式。
import "../../styles/settings-tab-switcher.scss";
import UiSwitch from "../../components/UiSwitch.vue";
import { createLogger } from "../../utils/logger.ts";

const logger = createLogger("frontend.settings.about");

const { t } = useI18n();
const { preferences } = storeToRefs(useWorkspaceStore());
const { status: updateStatus } = useUpdateChecker();

const metadata = ref<AppMetadata | null>(null);
const updateError = ref(false);
const checkingUpdates = ref(false);

const channelOptions = computed(() => [
  { label: t("settings.about.updateChannelStable"), value: "stable" },
  { label: t("settings.about.updateChannelDev"), value: "dev" },
]);

// 发布页链接仅在存在 releaseUrl 时展示，其余外链依赖应用元数据。
const linkRows = computed(() => {
  const rows: Array<{
    key: string;
    icon: Component;
    label: string;
    hint?: string;
    action: string;
    url: string;
  }> = [];
  const meta = metadata.value;
  if (meta) {
    rows.push(
      {
        key: "author",
        icon: Github,
        label: t("settings.about.author"),
        hint: meta.author,
        action: "GitHub",
        url: meta.author_url || "",
      },
      {
        key: "license",
        icon: ExternalLink,
        label: t("settings.about.license"),
        hint: meta.license,
        action: t("settings.about.open"),
        url: meta.license_url || "",
      },
    );
  }
  const status = updateStatus.value;
  if (status?.releaseUrl) {
    rows.push({
      key: "release",
      icon: ExternalLink,
      label: t("settings.about.update.release"),
      hint: status.releaseName || `v${status.latestVersion}`,
      action: t("settings.about.open"),
      url: status.releaseUrl,
    });
  }
  if (meta) {
    rows.push(
      {
        key: "repository",
        icon: Github,
        label: t("settings.about.repository"),
        hint: meta.repository_url,
        action: t("settings.about.open"),
        url: meta.repository_url || "",
      },
      {
        key: "feedback",
        icon: Bug,
        label: t("settings.about.feedback"),
        hint: meta.issues_url,
        action: t("settings.about.feedbackAction"),
        url: meta.issues_url || "",
      },
    );
  }
  return rows;
});

onActivated(async () => {
  if (metadata.value) return;
  try {
    metadata.value = await getAppMetadata();
  } catch (error) {
    // 元数据是编译期常量，取不到说明 IPC 异常：记录日志，外链行不渲染即可
    logger.error("metadata.load.failed", error);
  }
});

const updateStatusText = computed(() => {
  if (checkingUpdates.value) return t("settings.about.update.checking");
  if (updateError.value) return t("settings.about.update.failed");
  if (!updateStatus.value) return t("settings.about.update.idle");
  if (updateStatus.value.updateAvailable) {
    return t("settings.about.update.available", { version: updateStatus.value.latestVersion });
  }
  return t("settings.about.update.current");
});

let checkSequence = 0;

async function checkUpdates(manual: boolean) {
  const sequence = ++checkSequence;
  checkingUpdates.value = true;
  updateError.value = false;
  try {
    // 手动检测命中更新时由全局模态框承接提示，无需再弹 toast
    const status = manual ? await runManualUpdateCheck() : await runSilentUpdateCheck();
    if (sequence === checkSequence && manual && status && !status.updateAvailable) {
      showToast({ type: "success", title: t("settings.about.update.current") });
    }
  } catch (error) {
    if (sequence !== checkSequence) return;
    logger.error("updates.check.failed", error);
    updateError.value = true;
    if (manual) showToast({ type: "error", title: t("settings.about.update.failed") });
  } finally {
    if (sequence === checkSequence) checkingUpdates.value = false;
  }
}

function handleChannelChange(value: unknown) {
  // single 模式下重复点击已选项会发出 undefined（取消选择），通道必须始终有值
  if (typeof value !== "string" || !value) return;
  preferences.value.updateChannel = value;
  void checkUpdates(false);
}
</script>

<template>
  <section class="settings-section">
    <div class="settings-section-header">
      <Info
        :size="16"
        stroke-width="1.8"
        class="text-accent"
      />
      <div>
        <h3 class="settings-section-title">
          {{ t("settings.about.title") }}
        </h3>
        <p class="settings-section-desc">
          {{ t("settings.about.description") }}
        </p>
      </div>
    </div>
    <div class="settings-fields">
      <div class="settings-toggle">
        <div>
          <span class="settings-label">{{ t("settings.about.updateNotifications") }}</span>
          <span class="settings-hint">{{ t("settings.about.updateNotificationsHint") }}</span>
        </div>
        <UiSwitch v-model="preferences.updateNotificationsEnabled" />
      </div>
      <div class="settings-toggle">
        <div>
          <span class="settings-label">{{ t("settings.about.updateChannel") }}</span>
          <span class="settings-hint">{{ t("settings.about.updateChannelHint") }}</span>
        </div>
        <ToggleGroupRoot
          :model-value="preferences.updateChannel"
          type="single"
          class="settings-tab-switcher"
          @update:model-value="handleChannelChange"
        >
          <ToggleGroupItem
            v-for="o in channelOptions"
            :key="o.value"
            :value="o.value"
            class="settings-tab-option"
          >
            {{ o.label }}
          </ToggleGroupItem>
        </ToggleGroupRoot>
      </div>
      <div class="settings-toggle">
        <div>
          <span class="settings-label">{{ t("settings.about.version") }}</span>
          <span class="settings-hint">
            <span>v{{ metadata?.version || "…" }}</span>
            <span class="settings-inline-divider">/</span>
            <span>{{ updateStatusText }}</span>
          </span>
        </div>
        <button
          type="button"
          class="ui-button-secondary flex items-center gap-[6px] text-base"
          :disabled="checkingUpdates"
          @click="checkUpdates(true)"
        >
          <RefreshCw
            :size="13"
            stroke-width="1.8"
            :class="{ 'animate-spin': checkingUpdates }"
          />
          {{ t("settings.about.update.action") }}
        </button>
      </div>
      <div
        v-for="row in linkRows"
        :key="row.key"
        class="settings-toggle"
      >
        <div>
          <span class="settings-label">{{ row.label }}</span>
          <span class="settings-hint">{{ row.hint }}</span>
        </div>
        <button
          type="button"
          class="ui-button-secondary flex items-center gap-[6px] text-base"
          @click="openExternalUrl(row.url)"
        >
          <component
            :is="row.icon"
            :size="13"
            stroke-width="1.8"
          />
          {{ row.action }}
        </button>
      </div>
    </div>
  </section>
</template>
