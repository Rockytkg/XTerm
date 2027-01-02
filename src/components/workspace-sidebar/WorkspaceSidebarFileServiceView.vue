<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
import { Files, FolderOpen, Server, Trash2 } from "@lucide/vue";
import NetworkInterfaceField from "./NetworkInterfaceField.vue";
import ServiceHeader from "./ServiceHeader.vue";
import { serviceEndpoint } from "./serviceEndpoint.ts";
import { useToasts } from "../../composables/useToasts.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import { chooseSharedDirectory } from "../../services/fileService.ts";
import { formatBytes, formatRate } from "../../utils/formatBytes.ts";
import { createLogger } from "../../utils/logger.ts";
import type { FileServiceTransfer } from "../../stores/workspaceFileServiceModule.ts";

const { t } = useI18n();
const logger = createLogger("frontend.workspace.file_service_view");
const workspace = useWorkspaceStore();
const { fileServiceConfig, fileServiceTransfers } = storeToRefs(workspace);
const { showToast } = useToasts();
const busy = ref(false);
const selectedProtocol = ref("tftp");
const endpoint = computed(() => {
  const config = fileServiceConfig.value;
  return config.running || selectedProtocol.value === config.protocol
    ? serviceEndpoint(config)
    : config.bindIp;
});

watch(
  () => fileServiceConfig.value.protocol,
  (protocol) => {
    selectedProtocol.value = protocol || "tftp";
  },
  { immediate: true },
);

const hasHistory = computed(() =>
  fileServiceTransfers.value.some((item) => item.done || item.error),
);

function transferPercent(transfer: Pick<FileServiceTransfer, "total" | "transferred">): number {
  const total = Number(transfer.total) || 0;
  return total > 0 ? Math.min(99, Math.round((Number(transfer.transferred) / total) * 100)) : 0;
}

function transferDirectionLabel(transfer: Pick<FileServiceTransfer, "direction">): string {
  return t(`sidebar.fileService.direction.${transfer.direction === "write" ? "write" : "read"}`);
}

async function runOperation(
  action: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await operation();
  } catch (error) {
    logger.error(`file_service.${action}.failed`, error);
    showToast({
      type: "error",
      title: t("notifications.fileServiceOperationFailed"),
      message: String(error),
    });
  } finally {
    busy.value = false;
  }
}

function toggleService(enabled: boolean): Promise<void> | undefined {
  return runOperation("toggle", async () => {
    if (enabled) await workspace.startFileServiceServer(selectedProtocol.value);
    else await workspace.stopFileServiceServer();
    showToast({
      type: "success",
      title: t(enabled ? "notifications.fileServiceStarted" : "notifications.fileServiceStopped"),
    });
  });
}

function updateBindIp(bindIp: string): Promise<void> | undefined {
  if (!bindIp || bindIp === fileServiceConfig.value.bindIp) return;
  return runOperation("bind_ip.update", () => workspace.updateFileServiceBindIp(bindIp));
}

function browseDirectory() {
  return runOperation("shared_dir.update", async () => {
    const current = fileServiceConfig.value.sharedDir;
    const selected = await chooseSharedDirectory(current, t("sidebar.fileService.chooseDirectory"));
    if (selected && selected !== current) await workspace.updateFileServiceSharedDir(selected);
  });
}
</script>

