import { Channel, invoke } from "@tauri-apps/api/core";
import { invokeDetailedIpc } from "../../../services/ipc/core";
import { TERMINAL_FRAME_TYPES, normalizeOutputFrame } from "../protocol/frames";
import { createTerminalChannelLease, leaseKey } from "../sessionIdentity";
import { createFrameSender } from "./frameSender";

class TauriTerminalTransport {
  constructor({ logger } = {}) {
    this.logger = logger;
    this.outputSubscriptions = new Map();
    this.frames = createFrameSender((frames) => invoke("terminal_send_batch", { frames }));
  }

  async attach(sessionId, handler) {
    const channel = new Channel();
    channel.onmessage = (payload) => {
      handler(normalizeOutputFrame(payload));
    };
    try {
      const response = await invokeDetailedIpc(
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
        alreadyActive: response?.alreadyActive,
        channelId: response?.channelId,
        connectionId: response?.connectionId,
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
      channel.onmessage = null;
      throw error;
    }
  }

  async detach(sessionId, channelId = null) {
    const subscription = this.findSubscription(sessionId, channelId);
    try {
      // 已接受的按键必须先于 detach 到达；写入失败仍需释放订阅。
      await this.frames.drain(sessionId)?.catch(() => {});
      await this.invokeDetach({
        sessionId,
        channelId,
        subscriptionId: subscription?.lease?.subscriptionId ?? null,
      });
    } finally {
      if (subscription) {
        this.detachOutputSubscription(subscription);
      }
    }
  }

  invokeDetach({ sessionId, channelId = null, subscriptionId = null }) {
    return invokeDetailedIpc(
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

  findSubscription(sessionId, channelId = null) {
    for (const subscription of this.outputSubscriptions.values()) {
      if (subscription.lease.sessionId !== sessionId) continue;
      if (channelId !== null && subscription.lease.channelId !== channelId) continue;
      return subscription;
    }
    return null;
  }

  detachOutputSubscription(subscription) {
    if (!subscription) return;
    subscription.channel.onmessage = null;
    this.outputSubscriptions.delete(leaseKey(subscription.lease));
  }

  /**
   * 本地丢弃输出订阅，不发 IPC。用于后端连接已失败/关闭、或 attach 结果
   * 被判 stale 等无需（或不应）再通知后端的场景，避免 outputSubscriptions
   * 残留到组件卸载才回收。
   */
  dropSubscription(sessionId, channelId = null, subscriptionId = null) {
    // stale attach 场景下同一会话可能同时存在多个订阅（旧 channel 仍登记在
    // Map 中），按 sessionId+channelId 首匹配会丢错对象；能拿到本次 attach
    // 的 subscriptionId 时按它精确丢弃。
    const subscription =
      subscriptionId != null
        ? this.findSubscriptionById(subscriptionId)
        : this.findSubscription(sessionId, channelId);
    if (subscription) {
      this.detachOutputSubscription(subscription);
    }
  }

  findSubscriptionById(subscriptionId) {
    for (const subscription of this.outputSubscriptions.values()) {
      if (subscription.lease.subscriptionId === subscriptionId) return subscription;
    }
    return null;
  }

  send(frame) {
    switch (frame?.type) {
      case TERMINAL_FRAME_TYPES.ATTACH:
        return this.attach(frame.sessionId, frame.onOutput);
      case TERMINAL_FRAME_TYPES.DETACH:
        return this.detach(frame.sessionId, frame.channelId);
      case TERMINAL_FRAME_TYPES.INPUT_TEXT:
      case TERMINAL_FRAME_TYPES.INPUT_BYTES:
      case TERMINAL_FRAME_TYPES.RESIZE:
      case TERMINAL_FRAME_TYPES.RAW_OUTPUT:
        return this.frames.send(frame);
      default:
        this.logger?.warn("Unsupported terminal transport frame", frame);
        return Promise.reject(new Error(`Unsupported terminal transport frame '${frame?.type}'`));
    }
  }
}

export function createTauriTerminalTransport(options = {}) {
  return new TauriTerminalTransport(options);
}
