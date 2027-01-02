const EDITOR_THEME_MODES = ["follow", "light", "dark"] as const;
export type EditorThemeMode = (typeof EDITOR_THEME_MODES)[number];

export function normalizeEditorThemeMode(value: unknown): EditorThemeMode {
  return typeof value === "string" && (EDITOR_THEME_MODES as readonly string[]).includes(value)
    ? (value as EditorThemeMode)
    : "follow";
}

export function resolveEditorTheme(mode: unknown, appTheme: unknown): "light" | "dark" {
  const normalizedMode = normalizeEditorThemeMode(mode);
  if (normalizedMode === "light" || normalizedMode === "dark") return normalizedMode;
  return appTheme === "dark" ? "dark" : "light";
}
