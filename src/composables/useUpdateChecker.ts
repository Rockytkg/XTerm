import { shallowReactive } from "vue";
import { checkForUpdates, openUpdateDownload } from "../services/update.ts";
import type { UpdateChannel, UpdateStatus } from "../services/update.ts";
import { openExternalUrl } from "../services/system.ts";
import { preferences } from "./useAppPreferences.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.updates");

const SILENT_RESULT_MAX_AGE_MS = 5 * 60 * 1000;

// 启动自动检测（App.vue 弹窗）与设置页手动检测共用同一份状态。
export const updateState = shallowReactive<{ status: UpdateStatus | null; dialogOpen: boolean }>({
  status: null,
  dialogOpen: false,
});

let lastChecked: { channel: UpdateChannel; at: number } | null = null;
// 同通道的并发检测共享同一个 Promise，不同通道各自在途互不覆盖对方结果。
let inflightCheck: { channel: UpdateChannel; promise: Promise<UpdateStatus> } | null = null;
let autoCheckScheduled = false;

function currentUpdateChannel(): UpdateChannel {
  return preferences.updateChannel === "dev" ? "dev" : "stable";
}

function hasFreshResult(channel: UpdateChannel): boolean {
  return (
    updateState.status !== null &&
    lastChecked?.channel === channel &&
    Date.now() - lastChecked.at < SILENT_RESULT_MAX_AGE_MS
  );
}

function requestUpdateCheck(channel: UpdateChannel): Promise<UpdateStatus> {
  if (inflightCheck?.channel === channel) return inflightCheck.promise;
  const promise = checkForUpdates(channel)
    .then((status) => {
      if (inflightCheck?.promise === promise && currentUpdateChannel() === channel) {
        updateState.status = status;
        lastChecked = { channel, at: Date.now() };
      }
      return status;
    })
    .finally(() => {
      if (inflightCheck?.promise === promise) inflightCheck = null;
    });
  inflightCheck = { channel, promise };
  return promise;
}

function shouldAutoNotify(status: UpdateStatus): boolean {
  return (
    status.updateAvailable &&
    preferences.updateNotificationsEnabled !== false &&
    status.latestVersion !== preferences.updateSkippedVersion
  );
}

// 唯一调用点在 App.vue setup，main.ts 启动门控已完成偏好水合，可直接读 preferences。
export function scheduleAutoUpdateCheck(delayMs = 4000): void {
  if (autoCheckScheduled) return;
  autoCheckScheduled = true;
  setTimeout(() => {
    runSilentUpdateCheck()
      .then((status) => {
        if (status && shouldAutoNotify(status)) updateState.dialogOpen = true;
      })
      .catch((error) => logger.error("updates.auto-check.failed", error));
  }, delayMs);
}

export function runSilentUpdateCheck(): Promise<UpdateStatus | null> {
  const channel = currentUpdateChannel();
  return hasFreshResult(channel)
    ? Promise.resolve(updateState.status)
    : requestUpdateCheck(channel);
}

// 手动检测始终走网络，命中更新即弹窗，不受提醒总开关与跳过版本限制。
export function runManualUpdateCheck(): Promise<UpdateStatus> {
  return requestUpdateCheck(currentUpdateChannel()).then((status) => {
    if (status.updateAvailable && updateState.status === status) updateState.dialogOpen = true;
    return status;
  });
}

export function closeUpdateDialog() {
  updateState.dialogOpen = false;
}

export function skipUpdateVersion() {
  if (updateState.status?.latestVersion) {
    preferences.updateSkippedVersion = updateState.status.latestVersion;
  }
  closeUpdateDialog();
}

export async function openUpdateReleasePage(): Promise<void> {
  const url = updateState.status?.releaseUrl;
  if (url) await openExternalUrl(url);
}

export async function downloadUpdate(): Promise<void> {
  const url = updateState.status?.assetUrl;
  if (!url) return openUpdateReleasePage();
  try {
    await openUpdateDownload(url);
  } catch (error) {
    logger.warn("updates.download.open-failed", error);
    await openExternalUrl(url);
  }
}
