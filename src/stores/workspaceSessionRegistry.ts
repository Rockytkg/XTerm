import { shallowReactive } from "vue";
import {
  CONNECTION_EVENT,
  IDLE_CONNECTION_STATE,
  reduceConnectionState,
} from "./connectionStateMachine.ts";
import type { ConnectionEvent, ConnectionState } from "./connectionStateMachine.ts";
import {
  EMPTY_CONNECTION_CAPABILITIES,
  normalizeConnectionCapabilities,
  capabilitiesCan,
} from "../utils/connectionCapabilities.ts";
import type {
  ConnectionCapabilities,
  OpenConnectionResponse,
  RdpBridge,
  RuntimeMetrics,
  SessionChannelLease,
  SessionFinalOutput,
  VncBridge,
} from "./connectionTypes.ts";

const MAX_RETIRED_BACKEND_SESSIONS = 512;
const MAX_PENDING_BACKEND_SESSIONS = 128;

type SessionRecord = {
  activeChannel: SessionChannelLease | null;
  attemptToken: number | null;
  backendSessionId: string;
  capabilities: ConnectionCapabilities;
  connectionId: string;
  connectionState: ConnectionState;
  finalOutput: SessionFinalOutput | null;
  openRequestId: string;
  rdpBridge: RdpBridge | null;
  runtimeMetrics: RuntimeMetrics | null;
  // 串口会话打开时使用的参数指纹，用于改参后拒绝误复用旧句柄。
  serialProfileKey: string;
  vncBridge: VncBridge | null;
  workingDirectory: string;
};

type BackendEventDispatchResult = {
  routing: "invalid" | "mismatch" | "applied" | "stale" | "buffered";
  ended?: boolean;
  frontendSessionId?: string;
};

type BufferedBackendEvent = {
  connectionId: string;
  event: ConnectionEvent;
};

function hasStateChanges(previous: ConnectionState, next: ConnectionState): boolean {
  if (previous === next) return false;
  for (const key in next) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    const typedKey = key as keyof ConnectionState;
    if (!sameValue(previous[typedKey], next[typedKey])) return true;
  }
  return false;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

function hasRuntimeMetricChanges(
  previous: RuntimeMetrics | null,
  next: RuntimeMetrics | null,
): boolean {
  if (!previous || !next) return previous !== next;
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (previousKeys.length !== nextKeys.length) return true;
  return nextKeys.some((key) => !Object.is(previous[key], next[key]));
}

export type WorkspaceSessionRegistry = ReturnType<typeof createWorkspaceSessionRegistry>;

