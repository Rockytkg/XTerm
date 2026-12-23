import { computed, nextTick, reactive, ref, watch } from "vue";
import { commitLocale, loadLocaleMessages, resolveLocale } from "../i18n";
import { getPreferences, resetPreferencesStore, setPreference } from "../services/preferences";
import { setWindowBackgroundColor } from "../services/system";
import { cssColorToRgb } from "../utils/color";
import { createLogger } from "../utils/logger";
import { noop } from "../utils/noop";
import { motionEnabled, setMotionPreferenceEnabled } from "../utils/motion";
import { applyUiTheme, resolveEffectiveTheme, resolveUiThemeAttribute } from "../utils/uiThemes";

const logger = createLogger("frontend.preferences");

const PREFERENCES_SAVE_DEBOUNCE_MS = 300;
const THEME_TRANSITION_CLASS = "theme-transition-running";

export const preferences = reactive({});
let preferencesLoaded = false;
let windowBackgroundReady = false;
let preferencesSaveTimer = 0;
let persistedPreferenceSnapshot = {};
let themeTransitionActive = false;
let pendingTheme = null;
let localeApplySequence = 0;
let initialPreferencesReady = null;
let preferenceWatchersPaused = false;
let systemThemeQuery = null;
let stopSystemThemeListener = null;

const systemPrefersDark = ref(false);

function replacePreferenceState(next) {
  for (const key of Object.keys(preferences)) {
    if (!(key in next)) delete preferences[key];
  }
  Object.assign(preferences, next);
}

/**
 * Full serialization of every registered preference key — used to seed the
 * persisted snapshot at startup / reset.
 */
function serializedPreferenceSnapshot(source) {
  const snapshot = {};
  for (const [key, value] of Object.entries(source)) {
    snapshot[key] = String(value);
  }
  return snapshot;
}

/**
 * Compute which preferences have changed vs the last persisted snapshot,
 * and return only the changed entries.
 */
function computePreferenceChanges(source) {
  const changed = {};
  for (const [key, value] of Object.entries(source)) {
    const serialized = String(value);
    if (persistedPreferenceSnapshot[key] !== serialized) {
      changed[key] = serialized;
    }
  }
  return changed;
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

async function applyLocale(locale) {
  const resolvedLocale = resolveLocale(locale);
  const sequence = ++localeApplySequence;
  await loadLocaleMessages(resolvedLocale);
  if (sequence === localeApplySequence) {
    commitLocale(resolvedLocale);
    if (preferences.locale !== resolvedLocale) preferences.locale = resolvedLocale;
  }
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

async function applyPreferenceSideEffects(source) {
  setMotionPreferenceEnabled(source.enableAnimations);
  applyCurrentTheme();
  applyUiFontSize(source.uiFontSize);
  await applyLocale(source.locale).catch((error) => {
    logger.error("locale.apply.failed", error);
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

async function applySavedPreferences(normalized) {
  preferencesLoaded = false;
  preferenceWatchersPaused = true;
  try {
    replacePreferenceState(normalized);
    persistedPreferenceSnapshot = serializedPreferenceSnapshot(normalized);
    await applyPreferenceSideEffects(normalized);
  } finally {
    preferenceWatchersPaused = false;
    preferencesLoaded = true;
  }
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
  await applySavedPreferences(saved || {});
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

async function persistChanges(value) {
  const changes = Object.entries(computePreferenceChanges(value));
  await Promise.all(
    changes.map(async ([key, serialized]) => {
      try {
        await setPreference(key, serialized);
        persistedPreferenceSnapshot[key] = serialized;
      } catch (error) {
        logger.error("persist.failed", { key, error });
      }
    }),
  );
}

function schedulePreferenceSave(value) {
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = window.setTimeout(() => {
    preferencesSaveTimer = 0;
    pendingSave = pendingSave.then(() => persistChanges(value));
  }, PREFERENCES_SAVE_DEBOUNCE_MS);
}

const stopPreferencePersistenceWatch = watch(
  () => ({ ...preferences }),
  (value) => {
    if (preferencesLoaded) {
      schedulePreferenceSave(value);
    }
  },
  { flush: "post" },
);

const stopLocaleWatch = watch(
  () => preferences.locale,
  (locale) => {
    if (preferenceWatchersPaused || !preferencesLoaded) return;
    applyLocale(locale).catch((error) => {
      logger.error("locale.apply.failed", error);
    });
  },
);

const stopThemeWatch = watch([resolvedTheme, activeUiTheme], applyCurrentTheme);

const stopAnimationWatch = watch(
  () => preferences.enableAnimations,
  (enabled) => {
    if (!preferenceWatchersPaused && preferencesLoaded) setMotionPreferenceEnabled(enabled);
  },
);

const stopUiFontSizeWatch = watch(
  () => preferences.uiFontSize,
  (value) => {
    if (!preferenceWatchersPaused && preferencesLoaded) applyUiFontSize(value);
  },
);

export function useAppPreferences() {
  initializePreferences().catch(noop);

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

  async function resetPreferences() {
    window.clearTimeout(preferencesSaveTimer);
    preferencesSaveTimer = 0;
    preferencesLoaded = false;
    try {
      await pendingSave;
      const defaults = await resetPreferencesStore();
      await applySavedPreferences(defaults);
    } catch (error) {
      preferencesLoaded = true;
      schedulePreferenceSave({ ...preferences });
      throw error;
    }
  }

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
    stopPreferencePersistenceWatch();
    stopLocaleWatch();
    stopThemeWatch();
    stopAnimationWatch();
    stopUiFontSizeWatch();
    stopSystemThemeListener?.();
    window.clearTimeout(preferencesSaveTimer);
    preferencesSaveTimer = 0;
  });
}
