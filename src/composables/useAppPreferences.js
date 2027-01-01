import { computed, effectScope, nextTick, reactive, ref, watch } from "vue";
import { commitLocale, resolveLocale } from "../i18n";
import { getPreferences, resetPreferencesStore, setPreference } from "../services/preferences";
import { setWindowBackgroundColor } from "../services/system";
import { cssColorToRgb } from "../utils/color";
import { createLogger } from "../utils/logger";
import { noop } from "../utils/noop";
import { motionEnabled } from "../utils/motion";
import { applyUiTheme, resolveEffectiveTheme, resolveUiThemeAttribute } from "../utils/uiThemes";
import { isLinuxWebKitPlatform } from "../utils/platform";

const logger = createLogger("frontend.preferences");

const PREFERENCES_SAVE_DEBOUNCE_MS = 300;
const THEME_RADIAL_CLASS = "theme-transition-running";
const THEME_FADE_CLASS = "theme-fade-running";
const THEME_SUPPRESS_CLASS = "theme-switching";

export const preferences = reactive({});
const preferenceScope = effectScope(true);
let resetRequest = null;
let windowBackgroundReady = false;
let preferencesSaveTimer = 0;
let persistedPreferenceSnapshot = {};
let themeTransitionRunId = 0;
let initialThemeApplied = false;
let initialPreferencesReady = null;
let systemThemeQuery = null;
let stopSystemThemeListener = null;

const systemPrefersDark = ref(false);

function replacePreferenceState(next) {
  for (const key of Object.keys(preferences)) {
    if (!(key in next)) delete preferences[key];
  }
  Object.assign(preferences, next);
}

const resolvedTheme = computed(() =>
  resolveEffectiveTheme(preferences.theme, systemPrefersDark.value),
);
const isDark = computed(() => resolvedTheme.value === "dark");
const activeUiTheme = computed(() =>
  resolveUiThemeAttribute(
    isDark.value ? preferences.uiThemeDark : preferences.uiThemeLight,
    resolvedTheme.value,
  ),
);

function updateSystemThemePreference(event = systemThemeQuery) {
  systemPrefersDark.value = !!event?.matches;
}

function startSystemThemeListener() {
  if (systemThemeQuery || typeof window === "undefined" || !window.matchMedia) return;
  systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
  updateSystemThemePreference(systemThemeQuery);
  systemThemeQuery.addEventListener("change", updateSystemThemePreference);
  stopSystemThemeListener = () => {
    systemThemeQuery?.removeEventListener("change", updateSystemThemePreference);
    systemThemeQuery = null;
    stopSystemThemeListener = null;
  };
}

function applyUiFontSize(value) {
  const fontSize = Number(value);
  if (!Number.isFinite(fontSize)) {
    document.documentElement.style.removeProperty("--ui-font-size");
    return;
  }
  const normalized = Math.min(18, Math.max(12, fontSize));
  document.documentElement.style.setProperty("--ui-font-size", `${normalized}px`);
}

function applyCurrentTheme() {
  if (
    applyUiTheme(document.documentElement, resolvedTheme.value, activeUiTheme.value) &&
    windowBackgroundReady
  ) {
    syncWindowBackgroundColor();
  }
}

// 原子切换 DOM 主题属性并同步强制样式重算：期间禁用全部元素颜色过渡，
// 避免几十个按钮/卡片各自播放 110~180ms 颜色过渡与主题动画叠加或闪色。
function applyThemeAtomically() {
  const root = document.documentElement;
  root.classList.add(THEME_SUPPRESS_CLASS);
  try {
    applyCurrentTheme();
    void root.offsetHeight;
  } finally {
    root.classList.remove(THEME_SUPPRESS_CLASS);
  }
}

/**
 * webview 默认背景在 resize 重绘间隙与页面绘制前可见，与 --bg-primary
 * 保持同步避免暗色/preset 主题下闪浅色。main.js 在显窗前调用一次，内部
 * getComputedStyle 同步完成样式解析，无需额外等待 rAF 或样式轮询。
 */
export function syncWindowBackgroundColor() {
  windowBackgroundReady = true;
  const rgb = cssColorToRgb(getComputedStyle(document.body).backgroundColor);
  if (!rgb) return;
  setWindowBackgroundColor(rgb).catch((error) => {
    logger.warn("window.background_color.sync.failed", error);
  });
}

/**
 * 在根元素上记录扩散原点（视口百分比）。
 *
 * 原点必须用百分比而非 px：View Transition 的根快照伪元素在部分 webview
 * （已实测：Windows WebView2 有头模式、DPR=2）中以物理像素为坐标系，px 长度
 * 会被按 DPR 缩放，导致圆心偏移到按钮之外；百分比相对参考盒解析，两种坐标
 * 解释下都指向同一位置。半径同理，在 keyframes 中用固定百分比表达。
 */
function setThemeTransitionOrigin(event) {
  const root = document.documentElement;
  const source = event?.currentTarget ?? event?.target;
  const rect =
    source && typeof source.getBoundingClientRect === "function"
      ? source.getBoundingClientRect()
      : null;
  const x = rect ? (100 * (rect.left + rect.width / 2)) / window.innerWidth : 100;
  const y = rect ? (100 * (rect.top + rect.height / 2)) / window.innerHeight : 0;

  root.style.setProperty("--theme-transition-x", `${x}%`);
  root.style.setProperty("--theme-transition-y", `${y}%`);
}

