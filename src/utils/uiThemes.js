/**
 * UI theme presets ("skins") applied on top of the base light/dark tokens.
 *
 * A preset is selected independently for light and dark mode; the resolved
 * preset for the current effective mode is exposed to CSS as the
 * `data-ui-theme` attribute on <html> (`"<preset>-<mode>"`), so a preset can
 * ship distinct light and dark palettes.
 */

const UI_THEME_PRESETS = ["default", "solarized", "github"];

export function normalizeUiThemePreset(value) {
  return UI_THEME_PRESETS.includes(value) ? value : "default";
}

export function resolveUiThemeAttribute(preset, mode) {
  const normalized = normalizeUiThemePreset(preset);
  if (normalized === "default") return "";
  return `${normalized}-${mode === "dark" ? "dark" : "light"}`;
}

export function resolveEffectiveTheme(theme, prefersDark) {
  return theme === "dark" || (theme === "auto" && prefersDark) ? "dark" : "light";
}

// 自动模式也写入实际明暗值，保证原生控件、组件和预设在同一轮更新。
export function applyUiTheme(root, mode, attribute) {
  const { dataset } = root;
  if (dataset.theme === mode && (dataset.uiTheme ?? "") === attribute) return false;
  if (dataset.theme !== mode) dataset.theme = mode;
  if (attribute) dataset.uiTheme = attribute;
  else if (dataset.uiTheme !== undefined) delete dataset.uiTheme;
  return true;
}
