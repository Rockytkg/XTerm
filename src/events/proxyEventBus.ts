import { listen } from "@tauri-apps/api/event";
import { createLogger } from "../utils/logger.ts";
import { createEventBridge } from "../utils/eventBridge.ts";

const logger = createLogger("frontend.proxy.events");

export interface ProxyStatsEvent {
  [key: string]: any;
}

export const observeProxyStats = createEventBridge<ProxyStatsEvent>({
  eventName: "proxy-stats",
  logName: "proxy.stats",
  logger,
  subscribe: listen,
});