<template>
  <div class="workspace-sidebar-pane service-pane">
    <ServiceHeader
      service="fileService"
      :running="fileServiceConfig.running"
      :busy="busy"
      :endpoint="endpoint"
      @toggle="toggleService"
    >
      <Server :size="18" />
    </ServiceHeader>
    <div class="workspace-sidebar-pref-list">
      <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
        <span class="workspace-sidebar-pref-label">{{ t("sidebar.fileService.protocol") }}</span>
        <div
          class="file-service-protocols"
          role="radiogroup"
          :aria-label="t('sidebar.fileService.protocol')"
        >
          <label
            v-for="protocol in ['tftp', 'ftp', 'sftp']"
            :key="protocol"
          >
            <input
              v-model="selectedProtocol"
              type="radio"
              name="file-service-protocol"
              :value="protocol"
              :disabled="busy || fileServiceConfig.running"
            >
            <span>{{ protocol.toUpperCase() }}</span>
          </label>
        </div>
        <span
          v-if="fileServiceConfig.running"
          class="workspace-sidebar-pref-hint"
        >{{
          t("sidebar.fileService.protocolHint")
        }}</span>
      </div>

      <NetworkInterfaceField
        :bind-ip="fileServiceConfig.bindIp"
        :disabled="busy"
        @update:bind-ip="updateBindIp"
      />

      <div class="workspace-sidebar-pref-row">
        <div class="workspace-sidebar-pref-text">
          <span class="workspace-sidebar-pref-label">{{
            t("sidebar.fileService.sharedDirectory")
          }}</span>
          <AppTooltip
            overflow-only
            :content="fileServiceConfig.sharedDir || ''"
            side="top"
          >
            <span class="workspace-sidebar-pref-hint file-service-directory-path">
              {{ fileServiceConfig.sharedDir || t("sidebar.fileService.noDirectory") }}
            </span>
          </AppTooltip>
        </div>
        <AppTooltip
          :content="t('sidebar.fileService.chooseDirectory')"
          side="top"
        >
          <button
            type="button"
            class="ui-icon-button shrink-0"
            :aria-label="t('sidebar.fileService.chooseDirectory')"
            :disabled="busy"
            @click="browseDirectory"
          >
            <FolderOpen :size="16" />
          </button>
        </AppTooltip>
      </div>
    </div>

    <section class="file-service-transfers">
      <div class="file-service-transfers-head">
        <div class="workspace-sidebar-pref-label">
          {{ t("sidebar.fileService.transfers") }}
        </div>
        <span
          v-if="fileServiceTransfers.length"
          class="file-service-transfers-count"
        >
          {{ fileServiceTransfers.length }}
        </span>
        <AppTooltip
          v-if="hasHistory"
          :content="t('sidebar.fileService.clearHistory')"
          side="top"
        >
          <button
            type="button"
            class="ui-icon-button"
            :aria-label="t('sidebar.fileService.clearHistory')"
            @click="workspace.clearFileTransfers"
          >
            <Trash2 :size="14" />
          </button>
        </AppTooltip>
      </div>

      <div
        v-if="!fileServiceTransfers.length"
        class="file-service-empty-state"
      >
        <Files
          :size="20"
          stroke-width="1.6"
        />
        <span>{{ t("sidebar.fileService.noTransfersHint") }}</span>
      </div>
      <template v-else>
        <div
          v-for="transfer in fileServiceTransfers"
          :key="transfer.id"
          class="file-service-transfer-row"
          :class="{
            'is-upload': transfer.direction === 'write',
            'is-done': transfer.done,
            'is-error': transfer.error,
          }"
        >
          <div class="file-service-transfer-topline">
            <AppTooltip
              overflow-only
              :content="transfer.name"
              side="top"
            >
              <strong>{{ transfer.name }}</strong>
            </AppTooltip>
            <span
              v-if="transfer.error"
              class="transfer-state"
            >{{
              t("sidebar.fileService.failed")
            }}</span>
            <span
              v-else-if="transfer.done"
              class="transfer-state"
            >{{
              t("sidebar.fileService.completed")
            }}</span>
            <span
              v-else
              class="transfer-state"
            >{{
              transfer.total > 0
                ? transferPercent(transfer) + "%"
                : formatRate(transfer.speedBytesPerSec)
            }}</span>
          </div>
          <span
            v-if="transfer.error"
            class="transfer-error"
          >{{ transfer.error }}</span>
          <div
            v-else-if="!transfer.done && transfer.total > 0"
            class="file-service-transfer-track"
          >
            <span :style="{ width: `${transferPercent(transfer)}%` }" />
          </div>
          <div class="file-service-transfer-meta">
            <span class="file-service-transfer-direction">{{
              transferDirectionLabel(transfer)
            }}</span>
            <AppTooltip
              overflow-only
              :content="transfer.peer || ''"
              side="top"
            >
              <span class="file-service-transfer-peer">{{ transfer.peer || "-" }}</span>
            </AppTooltip>
            <span>{{ formatBytes(transfer.transferred) }}</span>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>
