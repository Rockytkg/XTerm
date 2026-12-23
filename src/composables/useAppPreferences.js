import { computed, effectScope, nextTick, reactive, ref, watch } from "vue";
import { commitLocale, resolveLocale } from "../i18n";
import { getPreferences, resetPreferencesStore, setPreference } from "../services/preferences";
import { setWindowBackgroundColor } from "../services/system";
import { cssColorToRgb } from "../utils/color";
import { createLogger } from "../utils/logger";
import { noop } from "../utils/noop";
import { motionEnabled } from "../utils/motion";
import { applyUiTheme, resolveEffectiveTheme, resolveUiThemeAttribute } from "../utils/uiThemes";

const logger = createLogger("frontend.preferences");

const PREFERENCES_SAVE_DEBOUNCE_MS = 300;
const THEME_TRANSITION_CLASS = "theme-transition-running";

export const preferences = reactive({});
const preferenceScope = effectScope(true);
let resetRequest = null;
let windowBackgroundReady = false;
let preferencesSaveTimer = 0;
let persistedPreferenceSnapshot = {};
let themeTransitionActive = false;
let pendingTheme = null;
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

/**
 * webview 默认背景在 resize 重绘间隙与页面绘制前可见，与 --bg-primary
 * 保持同步避免暗色/preset 主题下闪浅色。全局样式就绪前 body 背景还是
 * transparent，cssColorToRgb 返回 null 跳过；main.js 在样式门控后补一次。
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
  watch([resolvedTheme, activeUiTheme], applyCurrentTheme, immediate);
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
  const current = pendingTheme ?? preferences.theme;
  const next = cycle[current] ?? "light";
  logger.info("theme.toggle", { current, next });

  // 快照回调前的连续点击合并为最后一次选择，避免旧回调覆盖新状态。
  if (pendingTheme !== null) {
    pendingTheme = next;
    return;
  }

  if (
    themeTransitionActive ||
    !motionEnabled() ||
    typeof document.startViewTransition !== "function" ||
    resolveEffectiveTheme(next, systemPrefersDark.value) === resolvedTheme.value
  ) {
    preferences.theme = next;
    return;
  }

  themeTransitionActive = true;
  pendingTheme = next;
  setThemeTransitionOrigin(event);
  function commitPendingTheme() {
    if (pendingTheme !== null && preferences.theme === current) preferences.theme = pendingTheme;
    pendingTheme = null;
    return nextTick();
  }
  void transitionTheme(commitPendingTheme);
}

async function transitionTheme(commit) {
  const root = document.documentElement;
  root.classList.add(THEME_TRANSITION_CLASS);
  try {
    await document.startViewTransition(commit).finished;
  } catch (error) {
    await commit();
    logger.warn("theme.transition.failed", error);
  } finally {
    root.classList.remove(THEME_TRANSITION_CLASS);
    clearThemeTransitionOrigin();
    themeTransitionActive = false;
  }
}

function resetPreferences() {
  if (resetRequest) return resetRequest;
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = 0;
  pendingTheme = null;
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
