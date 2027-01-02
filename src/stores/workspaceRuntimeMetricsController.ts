import { onScopeDispose, watch } from "vue";
import { stopSshRuntimeMetrics, startSshRuntimeMetrics } from "../services/terminalSessions.ts";
import { isConnectionNotActiveError } from "../services/ipc/errors.ts";
import { createLogger } from "../utils/logger.ts";
import { connectionCan } from "../utils/connectionCapabilities.ts";

const logger = createLogger("frontend.workspace.runtime_metrics");
const METRICS_START_SETTLE_MS = 250;

type MetricsEntry = {
  connectionId: string;
  sessionId: string;
  cancelled: boolean;
  started: boolean;
};

type ActiveMetricsConnection = {
  connectionId?: string;
  sessionId?: string;
  capabilities?: Record<string, boolean | undefined> | null;
};

export function createWorkspaceRuntimeMetricsController({
  activeConnection,
  activeConnectionInfo,
  getActiveBackendChannel,
  getActiveSession,
}: {
  activeConnection: { readonly value: string };
  activeConnectionInfo: { readonly value: ActiveMetricsConnection | null };
  getActiveBackendChannel?: () => number | null;
  getActiveSession: () => string;
}) {
  let activeMetricsSession: MetricsEntry | null = null;
  let pendingStartEntry: MetricsEntry | null = null;
  let pendingStartTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  // start/stop IPC 必须按发出顺序串行执行：否则 start 未返回就发 stop、再切回发新 start
  // 时，慢 IPC 后到会留下无人跟踪的后端采集任务。队列任务吞掉自身异常，不阻塞后续任务。
  let lifecycleChain: Promise<unknown> = Promise.resolve();

  function enqueueLifecycle(task: () => Promise<unknown>): Promise<unknown> {
    const next = lifecycleChain.then(task, task);
    lifecycleChain = next.catch((error: unknown) => {
      logger.error("runtime_metrics.lifecycle.failed", error);
    });
    return lifecycleChain;
  }

  function stopRuntimeMetricsSession(
    connectionId: string,
    sessionId: string,
    shouldStop: () => boolean = () => true,
  ): Promise<unknown> {
    if (!connectionId || !sessionId) return Promise.resolve(false);
    return enqueueLifecycle(async () => {
      // shouldStop 在链上执行时才求值：若此前的 start 已失败或取消，不空发 stop。
      if (!shouldStop()) return false;
      try {
        await stopSshRuntimeMetrics(connectionId, sessionId);
        return true;
      } catch (error) {
        // 连接不存在时后端幂等成功；其余非活跃会话竞态按 code 静默容错。
        if (!isConnectionNotActiveError(error)) {
          logger.error("runtime_metrics.stop.failed", error);
        }
        return false;
      }
    });
  }

  function forgetRuntimeMetricsSession(connectionId: string, sessionId: string): void {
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

  function clearPendingStart(): void {
    if (pendingStartTimer !== undefined) clearTimeout(pendingStartTimer);
    pendingStartTimer = undefined;
    if (pendingStartEntry) pendingStartEntry.cancelled = true;
    pendingStartEntry = null;
  }

  function stopActiveMetricsSession({
    backendOwnsCleanup = false,
  }: { backendOwnsCleanup?: boolean } = {}) {
    clearPendingStart();
    const entry = activeMetricsSession;
    if (!entry) return;
    activeMetricsSession = null;
    entry.cancelled = true;
    if (backendOwnsCleanup) return;
    void stopRuntimeMetricsSession(entry.connectionId, entry.sessionId, () => entry.started);
  }

  function syncActiveMetricsSession(): void {
    const connection = activeConnectionInfo.value;
    const sessionId = getActiveSession();
    const activeChannelId = getActiveBackendChannel?.();
    const shouldMonitor = connectionCan(connection, "metrics") && !!sessionId && !!activeChannelId;

    if (
      shouldMonitor &&
      connection &&
      activeMetricsSession?.connectionId === connection.connectionId &&
      activeMetricsSession?.sessionId === sessionId
    ) {
      return;
    }

    stopActiveMetricsSession();
    if (!shouldMonitor || !connection) {
      clearPendingStart();
      return;
    }

    const entry: MetricsEntry = {
      connectionId: connection.connectionId || "",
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
  });

  return {
    forgetRuntimeMetricsSession,
  };
}
