import assert from "node:assert/strict";
import test from "node:test";
import { nextTick, reactive } from "vue";
import { useTerminalSearchPanel } from "../src/composables/useTerminalSearchPanel.ts";

type SearchOptions = Parameters<typeof useTerminalSearchPanel>[0];
type SearchAddon = NonNullable<ReturnType<SearchOptions["getSearchAddon"]>>;
type SearchResultsListener = (result: { resultIndex: number; resultCount: number }) => void;

function createSearchHarness({
  token = 0,
  visible = true,
  addon = null,
  focusSearchInput = null,
}: {
  token?: number;
  visible?: boolean;
  addon?: SearchAddon | null;
  focusSearchInput?: (() => void) | null;
} = {}) {
  const props = reactive<{ searchRequest: { sessionId: string } | null; visible: boolean }>({
    searchRequest: token ? { sessionId: "a" } : null,
    visible,
  });
  const state = {
    clearCalls: 0,
    selectionClears: 0,
    terminalFocusCalls: 0,
    nextCalls: [] as string[],
    previousCalls: [] as string[],
  };
  let resultsListener: SearchResultsListener | null = null;
  const searchAddon = addon || {
    clearDecorations() {
      state.clearCalls += 1;
    },
    findNext(term: string) {
      state.nextCalls.push(term);
      resultsListener?.({ resultIndex: 0, resultCount: 1 });
      return true;
    },
    findPrevious(term: string) {
      state.previousCalls.push(term);
      resultsListener?.({ resultIndex: 0, resultCount: 1 });
      return true;
    },
  };
  const panel = useTerminalSearchPanel({
    getSearchRequest: () => props.searchRequest,
    consumeSearchRequest: () => {
      props.searchRequest = null;
    },
    t: (key) => key,
    focusTerminal: () => {
      state.terminalFocusCalls += 1;
    },
    focusSearchInput: focusSearchInput ?? undefined,
    isForegroundRuntime: () => props.visible,
    getSearchAddon: () => searchAddon,
    clearTerminalSelection: () => {
      state.selectionClears += 1;
    },
  });

  return {
    panel,
    props,
    searchAddon,
    state,
    setResultsListener(listener: SearchResultsListener) {
      resultsListener = listener;
    },
  };
}

test("search state cleanup removes decorations, selection and stale result state", () => {
  const harness = createSearchHarness();
  harness.panel.openSearchPanel();
  harness.panel.searchTerm.value = "needle";
  harness.setResultsListener(harness.panel.setSearchResults);

  harness.panel.runSearch();
  assert.equal(harness.panel.searchResultLabel.value, "1/1");

  harness.panel.closeSearchPanel();
  assert.equal(harness.panel.searchOpen.value, false);
  assert.equal(harness.panel.searchTerm.value, "");
  assert.equal(harness.panel.searchResultLabel.value, "terminal.searchIdle");
  // 修改查询、关闭各清理一次。
  assert.equal(harness.state.clearCalls, 2);
  // 关闭必须清掉 addon 为命中项设置的终端选区，否则最后命中处残留“高亮”
  assert.ok(harness.state.selectionClears > 0);
});

test("an empty query runs no search and leaves no paint behind", () => {
  const harness = createSearchHarness();
  harness.panel.openSearchPanel();
  harness.panel.searchTerm.value = "";

  harness.panel.runSearch();
  assert.equal(harness.state.nextCalls.length, 0);
  assert.equal(harness.panel.searchEmpty.value, false);
  assert.equal(harness.panel.searchResultLabel.value, "terminal.searchIdle");
});

test("editing a query immediately clears stale paint before the debounced search runs", () => {
  const harness = createSearchHarness();
  harness.panel.openSearchPanel();
  harness.setResultsListener(harness.panel.setSearchResults);

  harness.panel.searchTerm.value = "first";
  harness.panel.runSearch();
  assert.equal(harness.panel.searchResultLabel.value, "1/1");
  const clearCallsAfterSearch = harness.state.clearCalls;
  const selectionClearsAfterSearch = harness.state.selectionClears;

  // 输入新词但 debounced 搜索尚未执行：旧词高亮与命中选区必须立即消失，
  // 不能等到下一次 findNext 才被覆盖。
  harness.panel.searchTerm.value = "second";
  assert.equal(harness.panel.searchResultLabel.value, "terminal.searchNoResults");
  assert.equal(harness.state.clearCalls, clearCallsAfterSearch + 1);
  assert.equal(harness.state.selectionClears, selectionClearsAfterSearch + 1);
});

test("deleting the query text clears decorations and selection immediately", () => {
  const harness = createSearchHarness();
  harness.panel.openSearchPanel();
  harness.setResultsListener(harness.panel.setSearchResults);

  harness.panel.searchTerm.value = "abc";
  harness.panel.runSearch();
  const clearCallsAfterSearch = harness.state.clearCalls;
  const selectionClearsAfterSearch = harness.state.selectionClears;

  harness.panel.searchTerm.value = "";
  assert.equal(harness.state.clearCalls, clearCallsAfterSearch + 1);
  assert.equal(harness.state.selectionClears, selectionClearsAfterSearch + 1);

  // 空词触发的 runSearch 不再重复清理，也不执行搜索
  harness.panel.runSearch();
  assert.equal(harness.state.clearCalls, clearCallsAfterSearch + 1);
  assert.equal(harness.state.nextCalls.length, 1);
});