function clearThemeTransitionOrigin() {
  const rootStyle = document.documentElement.style;
  rootStyle.removeProperty("--theme-transition-x");
  rootStyle.removeProperty("--theme-transition-y");
}

function applySavedPreferences(saved) {
  const next = { ...saved, locale: resolveLocale(saved?.locale) };
  replacePreferenceState(next);
  persistedPreferenceSnapshot = Object.fromEntries(
    Object.entries(next).map(([key, value]) => [key, String(value)]),
  );
}

// 首次读取完成后才启动副作用。重置与普通编辑共用同一组监听器。
function watchPreferences() {
  const immediate = { immediate: true };
  watch([resolvedTheme, activeUiTheme], onThemeValuesChange, { immediate: true, flush: "sync" });
  watch(() => preferences.uiFontSize, applyUiFontSize, immediate);
  watch(
    () => preferences.locale,
    (value) => {
      preferences.locale = commitLocale(value);
    },
    immediate,
  );
  watch(preferences, schedulePreferenceSave, { deep: 1, flush: "post" });
}

async function hydratePreferences() {
  logger.info("hydrate.start");
  let saved;
  try {
    saved = await getPreferences();
  } catch (error) {
    logger.error("hydrate.failed", error);
    throw error;
  }
  applySavedPreferences(saved);
  preferenceScope.run(watchPreferences);
  logger.info("hydrate.success", {
    theme: preferences.theme,
    locale: preferences.locale,
  });
}

export function initializePreferences() {
  if (!initialPreferencesReady) {
    startSystemThemeListener();
    initialPreferencesReady = hydratePreferences().catch((error) => {
      initialPreferencesReady = null;
      throw error;
    });
  }
  return initialPreferencesReady;
}

// 按批次串行保存。上一批完成后再计算差异，防止快速改回原值时漏写。
let pendingSave = Promise.resolve();

async function persistChanges() {
  const writes = [];
  for (const [key, value] of Object.entries(preferences)) {
    const serialized = String(value);
    if (persistedPreferenceSnapshot[key] === serialized) continue;
    writes.push(
      setPreference(key, serialized).then(
        () => {
          persistedPreferenceSnapshot[key] = serialized;
        },
        (error) => logger.error("persist.failed", { key, error }),
      ),
    );
  }
  await Promise.all(writes);
}

function schedulePreferenceSave() {
  if (resetRequest) return;
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = window.setTimeout(() => {
    preferencesSaveTimer = 0;
    pendingSave = pendingSave.then(persistChanges);
  }, PREFERENCES_SAVE_DEBOUNCE_MS);
}

function toggleTheme(event) {
  const cycle = { light: "dark", dark: "auto", auto: "light" };
  const current = preferences.theme;
  const next = cycle[current] ?? "light";
  logger.info("theme.toggle", { current, next });
  setThemeTransitionOrigin(event);
  preferences.theme = next;
}

// 所有改主题入口（标题栏、设置 UiSelect、auto 系统配色、恢复默认）统一收敛到这里。
// Linux WebKitGTK 用合成层友好的 opacity 淡入，避免径向 clip-path 逐帧光栅裁剪快照造成的卡顿。
function onThemeValuesChange() {
  if (!initialThemeApplied) {
    initialThemeApplied = true;
    applyThemeAtomically();
    return;
  }
  const runId = ++themeTransitionRunId;
  if (!motionEnabled() || typeof document.startViewTransition !== "function") {
    applyThemeAtomically();
    return;
  }

  const root = document.documentElement;
  const modeClass = isLinuxWebKitPlatform() ? THEME_FADE_CLASS : THEME_RADIAL_CLASS;
  root.classList.add(THEME_SUPPRESS_CLASS, modeClass);
  let transition;
  try {
    transition = document.startViewTransition(async () => {
      applyCurrentTheme();
      void root.offsetHeight;
      await nextTick();
    });
  } catch {
    root.classList.remove(THEME_SUPPRESS_CLASS, modeClass);
    applyThemeAtomically();
    return;
  }

  // 新 transition 自动 skip 旧实例时，ready 与 updateCallbackDone 会以 AbortError 拒绝，必须吞掉避免 unhandledrejection。
  transition.ready?.catch(noop);
  transition.updateCallbackDone?.catch(noop);
  Promise.resolve(transition.finished)
    .catch((error) => {
      if (error?.name !== "AbortError") logger.warn("theme.transition.failed", error);
    })
    .finally(() => {
      // 连击时新 transition 会按规范自动 skip 旧实例，旧实例清理不能误删新实例的类。
      if (runId !== themeTransitionRunId) return;
      root.classList.remove(THEME_SUPPRESS_CLASS, modeClass);
      clearThemeTransitionOrigin();
    });
}

function resetPreferences() {
  if (resetRequest) return resetRequest;
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = 0;

  resetRequest = pendingSave
    .then(() => resetPreferencesStore())
    .then(applySavedPreferences)
    .finally(() => {
      resetRequest = null;
    })
    .catch((error) => {
      schedulePreferenceSave();
      throw error;
    });
  return resetRequest;
}

export function useAppPreferences() {
  if (!initialPreferencesReady) initializePreferences().catch(noop);
  return {
    activeUiTheme,
    isDark,
    preferences,
    resolvedTheme,
    resetPreferences,
    toggleTheme,
  };
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    preferenceScope.stop();
    stopSystemThemeListener?.();
    window.clearTimeout(preferencesSaveTimer);
    preferencesSaveTimer = 0;
  });
}
