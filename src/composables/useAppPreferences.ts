import { computed, effectScope, reactive, ref, watch } from "vue";
import { commitLocale, resolveLocale } from "../i18n/index.ts";
import { getPreferences, resetPreferencesStore, setPreference } from "../services/preferences.ts";
import { setWindowBackgroundColor } from "../services/system.ts";
import { cssColorToRgb } from "../utils/color.ts";
import { createLogger } from "../utils/logger.ts";
import { noop } from "../utils/noop.ts";
import { applyUiTheme, resolveEffectiveTheme, resolveUiThemeAttribute } from "../utils/uiThemes.ts";
import { createThemeTransitionRunner } from "../services/themeTransition.ts";

const logger = createLogger("frontend.preferences");

const PREFERENCES_SAVE_DEBOUNCE_MS = 300;

export const preferences = reactive<Record<string, any>>({});
const preferenceScope = effectScope(true);
let resetRequest: Promise<any> | null = null;
let windowBackgroundReady = false;
let preferencesSaveTimer = 0;
let persistedPreferenceSnapshot: Record<string, string> = {};
let initialPreferencesReady: Promise<void> | null = null;
let systemThemeQuery: MediaQueryList | null = null;
let stopSystemThemeListener: (() => void) | null = null;

const systemPrefersDark = ref(false);

function replacePreferenceState(next: Record<string, any>) {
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

function updateSystemThemePreference(
  event: { matches?: boolean } | null | undefined = systemThemeQuery,
) {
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

function applyUiFontSize(value: unknown) {
  const fontSize = Number(value);
  if (!Number.isFinite(fontSize)) {
    document.documentElement.style.removeProperty("--ui-font-size");
    return;
  }
  const normalized = Math.min(18, Math.max(12, fontSize));
  document.documentElement.style.setProperty("--ui-font-size", `${normalized}px`);
}

const themeTransition = createThemeTransitionRunner({
  applyTheme: () => {
    if (
      applyUiTheme(document.documentElement, resolvedTheme.value, activeUiTheme.value) &&
      windowBackgroundReady
    ) {
      syncWindowBackgroundColor();
    }
  },
  getSignature: () => `${resolvedTheme.value}\n${activeUiTheme.value}`,
});

/**
 * webview 默认背景在 resize 重绘间隙与页面绘制前可见，与 --bg-primary
 * 保持同步避免暗色/preset 主题下闪浅色。main.ts 在显窗前调用一次，内部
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

function applySavedPreferences(saved?: unknown) {
  const input = (saved && typeof saved === "object" ? saved : {}) as Record<string, any>;
  const next = { ...input, locale: resolveLocale(input.locale) };
  replacePreferenceState(next);
  persistedPreferenceSnapshot = Object.fromEntries(
    Object.entries(next).map(([key, value]) => [key, String(value)]),
  );
}

// 首次读取完成后才启动副作用。重置与普通编辑共用同一组监听器。
function watchPreferences() {
  const immediate = { immediate: true };
  themeTransition.applyInitial();
  watch([resolvedTheme, activeUiTheme], () => themeTransition.request(), { flush: "sync" });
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
  let saved: Record<string, any>;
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

function toggleTheme(event?: Event | { target?: unknown; currentTarget?: unknown }) {
  const cycle: Record<string, string> = { light: "dark", dark: "auto", auto: "light" };
  const current = preferences.theme;
  const next = cycle[current] ?? "light";
  logger.info("theme.toggle", { current, next });
  themeTransition.setOrigin(event);
  preferences.theme = next;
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
