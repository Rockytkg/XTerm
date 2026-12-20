const EDITOR_THEME_MODES = ["follow", "light", "dark"];

export function normalizeEditorThemeMode(value) {
  return EDITOR_THEME_MODES.includes(value) ? value : "follow";
}

export function resolveEditorTheme(mode, appTheme) {
  const normalizedMode = normalizeEditorThemeMode(mode);
  if (normalizedMode === "light" || normalizedMode === "dark") return normalizedMode;
  return appTheme === "dark" ? "dark" : "light";
}
