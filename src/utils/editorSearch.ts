import { getSearchQuery, SearchQuery, setSearchQuery } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";

// 仅搜索条件变化时刷新高亮，替换文本在执行替换时才提交。
export function updateSearchQuery(
  view: EditorView,
  changes: Partial<
    Pick<SearchQuery, "search" | "replace" | "caseSensitive" | "regexp" | "wholeWord" | "literal">
  >,
) {
  const current = getSearchQuery(view.state);
  const currentRecord = current as unknown as Record<string, unknown>;
  const changesRecord = changes as Record<string, unknown>;
  if (Object.keys(changes).every((key) => currentRecord[key] === changesRecord[key])) return;
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...current, ...changes })) });
}
