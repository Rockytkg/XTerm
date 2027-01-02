import { ref } from "vue";
import {
  getProxyConfig,
  getProxyStats,
  setProxyBindIp,
  startProxy,
  stopProxy,
  updateProxyPort,
} from "../services/proxy.ts";
import type { ProxyConfig, ProxyStats } from "../services/proxy.ts";
import { observeProxyStats } from "../events/proxyEventBus.ts";
import { createLogger } from "../utils/logger.ts";
import { createConfigMutator } from "./configMutationRunner.ts";

const logger = createLogger("frontend.workspace.proxy");

export type { ProxyConfig, ProxyStats } from "../services/proxy.ts";

/**
 * 代理模块：自持响应式配置与统计状态，管理代理控制。
 * 保持普通模块而非独立 Pinia store，使迁移可增量进行且不改变 workspaceStore 的接口面。
 */
export function createWorkspaceProxyModule() {
  const proxyConfig = ref<ProxyConfig>({ bindIp: "0.0.0.0", port: 3128, running: false });
  const proxyStats = ref<ProxyStats>({
    uploadBytesTotal: 0,
    downloadBytesTotal: 0,
    uploadBytesPerSec: 0,
    downloadBytesPerSec: 0,
  });

  const { beginExternalUpdate, currentRevision, isStale, mutate } = createConfigMutator({
    applyConfig: applyProxyConfig,
    reconcile: reconcileProxy,
    scope: "proxy",
  });

  async function reconcileProxy() {
    const [config, stats] = await Promise.all([getProxyConfig(), getProxyStats()]);
    applyProxyConfig(config);
    applyProxyStats(stats);
  }

  async function hydrateProxy() {
    logger.debug("proxy.hydrate.start");
    const revision = currentRevision();
    try {
      const [config, stats] = await Promise.all([getProxyConfig(), getProxyStats()]);
      if (isStale(revision)) return;
      applyProxyConfig(config);
      applyProxyStats(stats);
      logger.info("proxy.hydrate.success", {
        running: proxyConfig.value.running,
        port: proxyConfig.value.port,
        bindIp: proxyConfig.value.bindIp,
      });
    } catch (error) {
      logger.error("proxy.hydrate.failed", error);
      throw error;
    }
  }

  function applyProxyConfig(config: Partial<ProxyConfig> | null | undefined): ProxyConfig {
    const current = proxyConfig.value;
    const next: ProxyConfig = {
      bindIp: config?.bindIp || current.bindIp,
      port: config?.port ?? current.port,
      running: config?.running === true,
    };
    if (
      next.bindIp === current.bindIp &&
      next.port === current.port &&
      next.running === current.running
    ) {
      return current;
    }
    proxyConfig.value = next;
    return next;
  }

  function applyProxyStats(stats: Partial<ProxyStats> | null | undefined): ProxyStats {
    const current = proxyStats.value;
    const next: ProxyStats = {
      uploadBytesTotal: Number(stats?.uploadBytesTotal) || 0,
      downloadBytesTotal: Number(stats?.downloadBytesTotal) || 0,
      uploadBytesPerSec: Number(stats?.uploadBytesPerSec) || 0,
      downloadBytesPerSec: Number(stats?.downloadBytesPerSec) || 0,
    };
    if (
      next.uploadBytesTotal === current.uploadBytesTotal &&
      next.downloadBytesTotal === current.downloadBytesTotal &&
      next.uploadBytesPerSec === current.uploadBytesPerSec &&
      next.downloadBytesPerSec === current.downloadBytesPerSec
    ) {
      return current;
    }
    proxyStats.value = next;
    return next;
  }

  function startProxyServer(
    port: number = proxyConfig.value.port,
    bindIp: string = proxyConfig.value.bindIp,
  ) {
    return mutate(() => startProxy(port, bindIp));
  }

  function stopProxyServer() {
    return mutate(() => stopProxy());
  }

  function updateProxyServerPort(port: number) {
    return mutate(() => updateProxyPort(port));
  }

  function updateProxyServerBindIp(bindIp: string) {
    return mutate(() => setProxyBindIp(bindIp));
  }

  async function startObserving(): Promise<() => void> {
    return observeProxyStats((payload) => {
      if (!payload || !beginExternalUpdate()) return;
      applyProxyStats(payload);
      applyProxyConfig(payload);
    });
  }

  return {
    proxyConfig,
    proxyStats,
    hydrateProxy,
    startObserving,
    startProxyServer,
    stopProxyServer,
    updateProxyServerBindIp,
    updateProxyServerPort,
  };
}
