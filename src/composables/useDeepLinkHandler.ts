import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { listen } from "@tauri-apps/api/event";
import { drainPendingDeepLinks } from "../services/deepLink.ts";
import { createDisposerGroup, type Unsubscribe } from "../services/nativeEvents.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.deeplink");

/**
 * 将原生 deep-link 插件桥接到工作区连接流程。
 * 插件生命周期由这里管理，连接打开与导航交给外部处理。
 */
export function startDeepLinkHandler(handleUrl: (url: string) => void): Promise<Unsubscribe> {
  const group = createDisposerGroup();
  let draining = false;
  let drainAgain = false;

  function dispatchUrls(urls: unknown, defer = false): void {
    if (!group.isDisposed()) processUrls(urls, handleUrl, defer);
  }

  // pending 通知在启动 drain 未完成时可能再次到达：合并成串行多轮拉取，
  // 既避免重复 IPC 并发乱序返回导致 URL 顺序颠倒，也不漏掉 drain 期间新入队的链接。
  async function drainPending(): Promise<void> {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        const urls = await drainPendingDeepLinks().catch((error: unknown) => {
          logger.error("deeplink.pending_drain.failed", error);
          return [] as string[];
        });
        dispatchUrls(urls);
      } while (drainAgain && !group.isDisposed());
    } finally {
      draining = false;
    }
  }

  return (async () => {
    try {
      await Promise.all([
        group.track(onOpenUrl((urls) => dispatchUrls(urls))),
        group.track(
          listen("deep-link://pending", () => {
            void drainPending();
          }),
        ),
      ]);
      await drainPending();
      dispatchUrls(await readStartupUrls(), true);
      logger.debug("deeplink.listener.ready");
      return group.dispose;
    } catch (error) {
      group.dispose();
      throw error;
    }
  })();
}

async function readStartupUrls(): Promise<string[]> {
  try {
    return (await getCurrent()) ?? [];
  } catch (error) {
    logger.error("deeplink.startup_urls.failed", error);
    return [];
  }
}

function processUrls(urls: unknown, handleUrl: (url: string) => void, defer = false): void {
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

function normalizeUrls(urls: unknown): string[] {
  return (Array.isArray(urls) ? urls : []).filter((url): url is string => isSupportedUrl(url));
}

function isSupportedUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length === 0) return false;
  // RFC 3986 §3.1：scheme 不区分大小写；Windows 移交路径会保留用户原始大小写。
  const schemeEnd = url.indexOf("://");
  if (schemeEnd <= 0) return false;
  const scheme = url.slice(0, schemeEnd).toLowerCase();
  return scheme === "ssh" || scheme === "telnet";
}