export function createWorkspaceSessionRegistry({
  onRetireBackendSession,
}: { onRetireBackendSession?: (backendSessionId: string) => void } = {}) {
  const records = shallowReactive(new Map<string, SessionRecord>());
  const frontendSessionByBackendSession = new Map<string, string>();
  const frontendSessionByOpenRequest = new Map<string, string>();
  const pendingBackendEvents = new Map<string, BufferedBackendEvent[]>();
  const retiredBackendSessions = new Set<string>();

  function emptyRecord(): SessionRecord {
    return {
      activeChannel: null,
      attemptToken: null,
      backendSessionId: "",
      capabilities: EMPTY_CONNECTION_CAPABILITIES,
      connectionId: "",
      connectionState: IDLE_CONNECTION_STATE,
      finalOutput: null,
      openRequestId: "",
      rdpBridge: null,
      runtimeMetrics: null,
      serialProfileKey: "",
      vncBridge: null,
      workingDirectory: "",
    };
  }

  function recordFor(frontendSessionId: string): SessionRecord | undefined {
    return frontendSessionId ? records.get(frontendSessionId) : undefined;
  }

  // Map 按会话追踪，记录按字段追踪。指标采样不应触发标签和连接状态更新。
  function patchRecord(frontendSessionId: string, patch: Partial<SessionRecord>) {
    if (!frontendSessionId) return;
    const record = records.get(frontendSessionId);
    if (record) Object.assign(record, patch);
    else records.set(frontendSessionId, shallowReactive({ ...emptyRecord(), ...patch }));
  }

  function rememberRetiredBackendSession(backendSessionId: string) {
    if (!backendSessionId) return;
    retiredBackendSessions.delete(backendSessionId);
    retiredBackendSessions.add(backendSessionId);
    while (retiredBackendSessions.size > MAX_RETIRED_BACKEND_SESSIONS) {
      const oldest = retiredBackendSessions.values().next().value;
      if (oldest === undefined) break;
      retiredBackendSessions.delete(oldest);
    }
    pendingBackendEvents.delete(backendSessionId);
  }

  function unbindBackendSession(
    frontendSessionId: string,
    { retire = true, releaseBackend = true }: { retire?: boolean; releaseBackend?: boolean } = {},
  ): string {
    const backendSessionId = recordFor(frontendSessionId)?.backendSessionId || "";
    if (backendSessionId) {
      frontendSessionByBackendSession.delete(backendSessionId);
      if (retire) {
        rememberRetiredBackendSession(backendSessionId);
        // force-reconnect 等路径只改前端映射，旧后端会话会孤儿驻留；
        // 由注入的回调负责 closeBackendSession（失败按错误码静默容错）。
        if (releaseBackend) onRetireBackendSession?.(backendSessionId);
      }
    }
    patchRecord(frontendSessionId, {
      activeChannel: null,
      backendSessionId: "",
      capabilities: EMPTY_CONNECTION_CAPABILITIES,
      rdpBridge: null,
      runtimeMetrics: null,
      vncBridge: null,
      workingDirectory: "",
    });
    return backendSessionId;
  }

  function dispatchConnectionEvent(frontendSessionId: string, event: ConnectionEvent): boolean {
    if (!frontendSessionId) return false;
    const previous = getConnectionState(frontendSessionId);
    const next = reduceConnectionState(previous, event);
    if (!hasStateChanges(previous, next)) return false;
    const patch: Partial<SessionRecord> = { connectionState: next };
    if (event.type === CONNECTION_EVENT.OPEN_REQUESTED) patch.finalOutput = null;
    if (event.payload?.finalOutput) patch.finalOutput = event.payload.finalOutput;
    patchRecord(frontendSessionId, patch);
    return true;
  }

  // 仅在面板尚未挂载时暂存，消费后释放，避免在状态重放时重新写入。
  function takeFinalOutput(
    frontendSessionId: string,
    backendSessionId?: string,
  ): SessionFinalOutput | null {
    const output = recordFor(frontendSessionId)?.finalOutput;
    if (!output || (backendSessionId && output.sessionId !== backendSessionId)) return null;
    patchRecord(frontendSessionId, { finalOutput: null });
    return output;
  }

  function applyBackendEvent(frontendSessionId: string, event: ConnectionEvent): boolean {
    dispatchConnectionEvent(frontendSessionId, event);
    const ended =
      event.type === CONNECTION_EVENT.SESSION_CLOSED ||
      event.type === CONNECTION_EVENT.SESSION_FAILED;
    // 会话已由后端终结，无需再释放（避免一次必然失败的 close IPC）。
    if (ended) unbindBackendSession(frontendSessionId, { releaseBackend: false });
    return ended;
  }

  function beginSessionAttempt(
    frontendSessionId: string,
    connectionId: string,
    attemptToken: number,
    openRequestId: string,
  ): boolean {
    if (!frontendSessionId || !connectionId || attemptToken == null || !openRequestId) return false;
    const previousOpenRequestId = recordFor(frontendSessionId)?.openRequestId || "";
    if (previousOpenRequestId) frontendSessionByOpenRequest.delete(previousOpenRequestId);
    unbindBackendSession(frontendSessionId);
    frontendSessionByOpenRequest.set(openRequestId, frontendSessionId);
    patchRecord(frontendSessionId, {
      attemptToken,
      connectionId,
      openRequestId,
    });
    dispatchConnectionEvent(frontendSessionId, { type: CONNECTION_EVENT.OPEN_REQUESTED });
    return true;
  }

  // 绑定后端会话的唯一权威入口：同时维护正反向映射并清空 openRequestId。
  function bindBackendSession(
    frontendSessionId: string,
    backendSessionId: string,
    attemptToken: number | null,
  ): boolean {
    const record = recordFor(frontendSessionId);
    if (
      !record ||
      !backendSessionId ||
      record.attemptToken !== attemptToken ||
      retiredBackendSessions.has(backendSessionId)
    ) {
      return false;
    }

    if (record.backendSessionId && record.backendSessionId !== backendSessionId) {
      unbindBackendSession(frontendSessionId);
    }
    retiredBackendSessions.delete(backendSessionId);
    if (record.openRequestId) frontendSessionByOpenRequest.delete(record.openRequestId);
    frontendSessionByBackendSession.set(backendSessionId, frontendSessionId);
    patchRecord(frontendSessionId, { backendSessionId, openRequestId: "" });

    const pending = pendingBackendEvents.get(backendSessionId) || [];
    pendingBackendEvents.delete(backendSessionId);
    for (const entry of pending) {
      if (!entry.connectionId || entry.connectionId === record.connectionId) {
        if (applyBackendEvent(frontendSessionId, entry.event)) break;
      }
    }
    return true;
  }

  function bufferBackendEvent(
    backendSessionId: string,
    connectionId: string,
    event: ConnectionEvent,
  ) {
    const pending = pendingBackendEvents.get(backendSessionId) || [];
    pending.push({ connectionId, event });
    pendingBackendEvents.set(backendSessionId, pending.slice(-4));
    while (pendingBackendEvents.size > MAX_PENDING_BACKEND_SESSIONS) {
      const oldest = pendingBackendEvents.keys().next().value;
      if (oldest === undefined) break;
      pendingBackendEvents.delete(oldest);
    }
  }

  function dispatchBackendConnectionEvent(
    backendSessionId: string,
    connectionId: string,
    event: ConnectionEvent,
  ): BackendEventDispatchResult {
    if (!backendSessionId || !event) return { routing: "invalid" };
    const frontendSessionId = frontendSessionByBackendSession.get(backendSessionId);
    if (frontendSessionId) {
      const record = recordFor(frontendSessionId);
      if (connectionId && record?.connectionId !== connectionId) {
        return { routing: "mismatch" };
      }
      const ended = applyBackendEvent(frontendSessionId, event);
      return { ended, frontendSessionId, routing: "applied" };
    }
    if (retiredBackendSessions.has(backendSessionId)) return { routing: "stale" };
    bufferBackendEvent(backendSessionId, connectionId, event);
    return { routing: "buffered" };
  }

  // open / authenticate 响应元数据落库：先确认响应仍对应当前绑定的后端会话，
  // 避免迟到的响应覆盖已重连或已终结会话的能力与桌面桥。
  function applyOpenResponse(
    frontendSessionId: string,
    response: OpenConnectionResponse | null | undefined,
  ): void {
    if (!frontendSessionId || getBackendSessionId(frontendSessionId) !== response?.sessionId)
      return;

    if (capabilitiesCan(response?.capabilities, "serialBaudDetection")) {
      dispatchConnectionEvent(frontendSessionId, {
        type: CONNECTION_EVENT.SERIAL_METADATA_RECEIVED,
        payload: {
          baudRate: response?.baudRate ?? null,
          confirmed: response?.confirmed === true,
          serialPort: response?.serialPort || "",
        },
      });
    }

    setConnectionCapabilities(frontendSessionId, response?.capabilities || null);
    setSessionVncBridge(frontendSessionId, response?.vncBridge || null);
    setSessionRdpBridge(frontendSessionId, response?.rdpBridge || null);
  }

  function getConnectionId(frontendSessionId: string): string {
    return recordFor(frontendSessionId)?.connectionId ?? "";
  }

  function getFrontendSessionId(backendSessionId: string): string {
    return frontendSessionByBackendSession.get(backendSessionId) || "";
  }

  function getFrontendSessionIdForOpenRequest(openRequestId: string): string {
    return frontendSessionByOpenRequest.get(openRequestId) || "";
  }

  function getBackendSessionId(frontendSessionId: string): string {
    return recordFor(frontendSessionId)?.backendSessionId || "";
  }

  function getAttemptToken(frontendSessionId: string): number | null {
    return recordFor(frontendSessionId)?.attemptToken ?? null;
  }

  function getOpenRequestId(frontendSessionId: string): string {
    return recordFor(frontendSessionId)?.openRequestId || "";
  }

  function finishSessionAttempt(frontendSessionId: string, attemptToken: number | null): boolean {
    const record = recordFor(frontendSessionId);
    if (!record || record.attemptToken !== attemptToken || record.backendSessionId) return false;
    if (record.openRequestId) frontendSessionByOpenRequest.delete(record.openRequestId);
    patchRecord(frontendSessionId, { openRequestId: "" });
    return true;
  }

  function getConnectionState(frontendSessionId: string): ConnectionState {
    return recordFor(frontendSessionId)?.connectionState ?? IDLE_CONNECTION_STATE;
  }

  function getCapabilities(frontendSessionId: string): ConnectionCapabilities {
    return recordFor(frontendSessionId)?.capabilities ?? EMPTY_CONNECTION_CAPABILITIES;
  }

  function getActiveSessionChannelId(frontendSessionId: string): number | null {
    return recordFor(frontendSessionId)?.activeChannel?.channelId ?? null;
  }

  function getRuntimeMetrics(frontendSessionId: string): RuntimeMetrics | null {
    return recordFor(frontendSessionId)?.runtimeMetrics ?? null;
  }

  function getWorkingDirectoryByConnection(frontendSessionId: string): string {
    return recordFor(frontendSessionId)?.workingDirectory || "";
  }

  function setActiveSessionChannel(lease: SessionChannelLease, active: boolean): void {
    if (!lease || typeof lease !== "object") return;
    const record = recordFor(getFrontendSessionId(lease.sessionId));
    if (!record || !Number.isSafeInteger(lease.channelId) || lease.channelId <= 0) return;
    // 同一通道允许有多个订阅，旧面板卸载时只能清除自己登记的租约。
    if (active) record.activeChannel = lease;
    else if (record.activeChannel === lease) record.activeChannel = null;
  }

  function setConnectionCapabilities(
    frontendSessionId: string,
    capabilities: Partial<ConnectionCapabilities> | null | undefined,
  ): void {
    if (!frontendSessionId) return;
    const current = recordFor(frontendSessionId)?.capabilities;
    const next = normalizeConnectionCapabilities(capabilities);
    if (
      current &&
      (Object.keys(next) as (keyof ConnectionCapabilities)[]).every(
        (key) => current[key] === next[key],
      )
    ) {
      return;
    }
    patchRecord(frontendSessionId, { capabilities: next });
  }

  function getVncBridge(frontendSessionId: string): VncBridge | null {
    return recordFor(frontendSessionId)?.vncBridge ?? null;
  }

  function setSessionVncBridge(frontendSessionId: string, bridge: VncBridge | null): void {
    if (!frontendSessionId) return;
    patchRecord(frontendSessionId, { vncBridge: bridge || null });
  }

  function getRdpBridge(frontendSessionId: string): RdpBridge | null {
    return recordFor(frontendSessionId)?.rdpBridge ?? null;
  }

  function setSessionRdpBridge(frontendSessionId: string, bridge: RdpBridge | null): void {
    if (!frontendSessionId) return;
    patchRecord(frontendSessionId, { rdpBridge: bridge || null });
  }

  function setSessionWorkingDirectory(frontendSessionId: string, path: string): void {
    if (!frontendSessionId || getWorkingDirectoryByConnection(frontendSessionId) === path) return;
    patchRecord(frontendSessionId, { workingDirectory: path || "" });
  }

  function setSerialProfileKey(frontendSessionId: string, key: string): void {
    if (!frontendSessionId) return;
    patchRecord(frontendSessionId, { serialProfileKey: key || "" });
  }

  function getSerialProfileKey(frontendSessionId: string): string {
    return recordFor(frontendSessionId)?.serialProfileKey || "";
  }

  function clearConnectionRuntime(frontendSessionId: string): void {
    if (!frontendSessionId) return;
    const openRequestId = recordFor(frontendSessionId)?.openRequestId || "";
    if (openRequestId) frontendSessionByOpenRequest.delete(openRequestId);
    unbindBackendSession(frontendSessionId);
    records.delete(frontendSessionId);
  }

  function setRuntimeMetrics(frontendSessionId: string, metrics: RuntimeMetrics | null): void {
    if (!hasRuntimeMetricChanges(getRuntimeMetrics(frontendSessionId), metrics)) return;
    patchRecord(frontendSessionId, { runtimeMetrics: metrics });
  }

  return {
    beginSessionAttempt,
    bindBackendSession,
    clearConnectionRuntime,
    applyOpenResponse,
    dispatchBackendConnectionEvent,
    dispatchConnectionEvent,
    finishSessionAttempt,
    getActiveSessionChannelId,
    getAttemptToken,
    getBackendSessionId,
    getCapabilities,
    getConnectionId,
    getConnectionState,
    getFrontendSessionId,
    getFrontendSessionIdForOpenRequest,
    getOpenRequestId,
    getRdpBridge,
    getRuntimeMetrics,
    getSerialProfileKey,
    getVncBridge,
    getWorkingDirectoryByConnection,
    setActiveSessionChannel,
    setConnectionCapabilities,
    setRuntimeMetrics,
    setSerialProfileKey,
    setSessionRdpBridge,
    setSessionWorkingDirectory,
    takeFinalOutput,
    unbindBackendSession,
  };
}
