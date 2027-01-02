import { completeAnyWord } from "@codemirror/autocomplete";
import type { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";

// 仅在当前语言没有注册任何 autocomplete 源时（如 Shell、INI 等 legacy 模式），
// 回退到文档内已有单词补全，避免与语言关键字/成员补全重复或冲突。
export function wordFallbackSource(context: CompletionContext) {
  const sources = context.state.languageDataAt("autocomplete", context.pos) as unknown[];
  if (
    sources.some((source) =>
      Array.isArray(source) ? source.length : source !== wordFallbackSource,
    )
  )
    return null;
  return completeAnyWord(context);
}

export const wordFallbackCompletion = EditorState.languageData.of(() => [
  { autocomplete: wordFallbackSource },
]);
