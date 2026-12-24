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
  let active = true;
  let draining = false;
  let drainAgain = false;
  const cleanups = [];

  function dispatchUrls(urls, defer = false) {
    if (active) processUrls(urls, handleUrl, defer);
  }

  // pending 通知在启动 drain 未完成时可能再次到达：合并成串行多轮拉取，
  // 既避免重复 IPC 并发乱序返回导致 URL 顺序颠倒，也不漏掉 drain 期间新入队的链接。
  async function drainPending() {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        const urls = await invokeDetailedIpc("deep_link_pending_drain", undefined, {
          level: "debug",
        }).catch((error) => {
          logger.error("deeplink.pending_drain.failed", error);
          return [];
        });
        dispatchUrls(urls);
      } while (drainAgain && active);
    } finally {
      draining = false;
    }
  }

  try {
    cleanups.push(await onOpenUrl((urls) => dispatchUrls(urls)));
    cleanups.push(
      await listen("deep-link://pending", () => {
        void drainPending();
      }),
    );
    await drainPending();
    dispatchUrls(await readStartupUrls(), true);
  } catch (error) {
    active = false;
    for (const dispose of cleanups.splice(0).reverse()) dispose?.();
    throw error;
  }

  logger.debug("deeplink.listener.ready");
  return () => {
    if (!active) return;
    active = false;
    for (const dispose of cleanups.splice(0).reverse()) dispose?.();
  };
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
