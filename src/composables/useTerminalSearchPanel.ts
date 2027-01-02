import { computed, nextTick, ref, watch } from "vue";

const SEARCH_DECORATIONS = Object.freeze({
  matchBackground: "oklch(0.82 0.14 82)",
  matchBorder: "oklch(0.72 0.15 70)",
  matchOverviewRuler: "oklch(0.72 0.15 70)",
  activeMatchBackground: "oklch(0.62 0.18 258)",
  activeMatchBorder: "oklch(0.53 0.18 260)",
  activeMatchColorOverviewRuler: "oklch(0.53 0.18 260)",
});

const EMPTY_SEARCH_RESULT = Object.freeze({ resultIndex: -1, resultCount: 0 });

export function useTerminalSearchPanel({
  getSearchRequest,
  consumeSearchRequest,
  t,
  focusTerminal,
  focusSearchInput,
  isForegroundRuntime,
  getSearchAddon,
  clearTerminalSelection,
}: {
  getSearchRequest: () => unknown;
  consumeSearchRequest: () => void;
  t: (key: string, params?: Record<string, unknown>) => string;
  focusTerminal: () => void;
  focusSearchInput?: () => void;
  isForegroundRuntime: () => boolean;
  getSearchAddon: () =>
    | {
        clearDecorations: () => void;
        findPrevious: (term: string, options?: any) => unknown;
        findNext: (term: string, options?: any) => unknown;
      }
    | null
    | undefined;
  clearTerminalSelection: () => void;
}) {
  const searchOpen = ref(false);
  const searchTerm = ref("");
  const searchResult = ref<{ resultIndex: number; resultCount: number }>(EMPTY_SEARCH_RESULT);
  let searchQueryActive = false;

  const searchResultLabel = computed(() => {
    if (!searchTerm.value) return t("terminal.searchIdle");
    if (searchResult.value.resultCount <= 0) {
      return t("terminal.searchNoResults");
    }
    if (searchResult.value.resultIndex < 0) {
      return t("terminal.searchResultLimit", { count: searchResult.value.resultCount });
    }
    return `${searchResult.value.resultIndex + 1}/${searchResult.value.resultCount}`;
  });

  // 与 searchResultLabel 的“无结果”分支同条件，供模板作状态判据，避免比对渲染文案。
  const searchEmpty = computed(
    () => Boolean(searchTerm.value) && searchResult.value.resultCount <= 0,
  );

  function setSearchResults(result: { resultIndex: number; resultCount: number }) {
    // 查询变化后，忽略上次搜索迟到的增量结果。
    if (!searchQueryActive) return;
    searchResult.value = result;
  }

  watch(
    searchTerm,
    () => {
      // 输入变化时立即清理旧高亮。clearDecorations 不会清除命中选区。
      searchQueryActive = false;
      searchResult.value = EMPTY_SEARCH_RESULT;
      getSearchAddon()?.clearDecorations();
      clearTerminalSelection();
    },
    { flush: "sync" },
  );

  function resetSearchState() {
    if (!searchOpen.value) return;
    searchOpen.value = false;
    // 非空查询的同步 watcher 已负责清理高亮与选区。
    searchTerm.value = "";
  }

  function openSearchPanel() {
    if (!isForegroundRuntime() || !getSearchAddon()) return false;
    if (searchOpen.value) {
      // 面板已打开时重复触发（再次 Ctrl+F / 菜单）：只把焦点带回输入框，
      // 不清空用户正在使用的查询词。
      focusSearchInput?.();
      return true;
    }
    searchOpen.value = true;
    nextTick(() => {
      if (searchOpen.value && isForegroundRuntime()) focusSearchInput?.();
    });
    return true;
  }

  function closeSearchPanel(options?: { restoreFocus?: boolean } | null) {
    resetSearchState();
    if (options?.restoreFocus !== false && isForegroundRuntime()) focusTerminal();
  }

  function runSearch({ previous = false }: { previous?: boolean } = {}) {
    const term = searchTerm.value;
    if (!term || !searchOpen.value) return;
    const searchAddon = getSearchAddon();
    if (!searchAddon) return;

    searchQueryActive = true;
    const options = {
      decorations: SEARCH_DECORATIONS,
    };
    if (previous) searchAddon.findPrevious(term, options);
    else searchAddon.findNext(term, options);
  }

  // 新挂载的面板在 addon 安装后同步一次。后续只响应新的定向请求。
  function syncSearchOpenRequest() {
    if (!getSearchRequest() || !openSearchPanel()) return false;
    consumeSearchRequest();
    return true;
  }

  watch(getSearchRequest, syncSearchOpenRequest);

  return {
    closeSearchPanel,
    openSearchPanel,
    resetSearchState,
    runSearch,
    searchEmpty,
    searchOpen,
    searchResultLabel,
    searchTerm,
    setSearchResults,
    syncSearchOpenRequest,
  };
}
