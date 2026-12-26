import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { githubDarkInit, githubLightInit } from "@uiw/codemirror-theme-github";

// 颜色全部走 data-editor-theme 作用域下的 token（见 tokens.scss）：
// 正文用 --bg-primary，行号/折叠/诊断栏与顶部工具栏、底部状态栏一致使用 --bg-secondary。
const surfaceSettings = {
  background: "var(--bg-primary)",
  foreground: "var(--text-primary)",
  gutterBackground: "var(--bg-secondary)",
  gutterForeground: "var(--text-tertiary)",
  gutterActiveForeground: "var(--accent)",
  caret: "var(--accent)",
  fontFamily: "var(--sftp-editor-font-family)",
  fontSize: "var(--sftp-editor-font-size)",
  lineHighlight: "color-mix(in srgb, var(--accent) 6%, transparent)",
  selection: "color-mix(in srgb, var(--accent) 25%, transparent)",
  selectionMatch: "color-mix(in srgb, var(--warning) 28%, transparent)",
};

const packagedThemes = {
  light: githubLightInit({ settings: surfaceSettings }),
  dark: githubDarkInit({ settings: surfaceSettings }),
};

export function editorThemeExtension(theme) {
  return theme === "dark" ? packagedThemes.dark : packagedThemes.light;
}

function markerSvg(markup) {
  return `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">${markup}</svg>`,
  )}")`;
}

const errorMarker = markerSvg('<circle cx="20" cy="20" r="13" fill="#e5534b"/>');
const warningMarker = markerSvg(
  '<path d="M20 7L35 33H5Z" fill="#d99626" stroke-linejoin="round"/>',
);

