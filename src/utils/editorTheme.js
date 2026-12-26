import { EditorView } from "@codemirror/view";
import { githubDarkInit, githubLightInit } from "@uiw/codemirror-theme-github";

// 固定行号栏需要不透明底色，否则横向滚动时正文会透到行号下方。
function editorSurface(background) {
  return {
    background,
    gutterBackground: background,
    fontFamily: "var(--sftp-editor-font-family)",
    fontSize: "var(--sftp-editor-font-size)",
  };
}

const packagedThemes = {
  light: githubLightInit({
    settings: {
      ...editorSurface("#fafafb"),
      caret: "#1f2328",
      gutterForeground: "#747983",
      gutterActiveForeground: "#24292f",
      lineHighlight: "rgba(45, 55, 72, 0.045)",
      selection: "rgba(54, 136, 255, 0.24)",
      selectionMatch: "rgba(54, 136, 255, 0.14)",
    },
  }),
  dark: githubDarkInit({
    settings: {
      ...editorSurface("#1d2026"),
      caret: "#f0f6fc",
      gutterForeground: "#8b949e",
      gutterActiveForeground: "#e6edf3",
      lineHighlight: "rgba(255, 255, 255, 0.045)",
      selection: "rgba(65, 139, 255, 0.36)",
      selectionMatch: "rgba(65, 139, 255, 0.19)",
    },
  }),
};

export function editorThemeExtension(theme) {
  return theme === "dark" ? packagedThemes.dark : packagedThemes.light;
}

// CodeMirror 注入的无层样式优先于项目 SCSS，在这里补充主题未覆盖的细节。
export const editorChromeTheme = EditorView.theme({
  "&": { minHeight: "0" },
  ".cm-scroller": {
    minHeight: "0",
    lineHeight: "1.6",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-content": {
    padding: "10px 0",
    minHeight: "100%",
  },
  ".cm-line": {
    padding: "0 12px",
  },
  ".cm-gutters": { border: "none" },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "calc(2ch + 20px)",
    padding: "0 10px",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklch, #3fb950 20%, transparent)",
    outline: "1px solid color-mix(in oklch, #3fb950 50%, transparent)",
  },
  ".cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in oklch, #f85149 20%, transparent)",
    color: "#e5534b",
    outline: "1px solid color-mix(in oklch, #e5534b 42%, transparent)",
  },
  ".cm-diagnostic": {
    textDecorationColor: "#e5534b",
  },
  ".cm-panels": {
    border: "0",
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontFamily: "var(--font-sans)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklch, #e3ad35 32%, transparent)",
    outline: "1px solid color-mix(in oklch, #e3ad35 42%, transparent)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in oklch, #388bfd 38%, transparent)",
    outlineColor: "#388bfd",
  },
});
