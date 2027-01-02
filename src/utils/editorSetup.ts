import { autocompletion, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo } from "@codemirror/commands";
import {
  bidiIsolates,
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { lintGutter, lintKeymap } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { wordFallbackCompletion } from "./editorCompletions.ts";
import { syntaxErrorLinter } from "./editorDiagnostics.ts";

// basicSetup 会永久启用这两项高亮；单独拆出以放入可重配置的 compartment 按开关控制。
const activeLine = [highlightActiveLine(), highlightActiveLineGutter()];
export function activeLineExtension(enabled: boolean) {
  return enabled ? activeLine : [];
}

export const editorSetup = [
  lineNumbers(),
  highlightSpecialChars(),
  history(),
  foldGutter({ openText: "▾", closedText: "▸" }),
  lintGutter(),
  syntaxErrorLinter,
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  closeBrackets(),
  autocompletion(),
  wordFallbackCompletion,
  rectangularSelection(),
  crosshairCursor(),
  highlightSelectionMatches(),
  bidiIsolates(),
  EditorView.contentAttributes.of({
    spellcheck: "false",
    autocorrect: "off",
    autocapitalize: "off",
  }),
  keymap.of([
    ...closeBracketsKeymap,
    indentWithTab,
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    { key: "Ctrl-Shift-z", run: redo, preventDefault: true },
    ...foldKeymap,
    ...lintKeymap,
  ]),
];
