import {
  getProxyConfig,
  getProxyStats,
  setProxyBindIp,
  startProxy,
  stopProxy,
  updateProxyPort,
} from "../services/proxy";
import { observeProxyStats } from "../events/proxyEventBus";
import { createLogger } from "../utils/logger";
import { createConfigMutator } from "./configMutationRunner";

const logger = createLogger("frontend.workspace.proxy");

/**
 * 代理模块：管理代理配置、统计与控制。
 * 保持普通模块而非独立 Pinia store，使迁移可增量进行且不改变 workspaceStore 的接口面。
 */
export function createWorkspaceProxyModule({ proxyConfig, proxyStats }) {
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

  function applyProxyConfig(config) {
    proxyConfig.value = {
      bindIp: config.bindIp,
      port: config.port,
      running: config.running === true,
    };
    return proxyConfig.value;
  }

  function applyProxyStats(stats) {
    proxyStats.value = {
      uploadBytesTotal: Number(stats?.uploadBytesTotal) || 0,
      downloadBytesTotal: Number(stats?.downloadBytesTotal) || 0,
      uploadBytesPerSec: Number(stats?.uploadBytesPerSec) || 0,
      downloadBytesPerSec: Number(stats?.downloadBytesPerSec) || 0,
    };
    return proxyStats.value;
  }

  function startProxyServer(port = proxyConfig.value.port, bindIp = proxyConfig.value.bindIp) {
    return mutate(() => startProxy(port, bindIp));
  }

  function stopProxyServer() {
    return mutate(stopProxy);
  }

  function updateProxyServerPort(port) {
    return mutate(() => updateProxyPort(port));
  }

  function updateProxyServerBindIp(bindIp) {
    return mutate(() => setProxyBindIp(bindIp));
  }

  async function startObserving() {
    return observeProxyStats((payload) => {
      if (!payload || !beginExternalUpdate()) return;
      applyProxyStats(payload);
      applyProxyConfig(payload);
    });
  }

  return {
    hydrateProxy,
    startObserving,
    startProxyServer,
    stopProxyServer,
    updateProxyServerBindIp,
    updateProxyServerPort,
  };
}
