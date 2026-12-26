import ts from "typescript";
import { Linter } from "eslint-linter-browserify";

const eslint = new Linter();
const rules = {
  "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  "no-unreachable": "error",
  "no-constant-condition": "warn",
  "no-dupe-keys": "error",
  "no-cond-assign": "error",
  "no-fallthrough": "error",
  "no-unsafe-finally": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  eqeqeq: ["warn", "smart"],
};

// 只分析当前缓冲区和内置声明，远程文件的依赖与项目配置不可用。
export function createScriptChecker(libraries) {
  const files = new Map(
    Object.entries(libraries).map(([path, text]) => [
      "/" + path.split("/").pop(),
      ts.ScriptSnapshot.fromString(text),
    ]),
  );
  let version = 0;
  let filename;
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.Preserve,
    allowJs: true,
    checkJs: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    strictNullChecks: true,
    types: [],
  };
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "/lib.es2022.full.d.ts",
    getScriptFileNames: () => [filename],
    getScriptVersion: (path) => (path === filename ? String(version) : "0"),
    getScriptSnapshot: (path) => files.get(path),
    fileExists: (path) => files.has(path),
    readFile: (path) => files.get(path)?.getText(0, files.get(path).getLength()),
  });

  return (text, extension, scripting = false) => {
    files.delete(filename);
    filename = "/editor." + extension;
    version++;
    files.set(filename, ts.ScriptSnapshot.fromString(text));
    const syntax = service.getSyntacticDiagnostics(filename);
    if (!text) return [];
    const results = [];
    const unused = new Set([6133, 6192, 6196, 6198]);
    const diagnostics = syntax.length ? syntax : service.getSemanticDiagnostics(filename);
    for (const item of diagnostics) {
      if (item.start == null || [2307, 2792, 7016].includes(item.code)) continue;
      if (scripting && [1108, 2304, 2552].includes(item.code)) continue;
      if (extension === "js" && unused.has(item.code)) continue;
      const from = Math.min(text.length - 1, item.start);
      results.push({
        from,
        to: Math.max(from + 1, item.start + item.length),
        severity: unused.has(item.code) ? "warning" : "error",
        message: ts.flattenDiagnosticMessageText(item.messageText, "\n"),
        source: "TS" + item.code,
      });
    }
    if (!syntax.length && (extension === "js" || extension === "jsx")) {
      // 内置脚本作为异步函数体执行，允许顶层 await 和 return。
      const input = scripting ? `async function run() {\n${text}\n}\nrun();` : text;
      const messages = eslint.verify(
        input,
        {
          languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
          rules: extension === "jsx" ? { ...rules, "no-unused-vars": "off" } : rules,
        },
        { allowInlineConfig: false },
      );
      const source = service.getProgram().getSourceFile(filename);
      const firstLine = scripting ? 2 : 1;
      for (const item of messages) {
        if (!item.ruleId || item.line < firstLine) continue;
        const from = source.getPositionOfLineAndCharacter(item.line - firstLine, item.column - 1);
        const to = item.endLine
          ? source.getPositionOfLineAndCharacter(item.endLine - firstLine, item.endColumn - 1)
          : from + 1;
        results.push({
          from,
          to,
          severity: item.severity === 2 ? "error" : "warning",
          message: item.message,
          source: "ESLint " + item.ruleId,
        });
      }
    }
    return results.slice(0, 100);
  };
}
