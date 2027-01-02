import { Channel, invoke } from "@tauri-apps/api/core";
import { invokeIpc } from "../../../services/ipc/core.ts";
import type { IpcLogger } from "../../../services/ipc/core.ts";
import { TERMINAL_FRAME_TYPES, normalizeOutputFrame } from "../protocol/frames.ts";
import type { TerminalOutputEnvelope } from "../protocol/frames.ts";
import { createTerminalChannelLease, leaseKey } from "../sessionIdentity.ts";
import type { ChannelLease } from "../sessionIdentity.ts";
import { createFrameSender } from "./frameSender.ts";

// 同一后端会话的旧、新面板必须共享发送队列，避免后发按键越过在途粘贴。
const frames = createFrameSender((batch) => invoke("terminal_send_batch", { frames: batch }));
// Tauri 在收到 end 之前仍会调用处理函数，包括已经排队的消息。
function ignoreOutput() {}

interface AttachResponse {
  channelId?: number;
  sessionId?: string;
  subscriptionId?: string;
}

interface OutputSubscription {
  channel: Channel;
  lease: ChannelLease;
}

class TauriTerminalTransport {
  logger?: IpcLogger;
  outputSubscriptions: Map<string, OutputSubscription>;

  constructor({ logger }: { logger?: IpcLogger } = {}) {
    this.logger = logger;
    this.outputSubscriptions = new Map();
  }

  async attach(sessionId: string, handler: (frame: TerminalOutputEnvelope) => void) {
    const channel = new Channel();
    channel.onmessage = (payload) => {
      handler(normalizeOutputFrame(payload));
    };
    try {
      const response = await invokeIpc<AttachResponse>(
        "terminal_attach",
        { sessionId, channel },
        {
          scope: this.logger,
          level: "debug",
          successLevel: "debug",
          summarizePayload: () => ({ sessionId, channel: "tauri-channel" }),
          summarizeResult: (value) => ({
            connectionId: value?.connectionId,
            sessionId: value?.sessionId,
            channelId: value?.channelId,
            subscriptionId: value?.subscriptionId,
            alreadyActive: value?.alreadyActive,
          }),
        },
      );
      const lease = createTerminalChannelLease({
        channelId: response?.channelId,
        sessionId: response?.sessionId || sessionId,
        subscriptionId: response?.subscriptionId,
      });
      const key = leaseKey(lease);
      if (!key) {
        // 无效 lease（后端未返回 channelId 等）不能作为订阅键：多个这样的
        // 订阅会在 Map 中互相覆盖，被覆盖者的 onmessage 永不置空，成为残留。
        throw new Error(`terminal_attach returned an invalid channel lease for '${sessionId}'`);
      }
      const subscription = {
        channel,
        lease,
      };
      this.outputSubscriptions.set(key, subscription);
      return lease;
    } catch (error) {
      channel.onmessage = ignoreOutput;
      throw error;
    }
  }

  async detach(
    sessionId: string,
    channelId: number | null,
    subscriptionId: string | null,
  ): Promise<void> {
    const subscription = this.outputSubscriptions.get(
      leaseKey({ sessionId, channelId, subscriptionId }),
    );
    try {
      // 已接受的按键必须先于 detach 到达；写入失败仍需释放订阅。
      await frames.drain(sessionId)?.catch(() => {});
      await this.invokeDetach({
        sessionId,
        channelId,
        subscriptionId,
      });
    } finally {
      if (subscription) {
        this.detachOutputSubscription(subscription);
      }
    }
  }

  invokeDetach({
    sessionId,
    channelId = null,
    subscriptionId = null,
  }: {
    sessionId: string;
    channelId?: number | null;
    subscriptionId?: string | null;
  }) {
    return invokeIpc(
      "terminal_detach",
      {
        request: {
          sessionId,
          channelId,
          subscriptionId,
        },
      },
      {
        scope: this.logger,
        level: "debug",
        successLevel: "debug",
        failureLevel: "warn",
        summarizePayload: () => ({ sessionId, channelId, subscriptionId }),
      },
    );
  }

  detachOutputSubscription(subscription?: OutputSubscription | null) {
    if (!subscription) return;
    subscription.channel.onmessage = ignoreOutput;
    const key = leaseKey(subscription.lease);
    // 迟到的 detach 不能删掉已覆盖同一键的新订阅。
    if (this.outputSubscriptions.get(key) === subscription) {
      this.outputSubscriptions.delete(key);
    }
  }

  // 会话已终结，后端随会话释放订阅。
  dropSubscription(
    sessionId: string,
    channelId: number | null = null,
    subscriptionId: string | null = null,
  ) {
    this.detachOutputSubscription(
      this.outputSubscriptions.get(leaseKey({ sessionId, channelId, subscriptionId })),
    );
  }

  send(frame: any): any {
    switch (frame?.type) {
      case TERMINAL_FRAME_TYPES.ATTACH:
        return this.attach(frame.sessionId, frame.onOutput);
      case TERMINAL_FRAME_TYPES.DETACH:
        return this.detach(frame.sessionId, frame.channelId, frame.subscriptionId);
      case TERMINAL_FRAME_TYPES.INPUT_TEXT:
      case TERMINAL_FRAME_TYPES.INPUT_BYTES:
      case TERMINAL_FRAME_TYPES.RESIZE:
      case TERMINAL_FRAME_TYPES.RAW_OUTPUT:
        return frames.send(frame);
      default:
        this.logger?.warn("Unsupported terminal transport frame", frame);
        return Promise.reject(new Error(`Unsupported terminal transport frame '${frame?.type}'`));
    }
  }
}

export function createTauriTerminalTransport(options: { logger?: IpcLogger } = {}) {
  return new TauriTerminalTransport(options);
}
