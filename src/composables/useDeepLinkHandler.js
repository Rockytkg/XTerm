import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { listen } from "@tauri-apps/api/event";
import { invokeDetailedIpc } from "../services/ipc/core";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.deeplink");

/**
 * Bridge the native deep-link plugin to the workspace-level connection flow.
 * Plugin lifecycle stays here; connection opening and navigation stay outside.
 */
export async function startDeepLinkHandler(handleUrl) {
  const unlisten = await onOpenUrl((urls) => {
    processUrls(urls, handleUrl);
  });

  // 第二实例（Windows WM_COPYDATA 子类 / 非 Windows 单实例回调）转发的
  // URL 经 Rust pending 队列下发：listener 注册前到达的 emit 会丢失，
  // 队列不会。启动时先 drain 一次，之后靠 "deep-link://pending" 通知。
  const unlistenPending = await listen("deep-link://pending", () => {
    void drainPendingUrls(handleUrl);
  });
  await drainPendingUrls(handleUrl);

  processUrls(await readStartupUrls(), handleUrl, true);

  logger.debug("deeplink.listener.ready");
  return () => {
    unlisten?.();
    unlistenPending?.();
  };
}

async function drainPendingUrls(handleUrl) {
  try {
    const urls = await invokeDetailedIpc("deep_link_pending_drain", undefined, {
      level: "debug",
    });
    processUrls(urls, handleUrl);
  } catch (error) {
    logger.error("deeplink.pending_drain.failed", error);
  }
}

async function readStartupUrls() {
  try {
    return (await getCurrent()) ?? [];
  } catch (error) {
    logger.error("deeplink.startup_urls.failed", error);
    return [];
  }
}

export function resolveConnectionFromUri(uri) {
  return invokeDetailedIpc("terminal_resolve_uri", { uri }, { level: "info" });
}

function processUrls(urls, handleUrl, defer = false) {
  const supported = normalizeUrls(urls);

  logger.info("deeplink.open", { count: supported.length });
  for (const url of supported) {
    if (defer) {
      queueMicrotask(() => handleUrl(url));
    } else {
      handleUrl(url);
    }
  }
}

function normalizeUrls(urls) {
  return (Array.isArray(urls) ? urls : []).filter((url) => isSupportedUrl(url));
}

function isSupportedUrl(url) {
  if (typeof url !== "string" || url.length === 0) return false;
  // RFC 3986 §3.1: schemes are case-insensitive; Windows hand-off paths
  // deliver the user's original casing.
  const schemeEnd = url.indexOf("://");
  if (schemeEnd <= 0) return false;
  const scheme = url.slice(0, schemeEnd).toLowerCase();
  return scheme === "ssh" || scheme === "telnet";
}
