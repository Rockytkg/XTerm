import { getTerminalTheme } from "../terminalColors.ts";
import {
  TERMINAL_CURSOR_WIDTH_MAX,
  TERMINAL_CURSOR_WIDTH_MIN,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_SCROLLBACK_MAX,
  TERMINAL_SCROLLBACK_MIN,
  normalizeCursorInactiveStyle,
  normalizeCursorStyle,
  normalizeIntegerOption,
  normalizeNumberOption,
} from "../terminalPanelHelpers.ts";

const TERMINAL_FONT_FALLBACKS = [
  "Cascadia Code",
  "JetBrains Mono",
  "Fira Code",
  "Consolas",
  "Menlo",
  "DejaVu Sans Mono",
  "Liberation Mono",
  "monospace",
];

export function createXtermOptions(props: Record<string, any>, isForegroundRuntime: boolean) {
  return {
    allowProposedApi: true,
    allowTransparency: false,
    altClickMovesCursor: props.terminalAltClickMovesCursor,
    convertEol: false,
    cursorBlink: props.terminalCursorBlink && isForegroundRuntime,
    cursorInactiveStyle: normalizeCursorInactiveStyle(props.terminalCursorInactiveStyle),
    cursorStyle: normalizeCursorStyle(props.terminalCursorStyle),
    cursorWidth: normalizeIntegerOption(
      props.terminalCursorWidth,
      1,
      TERMINAL_CURSOR_WIDTH_MIN,
      TERMINAL_CURSOR_WIDTH_MAX,
    ),
    customGlyphs: props.terminalCustomGlyphs,
    drawBoldTextInBrightColors: props.terminalDrawBoldTextInBrightColors,
    fastScrollSensitivity: normalizeNumberOption(props.terminalFastScrollSensitivity, 5, 1, 20),
    fontFamily: terminalFontFamily(props.terminalFontFamily),
    fontSize: normalizeIntegerOption(
      props.terminalFontSize,
      16,
      TERMINAL_FONT_SIZE_MIN,
      TERMINAL_FONT_SIZE_MAX,
    ),
    letterSpacing: 0,
    lineHeight: normalizeNumberOption(props.terminalLineHeight, 1, 1, 2),
    macOptionClickForcesSelection: props.terminalMacOptionClickForcesSelection,
    macOptionIsMeta: props.terminalMacOptionIsMeta,
    minimumContrastRatio: normalizeNumberOption(props.terminalMinimumContrastRatio, 1, 1, 21),
    rescaleOverlappingGlyphs: props.terminalRescaleOverlappingGlyphs,
    rightClickSelectsWord: props.terminalRightClickSelectsWord,
    scrollback: normalizeIntegerOption(
      props.terminalScrollback,
      9001,
      TERMINAL_SCROLLBACK_MIN,
      TERMINAL_SCROLLBACK_MAX,
    ),
    scrollOnEraseInDisplay: props.terminalScrollOnEraseInDisplay,
    scrollOnUserInput: props.terminalScrollOnUserInput,
    scrollSensitivity: normalizeNumberOption(props.terminalScrollSensitivity, 1, 0.1, 10),
    scrollbar: {
      width: 8,
    },
    smoothScrollDuration: normalizeIntegerOption(props.terminalSmoothScrollDuration, 0, 0, 1000),
    theme: getTerminalTheme(props.terminalTheme),
    windowOptions: {
      getCellSizePixels: false,
      getWinSizeChars: false,
      getWinSizePixels: false,
    },
  };
}

export function terminalFontFamily(fontFamily: unknown): string {
  // 用户可填逗号分隔的字体列表；按逗号拆开后逐项加引号，否则整串会被当成
  // 一个不存在的字体名。
  const explicitNames = String(fontFamily || "")
    .split(",")
    .map((name) => name.trim().replace(/^["']|["']$/gu, ""))
    .filter(Boolean);
  return [...explicitNames, ...TERMINAL_FONT_FALLBACKS]
    .map((name) => (name === "monospace" ? name : `"${name}"`))
    .join(", ");
}
