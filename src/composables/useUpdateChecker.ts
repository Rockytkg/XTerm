import { reactive, toRefs } from "vue";
import { checkForUpdates, openExternalUrl, resolveUpdateDownload } from "../services/appInfo.ts";
import { preferences } from "./useAppPreferences.ts";
import { pickUpdateAssetUrl } from "../utils/updateAssets.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.updates");

// 启动检测和通道切换可复用同通道的近期结果，减少 GitHub API 请求。
const SILENT_RESULT_MAX_AGE_MS = 5 * 60 * 1000;

// 模块级共享状态：App.vue 挂载的 UpdateDialog 与设置页手动检查共用同一份
// 结果与弹窗开关，保证"启动自动检测"和"手动检测"弹出的是同一个模态框。
type UpdateStatusData = Awaited<ReturnType<typeof checkForUpdates>>;

const state = reactive<{ status: UpdateStatusData | null; dialogOpen: boolean }>({
  status: null,
  dialogOpen: false,
});

// 静默复用缓存的键：最近一次成功检测的通道与时间。
let lastCheckedChannel: string | null = null;
let lastCheckedAt = 0;
// 同通道的并发检测共享同一个 Promise。
let inflightCheck: { channel: string; promise: Promise<UpdateStatusData> } | null = null;

let autoCheckScheduled = false;

// 更新通道持久化在 preferences（"stable" | "dev"），后端按通道过滤候选版本；
// 未识别值一律回落 stable，与后端 from_param 的兜底保持一致。
function currentUpdateChannel() {
  return preferences.updateChannel === "dev" ? "dev" : "stable";
}

function hasFreshResult(channel: string): boolean {
  return (
    state.status !== null &&
    lastCheckedChannel === channel &&
    Date.now() - lastCheckedAt < SILENT_RESULT_MAX_AGE_MS
  );
}

function requestUpdateCheck(channel: string): Promise<UpdateStatusData> {
  if (inflightCheck?.channel === channel) return inflightCheck.promise;
  if (channel !== lastCheckedChannel) state.status = null;
  const promise = checkForUpdates(channel)
    .then((status) => {
      if (inflightCheck?.promise !== promise || currentUpdateChannel() !== channel) return status;
      state.status = status;
      lastCheckedChannel = channel;
      lastCheckedAt = Date.now();
      return status;
    })
    .finally(() => {
      if (inflightCheck?.promise === promise) inflightCheck = null;
    });
  inflightCheck = { channel, promise };
  return promise;
}

// 自动检测的弹窗策略：总开关关闭、或用户已对当前最新版点过"暂不提醒"时，
// 只更新状态不弹窗；出现更新的版本后恢复提醒。
function shouldAutoNotify(status?: UpdateStatusData | null): boolean {
  if (!status?.updateAvailable) return false;
  if (preferences.updateNotificationsEnabled === false) return false;
  return status.latestVersion !== preferences.updateSkippedVersion;
}

// 启动后延迟静默检测一次；仅在发现新版本时弹窗，失败不打扰用户。
// 唯一调用点在 App.vue setup，main.ts 启动门控已完成偏好水合，可直接读 preferences。
export function scheduleAutoUpdateCheck(delayMs = 4000): void {
  if (autoCheckScheduled) return;
  autoCheckScheduled = true;
  setTimeout(() => {
    runSilentUpdateCheck()
      .then((status) => {
        if (state.status?.latestVersion === status?.latestVersion && shouldAutoNotify(status))
          state.dialogOpen = true;
      })
      .catch((error) => logger.error("updates.auto-check.failed", error));
  }, delayMs);
}

export function runSilentUpdateCheck() {
  const channel = currentUpdateChannel();
  return hasFreshResult(channel) ? Promise.resolve(state.status) : requestUpdateCheck(channel);
}

// 设置页手动检测：显式用户意图，始终走网络；命中更新即弹模态框，
// 不受总开关与跳过版本限制。
export function runManualUpdateCheck() {
  return requestUpdateCheck(currentUpdateChannel()).then((status) => {
    if (status?.updateAvailable && state.status?.latestVersion === status.latestVersion)
      state.dialogOpen = true;
    return status;
  });
}

export function closeUpdateDialog() {
  state.dialogOpen = false;
}

// "暂不提醒"：记录当前最新版本号，此后自动检测对该版本保持静默；
// 写入 preferences 后由偏好持久化 watch 自动落盘。
export function skipUpdateVersion() {
  const version = state.status?.latestVersion;
  if (version) preferences.updateSkippedVersion = version;
  closeUpdateDialog();
}

export async function downloadUpdate() {
  const url = pickUpdateAssetUrl(state.status);
  if (!url) return;
  const asset = state.status?.assets?.find(
    (item: { downloadUrl?: string }) => item.downloadUrl === url,
  );
  if (asset) {
    const link = await resolveUpdateDownload(url).catch(() => null);
    if (link) return openExternalUrl(link);
  }
  return openExternalUrl(url);
}

export function openUpdateReleasePage() {
  const url = state.status?.releaseUrl;
  if (url) return openExternalUrl(url);
  return Promise.resolve();
}

export function useUpdateChecker() {
  return toRefs(state);
}
