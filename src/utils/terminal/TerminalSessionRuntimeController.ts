import { inputSequenceCount } from "./transport/frameSender.ts";
import {
  createAttachFrame,
  createDetachFrame,
  createInputBytesFrame,
  createInputTextFrame,
  TERMINAL_FRAME_TYPES,
} from "./protocol/frames.ts";
import { connectionCan } from "../connectionCapabilities.ts";
import { createEventBus } from "../createEventBus.ts";
import { leaseOwnsPayload } from "./sessionIdentity.ts";
import type { TerminalOutputEnvelope } from "./protocol/frames.ts";

export interface TerminalSessionRuntimeContext {
  connectionId?: string;
  connectionStatus?: string;
  connectionPhase?: string | null;
  disposed?: boolean;
  hasActiveConnection?: boolean;
  isForeground?: boolean;
  sessionId?: string;
  terminalReady?: boolean;
  capabilities?: Record<string, unknown> | null;
  [key: string]: any;
}

export interface ActiveSessionChannel {
  sessionId: string;
  channelId: number | null;
  subscriptionId?: string | null;
  connectionId?: string;
  [key: string]: any;
}

type InputFrameCreator = (input: {
  sessionId: string;
  channelId: number | null;
  inputSequence: number;
  data: string;
}) => Record<string, any>;

interface PendingInput {
  createFrame: InputFrameCreator;
  data: string;
  errorLabel: string;
  sessionId: string | undefined;
}

interface RuntimeTransition {
  sessionId: string | null;
  promise: Promise<boolean>;
}

export interface TerminalSessionRuntimeOptions {
  drainOutput?: () => Promise<unknown> | unknown;
  dropOutput?: () => void;
  getContext?: () => TerminalSessionRuntimeContext | null | undefined;
  logger?: { error: (...args: any[]) => void } | null;
  onInputError?: () => void;
  queueResizeSync?: () => void;
  releaseStatus?: () => void;
  setActiveSessionChannel?: (channel: ActiveSessionChannel, active: boolean) => void;
  transport: {
    send: (frame: any) => any;
    dropSubscription?: (
      sessionId: string,
      channelId?: number | null,
      subscriptionId?: string | null,
    ) => void;
  };
  writeStatus?: (status: string, detail?: string) => void;
}

export const TERMINAL_SESSION_RUNTIME_EVENTS = Object.freeze({
  SESSION_DATA: "session:data",
  CHANNEL_CHANGED: "channel:changed",
});

const CONNECTION_PHASE = Object.freeze({
  HOST_KEY_CHALLENGE: "hostKeyChallenge",
  SERIAL_BAUD_DETECTION: "serialBaudDetection",
});

const TERMINAL_STATUS = Object.freeze({
  CLOSED: "closed",
  CONNECTED: "connected",
  CONNECTING: "connecting",
  FAILED: "failed",
  HOST_KEY_CONFIRMATION: "hostKeyConfirmation",
  SECURE_SESSION: "secureSession",
});

const MAX_PENDING_INPUTS = 256;

// 面板重建时两个控制器可能短暂共用通道。worker 只要求序号递增，允许跳号。
let nextInputSequence = 1;

export class TerminalSessionRuntimeController {
  drainOutput?: () => Promise<unknown> | unknown;
  dropOutput?: () => void;
  getContext?: () => TerminalSessionRuntimeContext | null | undefined;
  logger?: { error: (...args: any[]) => void } | null;
  onInputError?: () => void;
  queueResizeSync?: () => void;
  releaseStatus?: () => void;
  setActiveSessionChannel?: (channel: ActiveSessionChannel, active: boolean) => void;
  transport: TerminalSessionRuntimeOptions["transport"];
  writeStatus?: (status: string, detail?: string) => void;
  bus: ReturnType<typeof createEventBus>;
  channel: ActiveSessionChannel | null = null;
  closingChannel: { sessionId: string; channelId: number | null } = {
    sessionId: "",
    channelId: null,
  };
  activationKey = 0;
  transition: RuntimeTransition | null = null;
  pendingConnectionStatuses: Array<{
    connectionId?: string;
    status: string;
    phase: string | null;
  }> = [];
  pendingInputs: PendingInput[] = [];
  detaching = false;
  suspended = false;

