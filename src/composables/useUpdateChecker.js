import { reactive, toRefs } from "vue";
import { checkForUpdates, openExternalUrl, resolveUpdateDownload } from "../services/appInfo";
import { preferences } from "./useAppPreferences";
import { pickUpdateAssetUrl } from "../utils/updateAssets";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.updates");

// 静默检测复用结果的新鲜度窗口：启动自动检测、进入关于页等相邻触发的静默检测
// 在窗口内直接复用上次结果，避免重复请求 GitHub Releases API（未认证限流 60 次/时）。
// 手动检测始终走网络；通道是缓存键的一部分，切换通道后必然重新检测。
const SILENT_RESULT_MAX_AGE_MS = 5 * 60 * 1000;

// 模块级共享状态：App.vue 挂载的 UpdateDialog 与设置页手动检查共用同一份
// 结果与弹窗开关，保证"启动自动检测"和"手动检测"弹出的是同一个模态框。
const state = reactive({
  status: null,
  dialogOpen: false,
});

// 静默复用缓存的键：最近一次成功检测的通道与时间。
let lastCheckedChannel = null;
let lastCheckedAt = 0;
// 同通道的并发检测共享同一个 Promise（如关于页进入检测与启动自动检测重叠）。
let inflightCheck = null;

let autoCheckScheduled = false;

// 更新通道持久化在 preferences（"stable" | "dev"），后端按通道过滤候选版本；
// 未识别值一律回落 stable，与后端 from_param 的兜底保持一致。
function currentUpdateChannel() {
  return preferences.updateChannel === "dev" ? "dev" : "stable";
}

function hasFreshResult(channel) {
  return (
    state.status !== null &&
    lastCheckedChannel === channel &&
    Date.now() - lastCheckedAt < SILENT_RESULT_MAX_AGE_MS
  );
}

function requestUpdateCheck(channel) {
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

function runUpdateCheck({ reuseFreshResult = false } = {}) {
  const channel = currentUpdateChannel();
  if (reuseFreshResult && hasFreshResult(channel)) return Promise.resolve(state.status);
  return requestUpdateCheck(channel);
}

// 自动检测的弹窗策略：总开关关闭、或用户已对当前最新版点过"暂不提醒"时，
// 只更新状态不弹窗；出现更新的版本后恢复提醒。
function shouldAutoNotify(status) {
  if (!status?.updateAvailable) return false;
  if (preferences.updateNotificationsEnabled === false) return false;
  return status.latestVersion !== preferences.updateSkippedVersion;
}

// 启动后延迟静默检测一次；仅在发现新版本时弹窗，失败不打扰用户。
// 唯一调用点在 App.vue setup，main.js 启动门控已完成偏好水合，可直接读 preferences。
// 紧邻的静默检测（如启动后立刻打开关于页）已拿过结果时直接复用，不重复请求。
export function scheduleAutoUpdateCheck(delayMs = 4000) {
  if (autoCheckScheduled) return;
  autoCheckScheduled = true;
  setTimeout(() => {
    runUpdateCheck({ reuseFreshResult: true })
      .then((status) => {
        if (state.status?.latestVersion === status?.latestVersion && shouldAutoNotify(status))
          state.dialogOpen = true;
      })
      .catch((error) => logger.error("updates.auto-check.failed", error));
  }, delayMs);
}

// 静默检测：只刷新共享状态，不弹窗（关于页进入时与切换通道后使用）；
// 新鲜度窗口内复用上次结果。
export function runSilentUpdateCheck() {
  return runUpdateCheck({ reuseFreshResult: true });
}

// 设置页手动检测：显式用户意图，始终走网络；命中更新即弹模态框，
// 不受总开关与跳过版本限制。
export function runManualUpdateCheck() {
  return runUpdateCheck().then((status) => {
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
  const asset = state.status.assets?.find((item) => item.downloadUrl === url);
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
