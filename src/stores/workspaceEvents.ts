import { TERMINAL_EVENTS, observeTerminalEvent } from "../events/terminalEventBus.ts";
import { createDisposerGroup, type DisposerGroup } from "../services/nativeEvents.ts";
import { createLogger, isLogLevelEnabled } from "../utils/logger.ts";
import { CONNECTION_EVENT, connectionEventForSessionStatus } from "./connectionStateMachine.ts";
function toFiniteOrNull(...values: unknown[]): number | null {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const next = Number(value);
    if (Number.isFinite(next)) return next;
  }
  return null;
}

const logger = createLogger("frontend.workspace.events");

interface HostKeyChallengePayload {
  connectionId?: string;
  sessionId?: string;
  host?: string;
  port?: string | number;
  algorithm?: string;
  [key: string]: any;
}

interface SessionStatusChangedPayload {
  sessionId?: string;
  connectionId?: string;
  state?: string;
  detail?: string;
  finalOutput?: Record<string, any> | null;
}

interface SessionWorkingDirectoryPayload {
  sessionId?: string;
  path?: string;
}

interface MetricsReportPayload {
  connectionId?: string;
  sessionId?: string;
  unavailable?: boolean;
  sampleTimestampMs?: unknown;
  cpuReady?: boolean;
  cpuPercent?: unknown;
  cpuUserPercent?: unknown;
  cpuSystemPercent?: unknown;
  cpuIowaitPercent?: unknown;
  cpuStealPercent?: unknown;
  memoryPercent?: unknown;
  diskPercent?: unknown;
  loadAverage?: unknown;
  latencyMs?: unknown;
  memoryTotal?: unknown;
  memoryUsed?: unknown;
  memoryAvailable?: unknown;
  swapTotal?: unknown;
  swapUsed?: unknown;
  swapPercent?: unknown;
  diskTotal?: unknown;
  diskUsed?: unknown;
  diskAvailable?: unknown;
  diskInodePercent?: unknown;
  networkRxRate?: unknown;
  networkTxRate?: unknown;
  diskReadRate?: unknown;
  diskWriteRate?: unknown;
  processCount?: unknown;
  threadCount?: unknown;
  uptimeSeconds?: unknown;
}

interface SessionStatusEvent {
  type: string;
  payload?: Record<string, any>;
}

interface BackendDispatchResult {
  ended?: boolean;
  frontendSessionId?: string | null;
  routing: string;
}

export interface WorkspaceEventSessionRegistry {
  getConnectionState(sessionId: string): { status?: string };
  getFrontendSessionIdForOpenRequest(sessionId?: string): string | null | undefined;
  getAttemptToken(frontendSessionId: string): unknown;
  getConnectionId(sessionId: string): string | null | undefined;
  dispatchBackendConnectionEvent(
    sessionId: string,
    connectionId: string,
    event: SessionStatusEvent,
  ): BackendDispatchResult;
  getFrontendSessionId(sessionId?: string): string | null | undefined;
  setSessionWorkingDirectory(frontendSessionId: string, path: string): void;
  getRuntimeMetrics(frontendSessionId: string): Record<string, any> | null | undefined;
  setRuntimeMetrics(frontendSessionId: string, metrics: Record<string, any>): void;
}

export interface WorkspaceEventListenersOptions {
  dispatchConnectionEvent(sessionId: string, event: { type: string }): void;
  hostKeyPromptController: { setPrompt(prompt: Record<string, any>): unknown };
  onBackendSessionEnded?: (frontendSessionId: string, sessionId: string) => void;
  sessionRegistry: WorkspaceEventSessionRegistry;
}

export function startWorkspaceEventListeners({
  dispatchConnectionEvent,
  hostKeyPromptController,
  onBackendSessionEnded,
  sessionRegistry,
}: WorkspaceEventListenersOptions) {
  let activeGroup: DisposerGroup | null = null;

  function sessionAcceptsRuntimeUpdates(sessionId: string): boolean {
    return !["closed", "failed"].includes(
      sessionRegistry.getConnectionState(sessionId).status || "",
    );
  }

  function stop(): void {
    const group = activeGroup;
    activeGroup = null;
    logger.info("listeners.stop", {
      listenerCount: group?.size ?? 0,
    });
    group?.dispose();
  }

  async function start(): Promise<void> {
    if (activeGroup) return;
    // 每轮启动持有独立的 disposer 组：stop 或失败只清理本组，未完成注册的迟到句柄由组自动释放。
    const group = createDisposerGroup();
    activeGroup = group;
    logger.info("listeners.start");

    try {
      await Promise.all([
        group.track(
          observeTerminalEvent<HostKeyChallengePayload>(
            TERMINAL_EVENTS.CONNECTION_HOST_KEY_CHALLENGE,
            (payload) => {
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
            },
          ),
        ),
        group.track(
          observeTerminalEvent<SessionStatusChangedPayload>(
            TERMINAL_EVENTS.SESSION_STATUS_CHANGED,
            (payload) => {
              if (!payload?.sessionId) return;
              const sessionId = payload.sessionId;
              const connectionId =
                payload.connectionId || sessionRegistry.getConnectionId(sessionId);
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
              const event = connectionEventForSessionStatus(
                nextStatus,
                detail,
              ) as SessionStatusEvent | null;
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
            },
          ),
        ),
        group.track(
          observeTerminalEvent<SessionWorkingDirectoryPayload>(
            TERMINAL_EVENTS.SESSION_WORKING_DIRECTORY,
            (payload) => {
              if (!payload?.sessionId || !payload.path) return;
              const frontendSessionId = sessionRegistry.getFrontendSessionId(payload.sessionId);
              if (!frontendSessionId || !sessionAcceptsRuntimeUpdates(frontendSessionId)) return;
              sessionRegistry.setSessionWorkingDirectory(frontendSessionId, payload.path);
            },
          ),
        ),
        group.track(
          observeTerminalEvent<MetricsReportPayload>(TERMINAL_EVENTS.METRICS_REPORT, (payload) => {
            const sessionId = payload?.sessionId;
            if (!payload?.connectionId || !sessionId) return;
            const frontendSessionId = sessionRegistry.getFrontendSessionId(sessionId);
            if (!frontendSessionId) return;
            if (sessionRegistry.getConnectionId(frontendSessionId) !== payload.connectionId) return;
            if (!sessionAcceptsRuntimeUpdates(frontendSessionId)) return;
            const previousMetrics = sessionRegistry.getRuntimeMetrics(frontendSessionId) ?? {};
            const keepFinite = (next: unknown, previous: unknown) => {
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
        ),
      ]);
    } catch (error) {
      group.dispose();
      if (activeGroup === group) {
        activeGroup = null;
        logger.error("listeners.start.failed", error);
      }
      throw error;
    }
  }

  return { start, stop };
}
