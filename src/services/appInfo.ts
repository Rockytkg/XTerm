import { invokeIpc } from "./ipc/core.ts";
import { createCachedPromise } from "./ipc/singleFlight.ts";

export interface AppMetadata {
  version: string;
  author: string;
  author_url?: string;
  license?: string;
  license_url?: string;
  repository_url?: string;
  issues_url?: string;
  [key: string]: any;
}

export interface ReleaseAsset {
  name: string;
  downloadUrl: string;
  [key: string]: any;
}

export interface UpdateStatus {
  currentVersion?: string;
  latestVersion?: string | null;
  updateAvailable?: boolean;
  releaseUrl?: string | null;
  releaseName?: string | null;
  releaseNotes?: string | null;
  publishedAt?: string | null;
  assets?: ReleaseAsset[];
  platform?: string;
  arch?: string;
  [key: string]: any;
}

// 应用元数据是编译期常量，一次运行内不会变化：缓存同一份 Promise，关于页
// 重复进入不再走 IPC；失败时清空缓存，下次调用可重试。
const readAppMetadata = createCachedPromise(() => invokeIpc<AppMetadata>("app_metadata"));

export function getAppMetadata(): Promise<AppMetadata> {
  return readAppMetadata();
}

export function checkForUpdates(channel: string): Promise<UpdateStatus> {
  return invokeIpc<UpdateStatus>("check_for_updates", { channel });
}

export function getUpdateReleaseNotes(latest: string): Promise<string> {
  return invokeIpc<string>("update_release_notes", { latest });
}

export function resolveUpdateDownload(url: string): Promise<string | null> {
  return invokeIpc<string | null>("resolve_update_download", { url });
}

export function openExternalUrl(url: string): Promise<unknown> {
  return invokeIpc("plugin:opener|open_url", { url });
}

export function restartApp(): Promise<unknown> {
  return invokeIpc("app_restart");
}
