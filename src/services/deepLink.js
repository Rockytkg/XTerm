import { createLogger } from "../utils/logger";
import { createServiceRunner } from "./ipc/serviceRunner";

const deepLinkLogger = createLogger("frontend.deeplink.service");

const runDeepLinkRequest = createServiceRunner({
  logger: deepLinkLogger,
  module: "deeplink",
});

export function drainPendingDeepLinks() {
  return runDeepLinkRequest("deep_link_pending_drain", undefined, {
    level: "debug",
    summarizeResult: (urls) => ({ count: Array.isArray(urls) ? urls.length : 0 }),
  });
}

export function resolveConnectionFromUri(uri) {
  return runDeepLinkRequest(
    "terminal_resolve_uri",
    { uri },
    {
      level: "info",
      // URI userinfo 可能携带密码，摘要只保留结构类型与长度。
      summarizePayload: () => ({ hasUri: typeof uri === "string" && uri.length > 0 }),
    },
  );
}
