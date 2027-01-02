import { subscribeNative, type Unsubscribe } from "../services/nativeEvents.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.terminal.events");

export const TERMINAL_EVENTS = Object.freeze({
  CONNECTION_HOST_KEY_CHALLENGE: "connection.host_key_challenge",
  SESSION_STATUS_CHANGED: "session.status_changed",
  SESSION_WORKING_DIRECTORY: "session.working_directory",
  METRICS_REPORT: "metrics.report",
  SFTP_TRANSFER_PROGRESS: "sftp.transfer_progress",
});

interface TerminalEnvelope {
  name?: string;
  payload?: unknown;
}

type TerminalHandler = (payload: any) => void;

const topicSubscribers = new Map<string, readonly TerminalHandler[]>();
let subscriberCount = 0;
let stopBridge: Unsubscribe | null = null;

// 订阅变更时更新快照数组，高频输出/传输事件派发不复制监听者数组。
function dispatchEnvelope(envelope: TerminalEnvelope | undefined): void {
  const name = envelope?.name;
  if (!name) return;
  const handlers = topicSubscribers.get(name);
  if (!handlers) return;
  for (const handler of handlers) {
    try {
      handler(envelope.payload);
    } catch (error) {
      logger.error("eventBus listener failed:", name, error);
    }
  }
}

function startBridgeIfNeeded(): void {
  if (stopBridge) return;
  logger.info("bridge.start", { consumerCount: subscriberCount });
  stopBridge = subscribeNative<TerminalEnvelope>("terminal-event", dispatchEnvelope, {
    onReady: () => logger.info("bridge.started", { consumerCount: subscriberCount }),
    onError: (error) => logger.error("bridge.failed", error),
  });
}

function stopBridgeIfIdle(): void {
  if (subscriberCount > 0 || !stopBridge) return;
  const stop = stopBridge;
  stopBridge = null;
  logger.info("bridge.stop");
  stop();
}

export function observeTerminalEvent<T = unknown>(
  type: string,
  handler: (payload: T) => void,
): Promise<Unsubscribe> {
  if (typeof handler !== "function") {
    return Promise.reject(new TypeError("terminalEventBus observer must be a function"));
  }
  const topicHandler: TerminalHandler = handler as TerminalHandler;
  const current = topicSubscribers.get(type) ?? [];
  topicSubscribers.set(type, [...current, topicHandler]);
  subscriberCount += 1;
  startBridgeIfNeeded();

  let active = true;
  return Promise.resolve(() => {
    if (!active) return;
    active = false;
    subscriberCount -= 1;
    const latest = topicSubscribers.get(type);
    if (!latest) return;
    const next = latest.filter((item) => item !== topicHandler);
    if (next.length) topicSubscribers.set(type, next);
    else topicSubscribers.delete(type);
    stopBridgeIfIdle();
  });
}
