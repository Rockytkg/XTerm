import { ref } from "vue";
import {
  getProxyConfig,
  getProxyStats,
  setProxyBindIp,
  startProxy,
  stopProxy,
  updateProxyPort,
} from "../services/proxy.ts";
import { observeProxyStats } from "../events/proxyEventBus.ts";
import { createLogger } from "../utils/logger.ts";
import { createConfigMutator } from "./configMutationRunner.ts";

const logger = createLogger("frontend.workspace.proxy");

export type ProxyConfig = {
  bindIp: string;
  port: number;
  running: boolean;
};

export type ProxyStats = {
  uploadBytesTotal: number;
  downloadBytesTotal: number;
  uploadBytesPerSec: number;
  downloadBytesPerSec: number;
};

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
    proxyConfig.value = {
      bindIp: config?.bindIp || proxyConfig.value.bindIp,
      port: config?.port ?? proxyConfig.value.port,
      running: config?.running === true,
    };
    return proxyConfig.value;
  }

  function applyProxyStats(stats: Partial<ProxyStats> | null | undefined): ProxyStats {
    proxyStats.value = {
      uploadBytesTotal: Number(stats?.uploadBytesTotal) || 0,
      downloadBytesTotal: Number(stats?.downloadBytesTotal) || 0,
      uploadBytesPerSec: Number(stats?.uploadBytesPerSec) || 0,
      downloadBytesPerSec: Number(stats?.downloadBytesPerSec) || 0,
    };
    return proxyStats.value;
  }

  function startProxyServer(
    port: number = proxyConfig.value.port,
    bindIp: string = proxyConfig.value.bindIp,
  ) {
    return mutate(async () => (await startProxy(port, bindIp)) as ProxyConfig);
  }

  function stopProxyServer() {
    return mutate(async () => (await stopProxy()) as ProxyConfig);
  }

  function updateProxyServerPort(port: number) {
    return mutate(async () => (await updateProxyPort(port)) as ProxyConfig);
  }

  function updateProxyServerBindIp(bindIp: string) {
    return mutate(async () => (await setProxyBindIp(bindIp)) as ProxyConfig);
  }

  async function startObserving(): Promise<() => void> {
    return observeProxyStats((payload: Partial<ProxyConfig & ProxyStats> | null | undefined) => {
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