  constructor({
    drainOutput,
    dropOutput,
    getContext,
    logger,
    onInputError,
    queueResizeSync,
    releaseStatus,
    setActiveSessionChannel,
    transport,
    writeStatus,
  }: TerminalSessionRuntimeOptions) {
    this.drainOutput = drainOutput;
    this.dropOutput = dropOutput;
    this.getContext = getContext;
    this.logger = logger;
    this.onInputError = onInputError;
    this.queueResizeSync = queueResizeSync;
    this.releaseStatus = releaseStatus;
    this.setActiveSessionChannel = setActiveSessionChannel;
    this.transport = transport;
    this.writeStatus = writeStatus;
    this.bus = createEventBus({ logger: logger ?? undefined });
  }

  on(type: string, handler: (payload: any) => void) {
    return this.bus.on(type, handler);
  }

  emit(type: string, payload?: unknown): number {
    return this.bus.emit(type, payload);
  }

  currentContext() {
    return this.getContext?.() ?? {};
  }

  currentChannel() {
    return this.channel;
  }

  currentChannelId() {
    return this.channel?.channelId ?? null;
  }

  hasActiveChannel() {
    return !!this.channel;
  }

  canSyncBackend() {
    const context = this.currentContext();
    return (
      !this.detaching &&
      !context.disposed &&
      !!context.sessionId &&
      this.channel?.sessionId === context.sessionId &&
      !!context.isForeground &&
      connectionCan(context, "resize")
    );
  }

  outputPayloadState(terminalOutputCursor = 0, terminalOutputCursorSessionId = "") {
    const context = this.currentContext();
    return {
      sessionId: context.sessionId || "",
      sessionChannelId: this.currentChannelId(),
      closingSessionId: this.closingChannel.sessionId,
      closingSessionChannelId: this.closingChannel.channelId,
      terminalOutputCursor,
      terminalOutputCursorSessionId,
    };
  }

  resetOutputRouting() {
    this.closingChannel = { sessionId: "", channelId: null };
  }

  inputEnabled(context: TerminalSessionRuntimeContext): boolean {
    return (
      !this.suspended &&
      !context.disposed &&
      !!context.isForeground &&
      context.connectionPhase !== CONNECTION_PHASE.SERIAL_BAUD_DETECTION &&
      context.connectionStatus === "connected" &&
      !!context.sessionId
    );
  }

  activeInputTarget(
    context: TerminalSessionRuntimeContext,
  ): { sessionId: string; channelId: number | null } | null {
    const channel = this.channel;
    if (this.detaching || !channel || channel.sessionId !== context.sessionId) return null;
    return { sessionId: channel.sessionId, channelId: channel.channelId };
  }

  sendInput(
    target: { sessionId: string; channelId: number | null },
    data: string,
    createFrame: InputFrameCreator,
    errorLabel: string,
  ) {
    const inputSequence = nextInputSequence;
    nextInputSequence += inputSequenceCount(data.length);
    this.transport.send(createFrame({ ...target, inputSequence, data })).catch((error: unknown) => {
      this.logger?.error(errorLabel, error);
      this.onInputError?.();
    });
  }

