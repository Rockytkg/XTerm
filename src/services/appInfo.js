import { invokeIpc } from "./ipc/core";

// 应用元数据是编译期常量，一次运行内不会变化：缓存同一份 Promise，关于页
// 重复进入不再走 IPC；失败时清空缓存，下次调用可重试。
let appMetadataRequest = null;

export function getAppMetadata() {
  appMetadataRequest ??= invokeIpc("app_metadata").catch((error) => {
    appMetadataRequest = null;
    throw error;
  });
  return appMetadataRequest;
}

export function checkForUpdates(channel) {
  return invokeIpc("check_for_updates", { channel });
}

export function getUpdateReleaseNotes(latest) {
  return invokeIpc("update_release_notes", { latest });
}

export function resolveUpdateDownload(url) {
  return invokeIpc("resolve_update_download", { url });
}

export function openExternalUrl(url) {
  return invokeIpc("plugin:opener|open_url", { url });
}

export function restartApp() {
  return invokeIpc("app_restart");
}
