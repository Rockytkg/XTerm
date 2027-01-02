<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
import { Shield, ArrowDown, ArrowUp, Activity } from "@lucide/vue";
import NetworkInterfaceField from "./NetworkInterfaceField.vue";
import ServiceHeader from "./ServiceHeader.vue";
import { serviceEndpoint } from "./serviceEndpoint.ts";
import { useToasts } from "../../composables/useToasts.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import { createLogger } from "../../utils/logger.ts";
import { formatBytes, formatRate } from "../../utils/formatBytes.ts";

const { t } = useI18n();
const logger = createLogger("frontend.workspace.proxy");
const workspace = useWorkspaceStore();
const { proxyConfig, proxyStats } = storeToRefs(workspace);
const { showToast } = useToasts();

const busy = ref(false);
const endpoint = computed(() => serviceEndpoint(proxyConfig.value));

const totalTraffic = computed(
  () =>
    (Number(proxyStats.value?.uploadBytesTotal) || 0) +
    (Number(proxyStats.value?.downloadBytesTotal) || 0),
);
const downloadRateLabel = computed(() => formatRate(proxyStats.value?.downloadBytesPerSec || 0));
const uploadRateLabel = computed(() => formatRate(proxyStats.value?.uploadBytesPerSec || 0));
const totalTrafficLabel = computed(() => formatBytes(totalTraffic.value));

async function togglePower(enabled: boolean): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    if (enabled) {
      await workspace.startProxyServer(proxyConfig.value.port, proxyConfig.value.bindIp);
      showToast({
        type: "success",
        title: t("notifications.proxyStarted"),
        message: endpoint.value,
      });
    } else {
      await workspace.stopProxyServer();
      showToast({
        type: "success",
        title: t("notifications.proxyStopped"),
      });
    }
  } catch (error) {
    logger.error("proxy.toggle.failed", error);
    showToast({
      type: "error",
      title: enabled ? t("notifications.proxyStartFailed") : t("notifications.proxyStopFailed"),
      message: String(error),
    });
  } finally {
    busy.value = false;
  }
}

async function updateBindIp(bindIp: string): Promise<void> {
  if (!bindIp || bindIp === proxyConfig.value.bindIp || busy.value) return;
  busy.value = true;
  try {
    await workspace.updateProxyServerBindIp(bindIp);
    showToast({
      type: "success",
      title: t("notifications.proxyBindIpUpdated"),
      message: bindIp,
    });
  } catch (error) {
    logger.error("proxy.bind_ip.update.failed", error);
    showToast({
      type: "error",
      title: t("notifications.proxyBindIpUpdateFailed"),
      message: String(error),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="workspace-sidebar-pane service-pane">
    <ServiceHeader
      service="proxy"
      :running="proxyConfig.running"
      :busy="busy"
      :endpoint="endpoint"
      @toggle="togglePower"
    >
      <Shield :size="18" />
    </ServiceHeader>
    <div class="workspace-sidebar-pref-list">
      <NetworkInterfaceField
        :bind-ip="proxyConfig.bindIp"
        :disabled="busy"
        @update:bind-ip="updateBindIp"
      />
    </div>
    <dl class="workspace-sidebar-pref-list proxy-traffic">
      <div class="workspace-sidebar-pref-row">
        <dt><ArrowDown :size="15" />{{ t("sidebar.proxy.stats.downloadRate") }}</dt>
        <dd>{{ downloadRateLabel }}</dd>
      </div>
      <div class="workspace-sidebar-pref-row">
        <dt><ArrowUp :size="15" />{{ t("sidebar.proxy.stats.uploadRate") }}</dt>
        <dd>{{ uploadRateLabel }}</dd>
      </div>
      <div class="workspace-sidebar-pref-row">
        <dt><Activity :size="15" />{{ t("sidebar.proxy.stats.bytes") }}</dt>
        <dd>{{ totalTrafficLabel }}</dd>
      </div>
    </dl>
  </div>
</template>