  queueInput(data: string, createFrame: InputFrameCreator, errorLabel: string) {
    const context = this.currentContext();
    if (!data || !this.inputEnabled(context)) return;
    const target = this.activeInputTarget(context);
    if (target) {
      if (this.pendingInputs.length) this.flushPendingInputs();
      this.sendInput(target, data, createFrame, errorLabel);
      return;
    }
    if (this.pendingInputs.length && this.pendingInputs[0].sessionId !== context.sessionId)
      this.pendingInputs = [];
    // attach 挂起时不能移除已接收的命令前缀，否则可能执行含义不同的后缀。
    if (this.pendingInputs.length >= MAX_PENDING_INPUTS) {
      this.onInputError?.();
      return;
    }
    this.pendingInputs.push({
      createFrame,
      data,
      errorLabel,
      sessionId: context.sessionId,
    });
    void this.activate();
  }

  queueText(data: string) {
    this.queueInput(data, createInputTextFrame, "Failed to write backend terminal:");
  }

  queueBytes(dataBase64: string) {
    this.queueInput(
      dataBase64,
      ({ sessionId, channelId, inputSequence, data }) =>
        createInputBytesFrame({ sessionId, channelId, inputSequence, dataBase64: data }),
      "Failed to write backend terminal bytes:",
    );
  }

  syncRuntimeResources() {
    const context = this.currentContext();
    if (context.connectionStatus === "closed" || context.connectionStatus === "failed") {
      if (this.channel || this.pendingInputs.length || this.transition?.sessionId) {
        this.clearChannelLocally({ recordClosing: true });
      }
      return;
    }
    // 断开中的会话仍可能收到尾部输出，保留订阅直到解绑或终态。
    if (
      context.connectionStatus === "disconnecting" &&
      context.sessionId &&
      !context.disposed &&
      !this.suspended
    )
      return;
    return this.transitionTo(
      this.canActivate(context) && context.sessionId ? context.sessionId : null,
    );
  }

  handleConnectionStatus(status: string, phase: string | null = null) {
    const context = this.currentContext();
    if (!context.hasActiveConnection) {
      this.pendingConnectionStatuses = [];
      return;
    }

    if (!context.terminalReady) {
      this.rememberPendingConnectionStatus(context.connectionId, status, phase);
      return;
    }

    if (this.pendingConnectionStatuses.length) {
      const pending = this.pendingConnectionStatuses.filter(
        (entry) => entry.connectionId === context.connectionId,
      );
      this.pendingConnectionStatuses = [];
      for (const entry of pending) {
        this.applyConnectionStatus(entry.status, entry.phase);
      }
      const last = pending.at(-1);
      if (last?.status === status && last?.phase === phase) return;
    }

    this.applyConnectionStatus(status, phase);
  }

  rememberPendingConnectionStatus(
    connectionId: string | undefined,
    status: string,
    phase: string | null = null,
  ) {
    if (!connectionId || !status) return;
    const queue = this.pendingConnectionStatuses.filter(
      (entry) => entry.connectionId === connectionId,
    );
    const last = queue.at(-1);
    if (last?.status === status && last?.phase === phase) return;
    this.pendingConnectionStatuses = [
      ...queue,
      { connectionId, status, phase: phase || null },
    ].slice(-4);
  }

  applyConnectionStatus(status: string, phase: string | null = null) {
    if (phase === CONNECTION_PHASE.HOST_KEY_CHALLENGE) {
      this.writeStatus?.(TERMINAL_STATUS.HOST_KEY_CONFIRMATION);
    } else if (status === "connecting") {
      this.writeStatus?.(TERMINAL_STATUS.CONNECTING);
    } else if (status === "authenticating") {
      this.writeStatus?.(TERMINAL_STATUS.SECURE_SESSION);
    } else if (status === "connected") {
      this.writeStatus?.(TERMINAL_STATUS.CONNECTED);
    } else if (status === "failed") {
      this.writeStatus?.(TERMINAL_STATUS.FAILED);
    } else if (status === "closed") {
      this.writeStatus?.(TERMINAL_STATUS.CLOSED);
    } else if (status === "disconnecting" || status === "idle") {
      this.releaseStatus?.();
    }
  }

