import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const deepLinkLogger = createLogger("frontend.deeplink.service");

const runDeepLinkRequest = createServiceRunner({
  logger: deepLinkLogger,
  module: "deeplink",
});

export function drainPendingDeepLinks(): Promise<string[]> {
  return runDeepLinkRequest<string[]>("deep_link_pending_drain", undefined, {
    level: "debug",
    summarizeResult: (urls) => ({ count: Array.isArray(urls) ? urls.length : 0 }),
  });
}

export function resolveConnectionFromUri(uri: string): Promise<Record<string, any> | null> {
  return runDeepLinkRequest<Record<string, any> | null>(
    "terminal_resolve_uri",
    { uri },
    {
      level: "info",
      // URI userinfo 可能携带密码，摘要只保留结构类型与长度。
      summarizePayload: () => ({ hasUri: typeof uri === "string" && uri.length > 0 }),
    },
  );
}
