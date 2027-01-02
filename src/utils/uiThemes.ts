/**
 * 叠加在基础明暗 token 之上的 UI 主题预设（皮肤）。
 *
 * 亮色与暗色模式各自独立选择预设；当前生效模式对应的预设通过 `<html>` 上的
 * `data-ui-theme` 属性（`"<preset>-<mode>"`）暴露给 CSS，使预设可提供不同的明暗配色。
 */

const UI_THEME_PRESETS = ["default", "solarized", "github"];

export function normalizeUiThemePreset(value: unknown): string {
  return typeof value === "string" && UI_THEME_PRESETS.includes(value) ? value : "default";
}

export function resolveUiThemeAttribute(preset: unknown, mode: unknown): string {
  const normalized = normalizeUiThemePreset(preset);
  if (normalized === "default") return "";
  return `${normalized}-${mode === "dark" ? "dark" : "light"}`;
}

export function resolveEffectiveTheme(theme: unknown, prefersDark: unknown): "dark" | "light" {
  return theme === "dark" || (theme === "auto" && prefersDark) ? "dark" : "light";
}

// 自动模式也写入实际明暗值，保证原生控件、组件和预设在同一轮更新。
export function applyUiTheme(
  root: { dataset: Record<string, string | undefined> },
  mode: string,
  attribute: string,
): boolean {
  const { dataset } = root;
  if (dataset.theme === mode && (dataset.uiTheme ?? "") === attribute) return false;
  if (dataset.theme !== mode) dataset.theme = mode;
  if (attribute) dataset.uiTheme = attribute;
  else if (dataset.uiTheme !== undefined) delete dataset.uiTheme;
  return true;
}
