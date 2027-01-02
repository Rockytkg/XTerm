import { listen } from "@tauri-apps/api/event";
import { createLogger } from "../utils/logger.ts";
import { createEventBridge } from "../utils/eventBridge.ts";
import type { ProxyConfig, ProxyStats } from "../services/proxy.ts";

const logger = createLogger("frontend.proxy.events");

type ProxyStatsEvent = ProxyStats & ProxyConfig;

export const observeProxyStats = createEventBridge<ProxyStatsEvent>({
  eventName: "proxy-stats",
  logName: "proxy.stats",
  logger,
  subscribe: listen,
});
