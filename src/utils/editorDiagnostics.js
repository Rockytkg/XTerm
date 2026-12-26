import { syntaxTree } from "@codemirror/language";
import { Facet } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { linter } from "@codemirror/lint";

const MAX_SYNTAX_DIAGNOSTICS = 100;

// Lezer 的 error 节点经常嵌套或相邻出现；只取最外层并合并相邻区间，避免一个缺失括号刷出一排波浪线。
export function collectSyntaxDiagnostics(state) {
  const length = state.doc.length;
  if (!length) return [];
  const message = state.phrase("Syntax error");
  const diagnostics = [];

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

const scriptMode = Facet.define({ combine: (values) => values[0] });
const scriptWorker = ViewPlugin.fromClass(
  class {
    pending = [];

    check(state) {
      const { extension, scripting } = state.facet(scriptMode);
      try {
        if (!this.worker) {
          this.worker = new Worker(new URL("./scriptDiagnostics.worker.js", import.meta.url), {
            type: "module",
          });
          this.worker.onmessage = ({ data }) => this.pending.shift()(data);
          this.worker.onerror = () => this.destroy();
        }
        this.worker.postMessage({ text: state.doc.toString(), extension, scripting });
        return new Promise((resolve) => this.pending.push(resolve));
      } catch {
        this.destroy();
        return null;
      }
    }

    destroy() {
      this.worker?.terminate();
      this.worker = null;
      for (const resolve of this.pending.splice(0)) resolve(null);
    }
  },
);

export function scriptDiagnosticsExtension(name, scripting) {
  const extension = { JavaScript: "js", JSX: "jsx", TypeScript: "ts", TSX: "tsx" }[name];
  return extension ? [scriptMode.of({ extension, scripting }), scriptWorker] : [];
}

async function diagnose(view) {
  const { state } = view;
  const worker = view.plugin(scriptWorker);
  // 大文件保留增量语法检查，避免复制整个缓冲区并构建类型图。
  if (worker && state.doc.length && state.doc.length <= 512 * 1024) {
    const results = await worker.check(state);
    if (state.facet(scriptMode) !== view.state.facet(scriptMode)) return [];
    if (results) return results;
  }
  return collectSyntaxDiagnostics(state);
}

export const syntaxErrorLinter = linter(diagnose, {
  delay: 350,
  // 异步语言加载、后台解析和切换界面语言都可能不修改文档。
  needsRefresh: ({ state, startState }) =>
    state.facet(scriptMode) !== startState.facet(scriptMode) ||
    syntaxTree(state) !== syntaxTree(startState) ||
    state.phrase("Syntax error") !== startState.phrase("Syntax error"),
});
