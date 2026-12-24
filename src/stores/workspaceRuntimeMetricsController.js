import { onScopeDispose, watch } from "vue";
import { stopSshRuntimeMetrics, startSshRuntimeMetrics } from "../services/terminalSessions";
import { formatConnectionError } from "./workspaceUtils";
import { createLogger } from "../utils/logger";
import { connectionCan } from "../utils/connectionCapabilities";

const logger = createLogger("frontend.workspace.runtime_metrics");

const MAX_PENDING_STOPS = 32;

export function createWorkspaceRuntimeMetricsController({
  activeConnection,
  activeConnectionInfo,
  getActiveBackendChannel,
  getActiveSession,
}) {
  let activeMetricsSession = null;
  let pendingStartEntry = null;
  let pendingStartTimer = undefined;
  // start/stop IPC 必须按发出顺序串行执行：否则 start 未返回就发 stop、再切回发新 start
  // 时，慢 IPC 后到会留下无人跟踪的后端采集任务。队列任务吞掉自身异常，不阻塞后续任务。
  let lifecycleChain = Promise.resolve();
  const pendingStops = new Map();
  const METRICS_START_SETTLE_MS = 250;

  function enqueueLifecycle(task) {
    const next = lifecycleChain.then(task, task);
    lifecycleChain = next.catch((error) => {
      logger.error("runtime_metrics.lifecycle.failed", error);
    });
    return next;
  }

  function metricsStopKey(connectionId, sessionId) {
    return `${connectionId}:${sessionId}`;
  }

  function isExpectedMetricsStopError(error) {
    const normalized = formatConnectionError(error);
    const code = String(normalized?.code || "").toUpperCase();
    const detail = String(normalized?.detail || normalized?.message || "");
    return code === "INVALID_REQUEST" && detail.includes("connection is not active");
  }

  function stopRuntimeMetricsSession(
    connectionId,
    sessionId,
    failureMessage = "runtime_metrics.stop.failed",
  ) {
    if (!connectionId || !sessionId) {
      return Promise.resolve(false);
    }
    const key = metricsStopKey(connectionId, sessionId);
    const pending = pendingStops.get(key);
    if (pending) return pending;
    // Guard against unbounded Map growth during rapid session switches
    if (pendingStops.size >= MAX_PENDING_STOPS) {
      const oldest = pendingStops.keys().next().value;
      pendingStops.delete(oldest);
    }

    const stopPromise = stopSshRuntimeMetrics(connectionId, sessionId)
      .then(() => true)
      .catch((error) => {
        if (isExpectedMetricsStopError(error)) {
          logger.debug("runtime_metrics.stop.ignored", {
            connectionId,
            sessionId,
            reason: formatConnectionError(error).detail || "connection is not active",
          });
          return false;
        }
        logger.error(failureMessage, error);
        return false;
      })
      .finally(() => {
        if (pendingStops.get(key) === stopPromise) pendingStops.delete(key);
      });

    pendingStops.set(key, stopPromise);
    return stopPromise;
  }

  function forgetRuntimeMetricsSession(connectionId, sessionId) {
    // 会话正在关闭，后端随会话销毁回收采集：本地只作废在途/待触发的启动，不再补发 stop。
    if (
      pendingStartEntry?.connectionId === connectionId &&
      pendingStartEntry?.sessionId === sessionId
    ) {
      clearPendingStart();
    }
    if (
      activeMetricsSession?.connectionId === connectionId &&
      activeMetricsSession?.sessionId === sessionId
    ) {
      activeMetricsSession.cancelled = true;
      activeMetricsSession = null;
    }
  }

  function clearPendingStart() {
    clearTimeout(pendingStartTimer);
    pendingStartTimer = undefined;
    if (pendingStartEntry) pendingStartEntry.cancelled = true;
    pendingStartEntry = null;
  }

  function stopActiveMetricsSession({ backendOwnsCleanup = false } = {}) {
    clearPendingStart();
    const entry = activeMetricsSession;
    if (!entry) return;
    activeMetricsSession = null;
    entry.cancelled = true;
    if (backendOwnsCleanup) return;
    enqueueLifecycle(async () => {
      // 排队期间 start 尚未执行或已失败时 entry.started 为 false，无需空发一次 stop。
      if (entry.started) {
        await stopRuntimeMetricsSession(entry.connectionId, entry.sessionId);
      }
    });
  }

  function syncActiveMetricsSession() {
    const connection = activeConnectionInfo.value;
    const sessionId = getActiveSession();
    const activeChannelId = getActiveBackendChannel?.();
    const shouldMonitor = connectionCan(connection, "metrics") && !!sessionId && !!activeChannelId;

    if (
      shouldMonitor &&
      activeMetricsSession?.connectionId === connection.connectionId &&
      activeMetricsSession?.sessionId === sessionId
    ) {
      return;
    }

    stopActiveMetricsSession();
    if (!shouldMonitor) {
      clearPendingStart();
      return;
    }

    const entry = {
      connectionId: connection.connectionId,
      sessionId,
      cancelled: false,
      started: false,
    };
    pendingStartEntry = entry;
    pendingStartTimer = setTimeout(() => {
      pendingStartTimer = undefined;
      pendingStartEntry = null;
      if (
        entry.cancelled ||
        activeConnectionInfo.value?.sessionId !== connection.sessionId ||
        getActiveSession() !== sessionId ||
        !getActiveBackendChannel?.()
      ) {
        return;
      }
      activeMetricsSession = entry;
      enqueueLifecycle(async () => {
        if (entry.cancelled || activeMetricsSession !== entry) return;
        try {
          await startSshRuntimeMetrics(entry.connectionId, entry.sessionId);
          entry.started = true;
        } catch (error) {
          logger.error("runtime_metrics.start.failed", error);
          if (activeMetricsSession === entry) activeMetricsSession = null;
        }
      });
    }, METRICS_START_SETTLE_MS);
  }

  watch(
    [
      () => activeConnection.value,
      () => getActiveSession(),
      () => getActiveBackendChannel?.(),
      () => connectionCan(activeConnectionInfo.value, "metrics"),
    ],
    syncActiveMetricsSession,
  );

  onScopeDispose(() => {
    stopActiveMetricsSession();
    pendingStops.clear();
  });

  return {
    forgetRuntimeMetricsSession,
  };
}