  flushPendingInputs() {
    if (!this.pendingInputs.length) return;
    const context = this.currentContext();
    if (!this.inputEnabled(context)) return;
    const target = this.activeInputTarget(context);
    if (!target) return;
    const pending = this.pendingInputs;
    this.pendingInputs = [];
    for (const entry of pending) {
      if (entry.sessionId !== target.sessionId) continue;
      this.sendInput(target, entry.data, entry.createFrame, entry.errorLabel);
    }
  }

  activate() {
    const context = this.currentContext();
    if (!this.canActivate(context)) return Promise.resolve(false);
    return this.transitionTo(context.sessionId || null);
  }

  deactivate() {
    return this.transitionTo(null);
  }

  // 同一目标共享在途操作。目标改变时串行释放旧订阅，跳过尚未开始的过期任务。
  transitionTo(sessionId: string | null): Promise<boolean> {
    const previous = this.transition;
    if (previous?.sessionId === sessionId) return previous.promise;
    if (!previous && (this.channel?.sessionId ?? null) === sessionId) {
      if (sessionId) this.flushPendingInputs();
      return Promise.resolve(true);
    }
    const transition: RuntimeTransition = { sessionId, promise: Promise.resolve(false) };
    const run = async () => {
      try {
        if (this.transition !== transition) return false;
        if (this.channel && this.channel.sessionId !== sessionId) {
          const detached = await this.deactivateNow();
          if (!sessionId) return detached;
        }
        if (!sessionId) return true;
        const context = this.currentContext();
        if (
          this.transition !== transition ||
          !this.canActivate(context) ||
          context.sessionId !== sessionId
        ) {
          return false;
        }
        if (!this.channel) return await this.runActivation(sessionId);
        this.flushPendingInputs();
        return true;
      } finally {
        if (this.transition === transition) this.transition = null;
      }
    };
    transition.promise = (previous?.promise ?? Promise.resolve()).then(run, run);
    this.transition = transition;
    return transition.promise;
  }

  async deactivateNow(): Promise<boolean> {
    const channel = this.channel;
    if (!channel) return true;
    const { sessionId, channelId } = channel;
    this.detaching = true;
    let detached = true;
    try {
      await this.transport.send(createDetachFrame(sessionId, channelId, channel.subscriptionId));
    } catch (error) {
      detached = false;
      this.logger?.error("Failed to deactivate backend session:", error);
    }
    try {
      await this.drainOutput?.();
    } catch (error) {
      this.logger?.error("Failed to drain terminal output:", error);
    } finally {
      if (this.channel === channel) {
        this.clearChannelLocally({ recordClosing: false, sessionId, channelId });
        this.dropOutput?.();
      }
    }
    return detached;
  }

  canActivate(context: TerminalSessionRuntimeContext = this.currentContext()) {
    return (
      !this.suspended &&
      !!context.terminalReady &&
      !!context.sessionId &&
      context.connectionStatus === "connected" &&
      !context.disposed
    );
  }

  isSuspended() {
    return this.suspended;
  }

  suspendForBackground() {
    this.suspended = true;
    return this.deactivate();
  }

  resumeFromBackground() {
    this.suspended = false;
    return this.syncRuntimeResources();
  }