// 编辑器独立明暗模式时，组件内部通过 --bg-* / --text-* 继承对应作用域变量。
export const editorChromeTheme = Prec.high(
  EditorView.theme({
    "&": {
      minHeight: "0",
      backgroundColor: "var(--bg-primary)",
      color: "var(--text-primary)",
    },
    ".cm-scroller": {
      minHeight: "0",
      lineHeight: "1.65",
    },
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-content": {
      padding: "10px 0 14px",
      minHeight: "100%",
      caretColor: "var(--accent)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--accent)",
      borderLeftWidth: "2px",
    },
    ".cm-line": {
      padding: "0 14px 0 6px",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-secondary)",
      color: "var(--text-tertiary)",
      borderRight: "1px solid var(--border)",
      borderLeft: "none",
    },
    ".cm-gutter": {
      backgroundColor: "transparent",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      minWidth: "2.5ch",
      padding: "0 6px",
      textAlign: "center",
      fontVariantNumeric: "tabular-nums",
      fontSize: "0.9em",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "color-mix(in srgb, var(--accent) 11%, var(--bg-secondary))",
      color: "var(--accent)",
      fontWeight: "600",
    },
    // 折叠栏首项是 CodeMirror 用来测宽的隐藏占位符，后续行才可能有实际标记。
    ".cm-foldGutter:not(:has(> .cm-gutterElement:not(:first-child) > span))": {
      display: "none",
    },
    ".cm-gutter-lint:not(:has(.cm-lint-marker))": {
      display: "none",
    },
    ".cm-foldGutter .cm-gutterElement": {
      width: "20px",
      padding: "0",
      textAlign: "center",
      color: "var(--text-tertiary)",
    },
    ".cm-foldGutter span": {
      display: "inline-block",
      width: "100%",
      padding: "0",
      fontFamily: "sans-serif",
    },
    ".cm-foldGutter .cm-gutterElement:hover": {
      color: "var(--accent)",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--bg-secondary)",
      border: "1px solid var(--border)",
      color: "var(--text-secondary)",
      borderRadius: "4px",
      margin: "0 6px",
      padding: "0 6px",
      cursor: "pointer",
    },
    ".cm-gutter-lint": {
      width: "1.15em",
    },
    ".cm-gutter-lint .cm-gutterElement": {
      padding: "0.22em 0.05em",
    },
    ".cm-lint-marker": {
      width: "0.85em",
      height: "0.85em",
    },
    ".cm-lint-marker-error": {
      content: errorMarker,
    },
    ".cm-lint-marker-warning": {
      content: warningMarker,
    },
    ".cm-activeLine": {
      backgroundColor: "color-mix(in srgb, var(--accent) 6%, transparent)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "color-mix(in srgb, var(--warning) 28%, transparent)",
    },
    ".cm-matchingBracket": {
      backgroundColor: "color-mix(in srgb, var(--success) 20%, transparent)",
      outline: "1px solid color-mix(in srgb, var(--success) 48%, transparent)",
      borderRadius: "2px",
    },
    ".cm-nonmatchingBracket": {
      backgroundColor: "color-mix(in srgb, var(--danger) 18%, transparent)",
      color: "var(--danger)",
      outline: "1px solid color-mix(in srgb, var(--danger) 42%, transparent)",
    },
    ".cm-specialChar": {
      color: "var(--warning)",
      backgroundColor: "color-mix(in srgb, var(--warning) 12%, transparent)",
      borderRadius: "2px",
    },
    ".cm-searchMatch": {
      backgroundColor: "color-mix(in srgb, var(--warning) 30%, transparent)",
      outline: "1px solid color-mix(in srgb, var(--warning) 45%, transparent)",
      borderRadius: "2px",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "color-mix(in srgb, var(--accent) 36%, transparent)",
      outlineColor: "var(--accent)",
    },
    ".cm-tooltip": {
      backgroundColor: "var(--bg-secondary)",
      color: "var(--text-primary)",
      border: "1px solid var(--border)",
      borderRadius: "8px",
      boxShadow: "var(--shadow-md)",
      overflow: "hidden",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul": {
      fontFamily: "var(--sftp-editor-font-family)",
      maxHeight: "14em",
      maxWidth_fallback: "420px",
      maxWidth: "min(420px, 88cqi)",
      minWidth: "200px",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
      padding: "3px 8px",
      lineHeight: "1.45",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--accent-light)",
      color: "var(--text-primary)",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail": {
      color: "var(--text-secondary)",
    },
    ".cm-completionIcon": {
      color: "var(--text-tertiary)",
    },
    ".cm-completionMatchedText": {
      color: "var(--accent)",
      textDecoration: "none",
      fontWeight: "600",
    },
    ".cm-completionDetail": {
      color: "var(--text-tertiary)",
      fontSize: "0.86em",
      fontStyle: "normal",
    },
    ".cm-tooltip.cm-completionInfo": {
      padding: "8px 10px",
      fontFamily: "var(--font-sans)",
      fontSize: "12px",
      lineHeight: "1.55",
      color: "var(--text-secondary)",
    },
    "& .cm-snippetField": {
      backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)",
      borderRadius: "3px",
    },
    "& .cm-snippetFieldPosition": {
      borderLeftColor: "var(--accent)",
    },
    ".cm-diagnostic": {
      padding: "5px 10px",
      fontFamily: "var(--font-sans)",
      fontSize: "12px",
      lineHeight: "1.5",
    },
    ".cm-diagnostic-error": {
      borderLeft: "3px solid var(--danger)",
    },
    ".cm-diagnostic-warning": {
      borderLeft: "3px solid var(--warning)",
    },
    ".cm-diagnostic-info, .cm-diagnostic-hint": {
      borderLeft: "3px solid var(--info)",
    },
    ".cm-lintRange-error": {
      backgroundImage: "none",
      textDecorationLine: "underline",
      textDecorationStyle: "wavy",
      textDecorationColor: "var(--danger)",
      textUnderlineOffset: "3px",
    },
    ".cm-lintRange-warning": {
      backgroundImage: "none",
      textDecorationLine: "underline",
      textDecorationStyle: "wavy",
      textDecorationColor: "var(--warning)",
      textUnderlineOffset: "3px",
    },
    ".cm-lintRange-active": {
      backgroundColor: "color-mix(in srgb, var(--danger) 14%, transparent)",
    },
    ".cm-panels": {
      backgroundColor: "var(--bg-secondary)",
      color: "var(--text-primary)",
      fontFamily: "var(--font-sans)",
    },
    ".cm-panels-top": {
      borderBottom: "1px solid var(--border-light)",
    },
    ".cm-panels-bottom": {
      borderTop: "1px solid var(--border)",
    },
    ".cm-panel.cm-panel-lint ul": {
      fontSize: "12px",
      lineHeight: "1.5",
      padding: "4px",
    },
    ".cm-panel.cm-panel-lint ul li": {
      padding: "3px 6px",
      borderRadius: "4px",
    },
    ".cm-panel.cm-panel-lint ul li[aria-selected]": {
      backgroundColor: "var(--accent-light)",
      color: "var(--text-primary)",
    },
    ".cm-panel.cm-panel-lint ul li[aria-selected] u": {
      textDecoration: "none",
    },
    ".cm-dialog": {
      position: "relative",
      padding: "8px 38px 8px 12px",
      backgroundColor: "var(--bg-secondary)",
      color: "var(--text-primary)",
      fontFamily: "var(--font-sans)",
      fontSize: "12px",
    },
    ".cm-dialog form": {
      display: "flex",
      alignItems: "center",
      gap: "8px",
    },
    ".cm-dialog label": {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      fontSize: "12px",
      color: "var(--text-secondary)",
    },
    ".cm-dialog input.cm-textfield": {
      width: "150px",
      height: "26px",
      padding: "0 8px",
      border: "1px solid var(--border)",
      borderRadius: "5px",
      background: "var(--bg-primary)",
      color: "var(--text-primary)",
      font: "12px var(--sftp-editor-font-family)",
      outline: "none",
    },
    ".cm-dialog input.cm-textfield:focus": {
      borderColor: "var(--accent)",
    },
    ".cm-dialog .cm-button": {
      height: "26px",
      padding: "0 10px",
      border: "1px solid var(--accent)",
      borderRadius: "5px",
      background: "var(--accent)",
      color: "var(--bg-secondary)",
      font: "12px var(--font-sans)",
      cursor: "pointer",
    },
    ".cm-dialog-close": {
      top: "8px",
      right: "8px",
      width: "22px",
      height: "22px",
      padding: "0",
      border: "none",
      borderRadius: "4px",
      background: "transparent",
      color: "var(--text-secondary)",
      cursor: "pointer",
    },
    ".cm-dialog-close:hover": {
      backgroundColor: "var(--bg-tertiary)",
      color: "var(--text-primary)",
    },
  }),
);
