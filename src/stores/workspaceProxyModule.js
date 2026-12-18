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

const logger = createLogger("frontend.workspace.proxy");

/**
 * Extracted proxy module — manages proxy config, stats, and control.
 * Kept as a plain module (not a separate Pinia store) so migration is
 * incremental and the workspaceStore API surface doesn't change.
 */
export function createWorkspaceProxyModule({ proxyConfig, proxyStats }) {
  let configRevision = 0;
  let mutationChain = Promise.resolve();
  let pendingMutations = 0;

  async function hydrateProxy() {
    logger.debug("proxy.hydrate.start");
    const revision = configRevision;
    try {
      const [config, stats] = await Promise.all([
        getProxyConfig(),
        getProxyStats(),
      ]);
      if (revision !== configRevision || pendingMutations > 0) return;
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
    proxyStats.value = {
      ...proxyStats.value,
      bindIp: config.bindIp,
      port: config.port,
      running: config.running === true,
    };
    return proxyConfig.value;
  }

  function applyProxyStats(stats) {
    proxyStats.value = stats;
    return stats;
  }

  function mutateProxy(operation) {
    configRevision += 1;
    pendingMutations += 1;
    const run = async () => {
      try {
        return applyProxyConfig(await operation());
      } catch (error) {
        try {
          const [config, stats] = await Promise.all([getProxyConfig(), getProxyStats()]);
          applyProxyConfig(config);
          applyProxyStats(stats);
        } catch (refreshError) {
          logger.error("proxy.reconcile.failed", refreshError);
        }
        throw error;
      } finally {
        pendingMutations -= 1;
      }
    };
    const result = mutationChain.then(run, run);
    mutationChain = result.catch(() => undefined);
    return result;
  }

  function startProxyServer(port = proxyConfig.value.port, bindIp = proxyConfig.value.bindIp) {
    return mutateProxy(() => startProxy(port, bindIp));
  }

  function stopProxyServer() {
    return mutateProxy(stopProxy);
  }

  function updateProxyServerPort(port) {
    return mutateProxy(() => updateProxyPort(port));
  }

  function updateProxyServerBindIp(bindIp) {
    return mutateProxy(() => setProxyBindIp(bindIp));
  }

  async function startObserving() {
    return observeProxyStats((payload) => {
      if (!payload) return;
      if (pendingMutations > 0) return;
      configRevision += 1;
      applyProxyStats(payload);
      applyProxyConfig(payload);
    });
  }

  return {
    applyProxyConfig,
    applyProxyStats,
    hydrateProxy,
    startObserving,
    startProxyServer,
    stopProxyServer,
    updateProxyServerBindIp,
    updateProxyServerPort,
  };
}
