import { getSearchQuery, SearchQuery, setSearchQuery } from "@codemirror/search";

// 仅搜索条件变化时刷新高亮，替换文本在执行替换时才提交。
export function updateSearchQuery(view, changes) {
  const current = getSearchQuery(view.state);
  if (Object.keys(changes).every((key) => current[key] === changes[key])) return;
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...current, ...changes })) });
}
