import { syntaxTree } from "@codemirror/language";
import { linter } from "@codemirror/lint";
import type { Diagnostic } from "@codemirror/lint";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

const MAX_SYNTAX_DIAGNOSTICS = 100;

// Lezer 的 error 节点经常嵌套或相邻出现；只取最外层并合并相邻区间，避免一个缺失括号刷出一排波浪线。
export function collectSyntaxDiagnostics(state: EditorState): Diagnostic[] {
  const length = state.doc.length;
  if (!length) return [];
  const message = state.phrase("Syntax error");
  const diagnostics: Diagnostic[] = [];

  const node = syntaxTree(state).cursor();
  do {
    if (!node.type.isError) continue;
    const from = Math.min(node.from, length - 1);
    const to = Math.max(node.to, from + 1);
    const previous = diagnostics.at(-1);
    if (previous && from <= previous.to) {
      previous.to = Math.max(previous.to, to);
    } else {
      diagnostics.push({ from, to, severity: "error", message });
      if (diagnostics.length === MAX_SYNTAX_DIAGNOSTICS) break;
    }
  } while (node.next(!node.type.isError));

  return diagnostics;
}

function diagnose(view: EditorView): Diagnostic[] {
  return collectSyntaxDiagnostics(view.state);
}

export const syntaxErrorLinter = linter(diagnose, {
  delay: 350,
  // 异步语言加载和切换界面语言都可能不修改文档。
  needsRefresh: ({ state, startState }) =>
    syntaxTree(state) !== syntaxTree(startState) ||
    state.phrase("Syntax error") !== startState.phrase("Syntax error"),
});
