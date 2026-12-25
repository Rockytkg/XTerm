import { EditorView } from "@codemirror/view";
import { githubDarkInit, githubLightInit } from "@uiw/codemirror-theme-github";

// 由 GitHub 主题统一生成基础样式，字体缩放和配色通过 CSS 变量实时更新。
const sharedSettings = {
  background: "var(--editor-surface)",
  caret: "var(--text-terminal)",
  fontFamily: "var(--sftp-editor-font-family)",
  fontSize: "var(--sftp-editor-font-size)",
  foreground: "var(--text-terminal)",
  gutterBackground: "var(--editor-gutter)",
  gutterForeground: "var(--text-terminal-dim)",
  lineHighlight: "var(--editor-line)",
};

const packagedThemes = {
  light: githubLightInit({
    settings: {
      ...sharedSettings,
      selection: "color-mix(in oklch, var(--accent) 28%, transparent)",
      selectionMatch: "color-mix(in oklch, var(--warning) 32%, transparent)",
    },
  }),
  dark: githubDarkInit({
    settings: {
      ...sharedSettings,
      selection: "color-mix(in oklch, var(--accent) 32%, transparent)",
      selectionMatch: "color-mix(in oklch, var(--warning) 30%, transparent)",
    },
  }),
};

export function editorThemeExtension(theme) {
  return theme === "dark" ? packagedThemes.dark : packagedThemes.light;
}

// CodeMirror 注入的无层样式优先于项目 SCSS，在这里补充主题未覆盖的细节。
export const editorChromeTheme = EditorView.theme({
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
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "calc(2ch + 20px)",
    padding: "0 10px",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-lineNumbers .cm-activeLineGutter": {
    color: "var(--text-terminal)",
    boxShadow: "inset 2px 0 var(--accent)",
  },
  ".cm-gutters": {
    borderRight: "1px solid var(--border-light)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklch, var(--success-bg) 72%, transparent)",
    outline: "1px solid color-mix(in oklch, var(--success) 36%, transparent)",
  },
  ".cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in oklch, var(--danger-bg) 72%, transparent)",
    color: "var(--danger)",
    outline: "1px solid color-mix(in oklch, var(--danger) 42%, transparent)",
  },
  ".cm-diagnostic": {
    textDecorationColor: "var(--danger)",
  },
  ".cm-panels": {
    border: "0",
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontFamily: "var(--font-sans)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklch, var(--warning) 32%, transparent)",
    outline: "1px solid color-mix(in oklch, var(--warning) 42%, transparent)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in oklch, var(--accent) 38%, transparent)",
    outlineColor: "var(--accent)",
  },
});
