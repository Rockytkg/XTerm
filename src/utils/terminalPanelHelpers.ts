import { clampNumber } from "./numberPreference.ts";

export const TERMINAL_OUTPUT_WRITE_CHUNK_CHARS = 32 * 1024;
export const TERMINAL_FONT_SIZE_MIN = 8;
export const TERMINAL_FONT_SIZE_MAX = 36;
export const TERMINAL_SCROLLBACK_MIN = 100;
export const TERMINAL_SCROLLBACK_MAX = 30000;
export const TERMINAL_CURSOR_WIDTH_MIN = 1;
export const TERMINAL_CURSOR_WIDTH_MAX = 10;
export const HIGHLIGHT_MATCH_TEXT = "text";
const HIGHLIGHT_MATCH_REGEX = "regex";
const TERMINAL_CURSOR_STYLES = new Set(["block", "underline", "bar"]);
const TERMINAL_CURSOR_INACTIVE_STYLES = new Set(["outline", "block", "bar", "underline", "none"]);

export function normalizeHexColor(value: unknown, fallback = ""): string {
  const color = String(value || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : fallback;
}

export function normalizeHighlightMatchType(value: unknown): "text" | "regex" {
  return value === HIGHLIGHT_MATCH_REGEX ? HIGHLIGHT_MATCH_REGEX : HIGHLIGHT_MATCH_TEXT;
}

export function normalizeNumberOption(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return clampNumber(value, fallback, min, max, false);
}

export function normalizeIntegerOption(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return clampNumber(value, fallback, min, max, true);
}

export function normalizeCursorStyle(value: unknown): "block" | "underline" | "bar" {
  return typeof value === "string" && TERMINAL_CURSOR_STYLES.has(value)
    ? (value as "block" | "underline" | "bar")
    : "block";
}

export function normalizeCursorInactiveStyle(
  value: unknown,
): "outline" | "block" | "bar" | "underline" | "none" {
  return typeof value === "string" && TERMINAL_CURSOR_INACTIVE_STYLES.has(value)
    ? (value as "outline" | "block" | "bar" | "underline" | "none")
    : "outline";
}

export function fg(color: string): string {
  const red = parseInt(color.slice(1, 3), 16);
  const green = parseInt(color.slice(3, 5), 16);
  const blue = parseInt(color.slice(5, 7), 16);
  return `\x1b[38;2;${red};${green};${blue}m`;
}
