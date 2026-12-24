import { TERMINAL_EVENTS, observeTerminalEvent } from "../events/terminalEventBus";
import { createLogger, isLogLevelEnabled } from "../utils/logger";
import { toFiniteOrNull } from "./workspaceUtils";
import { CONNECTION_EVENT, connectionEventForSessionStatus } from "./connectionStateMachine";

const logger = createLogger("frontend.workspace.events");

export function startWorkspaceEventListeners({
  dispatchConnectionEvent,
  hostKeyPromptController,
  onBackendSessionEnded,
  sessionRegistry,
}) {
  let running = false;
  let generation = 0;
  let unlistenFns = [];

  function safeUnlisten(unlisten) {
    try {
      unlisten?.();
    } catch (error) {
      logger.error("workspaceEvents: failed to unsubscribe:", error);
    }
  }

  function disposeAll(list) {
    for (let index = list.length - 1; index >= 0; index -= 1) safeUnlisten(list[index]);
    list.length = 0;
  }

  function sessionAcceptsRuntimeUpdates(sessionId) {
    return !["closed", "failed"].includes(sessionRegistry.getConnectionState(sessionId).status);
  }

  function stop() {
    logger.info("listeners.stop", {
      listenerCount: unlistenFns.length,
    });
    generation += 1;
    running = false;
    const list = unlistenFns;
    unlistenFns = [];
    disposeAll(list);
  }

  async function start() {
    if (running) return;
    running = true;
    const gen = ++generation;
    const localUnlisteners = [];
    // 每轮启动持有独立的退订列表：旧轮次失败或 stop→start 重叠时只清理自己，
    // 不会误删新一轮已注册的监听；过期轮次拿到的 unlisten 立即释放。
    const trackUnlisten = (unlisten) => {
      if (gen !== generation || !running) safeUnlisten(unlisten);
      else localUnlisteners.push(unlisten);
    };
    logger.info("listeners.start");

    try {
      const results = await Promise.allSettled([
        observeTerminalEvent(TERMINAL_EVENTS.CONNECTION_HOST_KEY_CHALLENGE, (payload) => {
          if (!payload?.connectionId) return;
          const frontendSessionId = sessionRegistry.getFrontendSessionIdForOpenRequest(
            payload.sessionId,
          );
          if (!frontendSessionId) return;
          logger.warn("connection.host_key_challenge", {
            connectionId: payload.connectionId,
            host: payload.host,
            port: payload.port,
            algorithm: payload.algorithm,
          });
          const accepted = hostKeyPromptController.setPrompt({
            ...payload,
            attemptToken: sessionRegistry.getAttemptToken(frontendSessionId),
            connectionId: payload.connectionId,
            openRequestId: payload.sessionId,
            sessionId: frontendSessionId,
          });
          if (!accepted) return;
          dispatchConnectionEvent(frontendSessionId, {
            type: CONNECTION_EVENT.HOST_KEY_CHALLENGE,
          });
        }),
        observeTerminalEvent(TERMINAL_EVENTS.SESSION_STATUS_CHANGED, (payload) => {
          if (!payload?.sessionId) return;
          const sessionId = payload.sessionId;
          const connectionId = payload.connectionId || sessionRegistry.getConnectionId(sessionId);
          if (!connectionId) return;
          const nextStatus = payload.state || "pending";
          const detail = payload.detail || "";
          // 关闭事件可能含终端正文，只记录生命周期元数据。
          if (isLogLevelEnabled("info")) {
            logger.info("session.status.changed", {
              connectionId,
              sessionId,
              nextStatus,
            });
          }
          const event = connectionEventForSessionStatus(nextStatus, detail);
          if (event?.payload && payload.finalOutput) {
            event.payload.finalOutput = { ...payload.finalOutput, sessionId };
          }
          const result = event
            ? sessionRegistry.dispatchBackendConnectionEvent(sessionId, connectionId, event)
            : { routing: "ignored" };
          if (result.ended && result.frontendSessionId) {
            onBackendSessionEnded?.(result.frontendSessionId, sessionId);
          }
          logger.debug("session.status.routed", {
            connectionId,
            sessionId,
            routing: result.routing,
          });
        }),
        observeTerminalEvent(TERMINAL_EVENTS.SESSION_WORKING_DIRECTORY, (payload) => {
          if (!payload?.sessionId || !payload.path) return;
          const frontendSessionId = sessionRegistry.getFrontendSessionId(payload.sessionId);
          if (!frontendSessionId || !sessionAcceptsRuntimeUpdates(frontendSessionId)) return;
          sessionRegistry.setSessionWorkingDirectory(frontendSessionId, payload.path);
        }),
        observeTerminalEvent(TERMINAL_EVENTS.METRICS_REPORT, (payload) => {
          const sessionId = payload?.sessionId;
          if (!payload?.connectionId || !sessionId) return;
          const frontendSessionId = sessionRegistry.getFrontendSessionId(sessionId);
          if (!frontendSessionId) return;
          if (sessionRegistry.getConnectionId(frontendSessionId) !== payload.connectionId) return;
          if (!sessionAcceptsRuntimeUpdates(frontendSessionId)) return;
          const previousMetrics = sessionRegistry.getRuntimeMetrics(frontendSessionId) ?? {};
          const keepFinite = (next, previous) => {
            const value = toFiniteOrNull(next);
            return value ?? previous ?? null;
          };
          const metrics = payload.unavailable
            ? {
                unavailable: true,
                latencyMs: null,
                sampleTimestampMs: toFiniteOrNull(payload.sampleTimestampMs),
              }
            : {
                ...previousMetrics,
                unavailable: false,
                cpuReady: payload.cpuReady ?? true,
                cpuPercent: toFiniteOrNull(payload.cpuPercent),
                cpuUserPercent: toFiniteOrNull(payload.cpuUserPercent),
                cpuSystemPercent: toFiniteOrNull(payload.cpuSystemPercent),
                cpuIowaitPercent: toFiniteOrNull(payload.cpuIowaitPercent),
                cpuStealPercent: toFiniteOrNull(payload.cpuStealPercent),
                memoryPercent: toFiniteOrNull(payload.memoryPercent),
                diskPercent: toFiniteOrNull(payload.diskPercent),
                loadAverage: payload.loadAverage ?? "—",
                latencyMs: toFiniteOrNull(payload.latencyMs),
                memoryTotal: toFiniteOrNull(payload.memoryTotal),
                memoryUsed: toFiniteOrNull(payload.memoryUsed),
                memoryAvailable: toFiniteOrNull(payload.memoryAvailable),
                swapTotal: toFiniteOrNull(payload.swapTotal),
                swapUsed: toFiniteOrNull(payload.swapUsed),
                swapPercent: toFiniteOrNull(payload.swapPercent),
                diskTotal: toFiniteOrNull(payload.diskTotal),
                diskUsed: toFiniteOrNull(payload.diskUsed),
                diskAvailable: toFiniteOrNull(payload.diskAvailable),
                diskInodePercent: keepFinite(
                  payload.diskInodePercent,
                  previousMetrics.diskInodePercent,
                ),
                networkRxRate: toFiniteOrNull(payload.networkRxRate),
                networkTxRate: toFiniteOrNull(payload.networkTxRate),
                diskReadRate: toFiniteOrNull(payload.diskReadRate),
                diskWriteRate: toFiniteOrNull(payload.diskWriteRate),
                processCount: keepFinite(payload.processCount, previousMetrics.processCount),
                threadCount: keepFinite(payload.threadCount, previousMetrics.threadCount),
                uptimeSeconds: toFiniteOrNull(payload.uptimeSeconds),
                sampleTimestampMs: toFiniteOrNull(payload.sampleTimestampMs) ?? Date.now(),
              };
          sessionRegistry.setRuntimeMetrics(frontendSessionId, metrics);
        }),
      ]);
      for (const result of results) {
        if (result.status === "fulfilled") trackUnlisten(result.value);
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (gen !== generation || !running) {
        disposeAll(localUnlisteners);
        return;
      }
      unlistenFns = localUnlisteners;
    } catch (error) {
      disposeAll(localUnlisteners);
      if (gen === generation) {
        running = false;
        logger.error("listeners.start.failed", error);
      }
      throw error;
    }
  }

  return { start, stop };
}
