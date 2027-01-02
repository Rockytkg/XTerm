import {
  closeSftpPreview,
  openSftpPreview,
  readRemoteSftpFileBytes,
  statRemoteSftpFile,
} from "../../services/sftp.ts";
import { inlineImageMime } from "../../utils/filePreview.ts";
import { resolveRelativePath } from "./markdownResources.ts";

const MAX_IMAGES = 24;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export interface MarkdownSftpResourceOptions {
  connectionId?: string;
  sessionId?: string;
  filePath: string;
  openPreview?: (files: { path: string; kind: string }[]) => unknown;
  signal?: AbortSignal;
}

// 为 Markdown 预览提供远端本地图片 blob 与相对文件跳转能力，外部 http(s) 图片不经过这里。
export function createMarkdownSftpResources({
  connectionId,
  sessionId,
  filePath,
  openPreview,
  signal,
}: MarkdownSftpResourceOptions) {
  const urls = new Set<string>();
  const cache = new Map<string, Promise<string | null>>();
  const waiting: Array<() => void> = [];
  let active = 0;
  let navigation = 0;
  let totalBytes = 0;

  signal?.addEventListener(
    "abort",
    () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
      cache.clear();
    },
    { once: true },
  );

  function loadImage(relativePath: string): Promise<string | null> | null {
    const targetPath = resolveRelativePath(filePath, relativePath);
    if (cache.has(targetPath)) return cache.get(targetPath) ?? null;

    const mime = inlineImageMime(targetPath);
    if (signal?.aborted || cache.size >= MAX_IMAGES || !mime) {
      return null;
    }
    const task = fetchImage(targetPath, mime).catch(() => null);
    cache.set(targetPath, task);
    return task;
  }

  async function fetchImage(targetPath: string, mime: string): Promise<string | null> {
    // 限制同一会话中同时占用的预览句柄，排队期间关闭文档则跳过读取。
    if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      if (signal?.aborted || !connectionId || !sessionId) return null;
      const stat = await statRemoteSftpFile(connectionId, sessionId, targetPath, false);
      const size = Number(stat?.size);
      if (
        stat?.kind === "dir" ||
        !Number.isFinite(size) ||
        size <= 0 ||
        size > MAX_IMAGE_BYTES ||
        totalBytes + size > MAX_TOTAL_BYTES ||
        signal?.aborted
      ) {
        return null;
      }
      totalBytes += size;

      const handle = await openSftpPreview(connectionId, sessionId, targetPath, "blob", mime, size);
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        if (signal?.aborted) return null;
        bytes = await readRemoteSftpFileBytes(handle.id);
      } finally {
        await closeSftpPreview(handle.id).catch(() => {});
      }
      if (signal?.aborted) return null;
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      urls.add(url);
      return url;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function openRelativeFile(targetPath: string): Promise<void> {
    if (!openPreview || signal?.aborted || !connectionId || !sessionId) return;
    const ticket = ++navigation;
    const stat = await statRemoteSftpFile(connectionId, sessionId, targetPath, false);
    if (ticket !== navigation || signal?.aborted || stat?.kind === "dir") return;
    await openPreview([{ path: targetPath, kind: "file" }]);
  }

  return { loadImage, openRelativeFile };
}
