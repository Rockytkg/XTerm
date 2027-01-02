export interface ChannelLease {
  channelId: number | null;
  // 后端会话 ID（与后端 payload.sessionId 同源），不是前端连接 connectionId。
  sessionId: string;
  subscriptionId: string | null;
}

export interface ChannelLeaseInput {
  sessionId?: unknown;
  channelId?: unknown;
  subscriptionId?: string | null;
}

export interface TerminalOutputPayloadIdentity {
  sessionId?: string | null;
  channelId?: number | string | null;
}

function normalizeBackendSessionId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeTerminalChannelId(value: unknown): number | null {
  const channelId = Number(value);
  return Number.isSafeInteger(channelId) && channelId > 0 ? channelId : null;
}

export function createTerminalChannelLease({
  sessionId,
  channelId,
  subscriptionId = null,
}: ChannelLeaseInput = {}): ChannelLease {
  return {
    channelId: normalizeTerminalChannelId(channelId),
    sessionId: normalizeBackendSessionId(sessionId),
    subscriptionId,
  };
}

export function leaseKey(
  lease:
    | (Pick<ChannelLease, "sessionId" | "channelId"> & {
        subscriptionId?: string | null;
      })
    | null
    | undefined,
): string {
  if (!lease?.sessionId || lease.channelId === null || lease.channelId === undefined) return "";
  return `${lease.sessionId}:${lease.channelId}:${lease.subscriptionId ?? ""}`;
}

export function leaseOwnsPayload(
  lease: { sessionId?: string | null; channelId?: number | null } | null | undefined,
  payload: TerminalOutputPayloadIdentity | null | undefined,
): boolean {
  if (!lease?.sessionId || !payload || payload.sessionId !== lease.sessionId) return false;
  if (payload.channelId === null || payload.channelId === undefined) return true;
  if (lease.channelId === null || lease.channelId === undefined) return true;
  return Number(payload.channelId) === Number(lease.channelId);
}