test("late results cannot restore a cleared or replaced query", () => {
  const { panel } = createSearchHarness();
  panel.openSearchPanel();
  panel.searchTerm.value = "first";
  panel.runSearch();
  panel.searchTerm.value = "";
  panel.setSearchResults({ resultIndex: 0, resultCount: 5 });
  assert.equal(panel.searchResultLabel.value, "terminal.searchIdle");
  panel.searchTerm.value = "second";
  panel.setSearchResults({ resultIndex: 0, resultCount: 5 });
  assert.equal(panel.searchEmpty.value, true);
});

test("search preserves whitespace and reports when the addon result limit is reached", () => {
  const harness = createSearchHarness();
  harness.panel.openSearchPanel();
  harness.panel.searchTerm.value = " ";
  harness.setResultsListener(harness.panel.setSearchResults);

  harness.panel.runSearch();

  assert.deepEqual(harness.state.nextCalls, [" "]);
  harness.panel.setSearchResults({ resultIndex: -1, resultCount: 1000 });
  assert.equal(harness.panel.searchResultLabel.value, "terminal.searchResultLimit");
  assert.equal(harness.panel.searchEmpty.value, false);
});

test("a search request received while hidden is consumed by the visible terminal only", async () => {
  const harness = createSearchHarness({ token: 1, visible: false });
  assert.equal(harness.panel.syncSearchOpenRequest(), false);
  assert.equal(harness.panel.searchOpen.value, false);

  harness.props.visible = true;
  await nextTick();

  assert.equal(harness.panel.searchOpen.value, false);
});

test("re-opening the search panel keeps the query and focuses the input", async () => {
  let focusCalls = 0;
  const harness = createSearchHarness({
    focusSearchInput: () => {
      focusCalls += 1;
    },
  });

  harness.panel.openSearchPanel();
  await nextTick();
  harness.panel.searchTerm.value = "needle";

  assert.equal(harness.panel.openSearchPanel(), true);
  assert.equal(harness.panel.searchTerm.value, "needle");
  assert.ok(focusCalls >= 2);
});

test("an initial search request can be synchronized after the addon is installed", () => {
  let searchAddon: SearchAddon | null = null;
  const props = reactive<{ searchRequest: { sessionId: string } | null; visible: boolean }>({
    searchRequest: { sessionId: "a" },
    visible: true,
  });
  const panel = useTerminalSearchPanel({
    getSearchRequest: () => props.searchRequest,
    consumeSearchRequest: () => {
      props.searchRequest = null;
    },
    t: (key) => key,
    focusTerminal: () => {},
    isForegroundRuntime: () => true,
    getSearchAddon: () => searchAddon,
    clearTerminalSelection: () => {},
  });

  assert.equal(panel.searchOpen.value, false);

  searchAddon = { clearDecorations() {} } as SearchAddon;
  assert.equal(panel.syncSearchOpenRequest(), true);
  assert.equal(panel.searchOpen.value, true);
});

test("定向搜索只消费一次，切走后不再执行延迟聚焦", async () => {
  let focused = 0;
  const { panel, props } = createSearchHarness({ focusSearchInput: () => focused++ });
  props.searchRequest = { sessionId: "a" };
  await nextTick();
  assert.equal(panel.searchOpen.value, true);
  assert.equal(props.searchRequest, null);
  props.visible = false;
  panel.resetSearchState();
  await nextTick();
  assert.equal(focused, 0);
  assert.equal(panel.syncSearchOpenRequest(), false);
});

test("未打开搜索时切换标签保留普通选区，不触发装饰清理", () => {
  const { panel, state } = createSearchHarness();
  panel.resetSearchState();
  assert.equal(state.selectionClears, 0);
  assert.equal(state.clearCalls, 0);
});

test("Esc/关闭按钮默认回焦终端，外部 dismiss 不抢焦点回终端", async () => {
  const harness = createSearchHarness();
  const { panel, state } = harness;

  panel.openSearchPanel();
  panel.searchTerm.value = "needle";
  panel.closeSearchPanel();
  assert.equal(panel.searchOpen.value, false);
  assert.equal(panel.searchTerm.value, "");
  await nextTick();
  assert.equal(state.terminalFocusCalls, 1);

  panel.openSearchPanel();
  panel.closeSearchPanel({ restoreFocus: false });
  assert.equal(panel.searchOpen.value, false);
  assert.equal(panel.searchTerm.value, "");
  await nextTick();
  assert.equal(state.terminalFocusCalls, 1);
});

test("closeSearchPanel 对空对象/非对象参数同步回焦，外部 dismiss 不回焦", async () => {
  const harness = createSearchHarness();
  const { panel, props, state } = harness;

  panel.openSearchPanel();
  panel.closeSearchPanel({});
  await nextTick();
  assert.equal(state.terminalFocusCalls, 1);

  panel.openSearchPanel();
  panel.closeSearchPanel(null as unknown as { restoreFocus?: boolean });
  await nextTick();
  assert.equal(state.terminalFocusCalls, 2);

  // 回焦同步完成，不留延迟回调，因此不存在“关闭后立即重开被旧回调抢焦”的窗口。
  panel.openSearchPanel();
  panel.closeSearchPanel();
  assert.equal(state.terminalFocusCalls, 3);
  panel.closeSearchPanel({ restoreFocus: false });
  await nextTick();
  assert.equal(state.terminalFocusCalls, 3);

  panel.openSearchPanel();
  props.visible = false;
  panel.closeSearchPanel();
  await nextTick();
  assert.equal(state.terminalFocusCalls, 3);
});