  async runActivation(sessionId: string): Promise<boolean> {
    const activationKey = ++this.activationKey;
    let pendingOutputPayloads: any[] | null = [];
    let outputLease: { sessionId?: string | null; channelId?: number | null } | null = null;
    const deliver = (payload: any) => {
      if (activationKey === this.activationKey && leaseOwnsPayload(outputLease, payload)) {
        this.emit(TERMINAL_SESSION_RUNTIME_EVENTS.SESSION_DATA, payload);
      }
    };
    try {
      const lease = await this.transport.send(
        createAttachFrame(sessionId, (frame: TerminalOutputEnvelope) => {
          if (frame?.type !== TERMINAL_FRAME_TYPES.OUTPUT || frame.payload?.sessionId !== sessionId)
            return;
          if (outputLease) deliver(frame.payload);
          else pendingOutputPayloads?.push(frame.payload);
        }),
      );
      const nextChannelId = lease?.channelId;
      if (!this.isActivationFresh(activationKey, sessionId) || !Number.isFinite(nextChannelId)) {
        pendingOutputPayloads = null;
        if (Number.isFinite(nextChannelId)) {
          await this.transport
            .send(createDetachFrame(sessionId, nextChannelId, lease.subscriptionId))
            .catch((error: unknown) =>
              this.logger?.error("Failed to release stale subscription", error),
            );
        }
        return false;
      }

      const context = this.currentContext();
      this.channel = {
        ...(lease as ActiveSessionChannel),
        connectionId: context.connectionId || "",
      };
      this.setActiveSessionChannel?.(this.channel, true);
      this.closingChannel = { sessionId: "", channelId: null };
      this.emit(TERMINAL_SESSION_RUNTIME_EVENTS.CHANNEL_CHANGED, this.channel);
      outputLease = lease;
      for (const payload of pendingOutputPayloads ?? []) deliver(payload);
      pendingOutputPayloads = null;
      // attach 已确认通道归属。输出回放可能持续很久，输入只需保持自身顺序。
      if (!this.isActivationFresh(activationKey, sessionId)) return false;
      this.flushPendingInputs();
      try {
        await this.drainOutput?.();
      } catch (error) {
        this.logger?.error("Failed to drain replayed terminal output:", error);
      }
      if (!this.isActivationFresh(activationKey, sessionId)) return false;
      this.queueResizeSync?.();
      return true;
    } catch (error) {
      // 失败批次的命令不能混入下一次用户输入。
      const remaining = this.pendingInputs.filter((entry) => entry.sessionId !== sessionId);
      const lostInput = remaining.length !== this.pendingInputs.length;
      this.pendingInputs = remaining;
      if (lostInput) this.onInputError?.();
      this.logger?.error("Failed to activate backend session:", error);
      return false;
    }
  }

  isActivationFresh(activationKey: number, sessionId: string) {
    const context = this.currentContext();
    return (
      !context.disposed &&
      activationKey === this.activationKey &&
      context.connectionStatus === "connected" &&
      context.sessionId === sessionId
    );
  }

  clearChannelLocally({
    recordClosing = false,
    sessionId = "",
    channelId = null,
  }: { recordClosing?: boolean; sessionId?: string; channelId?: number | null } = {}) {
    const context = this.currentContext();
    const current = this.channel;
    const resolvedSessionId = sessionId || current?.sessionId || context.sessionId || "";
    const resolvedChannelId = channelId ?? current?.channelId ?? null;

    if (recordClosing) {
      this.closingChannel = {
        sessionId: resolvedSessionId,
        channelId: resolvedChannelId,
      };
    }

    this.channel = null;
    if (current) this.setActiveSessionChannel?.(current, false);
    // 正常 detach 由 transport 的 finally 释放，后端终态只需本地释放。
    if (recordClosing && current) {
      this.transport.dropSubscription?.(
        resolvedSessionId,
        resolvedChannelId,
        current.subscriptionId,
      );
    }
    this.activationKey += 1;
    this.detaching = false;
    // detach 等待期间恢复前台后收到的按键属于下一次订阅。
    if (recordClosing || context.disposed) {
      this.pendingInputs = [];
    } else if (context.sessionId !== resolvedSessionId) {
      this.pendingInputs = this.pendingInputs.filter(
        (entry) => entry.sessionId !== resolvedSessionId,
      );
    }
    this.emit(TERMINAL_SESSION_RUNTIME_EVENTS.CHANNEL_CHANGED, null);
  }
}

export function createTerminalSessionRuntimeController(options: TerminalSessionRuntimeOptions) {
  return new TerminalSessionRuntimeController(options);
}
