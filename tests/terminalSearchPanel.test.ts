import assert from "node:assert/strict";
import test from "node:test";
import { nextTick, reactive } from "vue";
import { useTerminalSearchPanel } from "../src/composables/useTerminalSearchPanel.ts";

type SearchOptions = Parameters<typeof useTerminalSearchPanel>[0];
type SearchAddon = NonNullable<ReturnType<SearchOptions["getSearchAddon"]>>;

function createSearchHarness({
  token = 0,
  visible = true,
  addon,
  getAddon,
  focusSearchInput,
}: {
  token?: number;
  visible?: boolean;
  addon?: SearchAddon | null;
  getAddon?: () => SearchAddon | null;
  focusSearchInput?: () => void;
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
  };
  const defaultAddon = {
    clearDecorations: () => state.clearCalls++,
    findNext: (term: string) => (state.nextCalls.push(term), true),
    findPrevious: () => true,
  };
  const searchAddon = addon === undefined ? defaultAddon : addon;
  const panel = useTerminalSearchPanel({
    getSearchRequest: () => props.searchRequest,
    consumeSearchRequest: () => {
      props.searchRequest = null;
    },
    t: (key) => key,
    focusTerminal: () => state.terminalFocusCalls++,
    focusSearchInput,
    isForegroundRuntime: () => props.visible,
    getSearchAddon: getAddon ?? (() => searchAddon),
    clearTerminalSelection: () => state.selectionClears++,
  });
  return { panel, props, state };
}

test("搜索命中与标签、重复打开保留查询补聚焦、关闭清理装饰/选区且未打开时 reset 无副作用", async () => {
  let inputFocus = 0;
  const { panel, state } = createSearchHarness({ focusSearchInput: () => inputFocus++ });
  panel.resetSearchState();
  assert.deepEqual([state.selectionClears, state.clearCalls], [0, 0]);
  assert.equal(panel.openSearchPanel(), true);
  await nextTick();
  panel.searchTerm.value = "needle";
  panel.runSearch();
  panel.setSearchResults({ resultIndex: 0, resultCount: 1 });
  assert.equal(panel.searchResultLabel.value, "1/1");
  assert.equal(panel.openSearchPanel(), true);
  assert.deepEqual([panel.searchTerm.value, inputFocus >= 1], ["needle", true]);
  panel.closeSearchPanel({ restoreFocus: false });
  assert.deepEqual(
    [
      panel.searchOpen.value,
      panel.searchTerm.value,
      panel.searchResultLabel.value,
      state.clearCalls,
      state.terminalFocusCalls,
    ],
    [false, "", "terminal.searchIdle", 2, 0],
  );
  assert.ok(state.selectionClears > 0);
});

test("空查询不搜索；编辑或清空查询立即清理旧高亮/选区并忽略迟到的旧结果", () => {
  const { panel, state } = createSearchHarness();
  panel.openSearchPanel();
  panel.runSearch();
  assert.deepEqual(
    [state.nextCalls.length, panel.searchResultLabel.value],
    [0, "terminal.searchIdle"],
  );
  panel.searchTerm.value = "abc";
  panel.runSearch();
  panel.setSearchResults({ resultIndex: 0, resultCount: 1 });
  assert.equal(panel.searchResultLabel.value, "1/1");
  const [c0, s0] = [state.clearCalls, state.selectionClears];
  panel.searchTerm.value = "";
  assert.deepEqual([state.clearCalls, state.selectionClears], [c0 + 1, s0 + 1]);
  panel.setSearchResults({ resultIndex: 0, resultCount: 5 });
  assert.equal(panel.searchResultLabel.value, "terminal.searchIdle");
  panel.runSearch();
  assert.deepEqual([state.clearCalls, ...state.nextCalls], [c0 + 1, "abc"]);
  panel.searchTerm.value = "second";
  assert.equal(panel.searchResultLabel.value, "terminal.searchNoResults");
  panel.setSearchResults({ resultIndex: 0, resultCount: 5 });
  assert.equal(panel.searchEmpty.value, true);
});

test("空白查询词原样传给 addon，命中索引 -1 且数量达上限时展示上限提示", () => {
  const { panel, state } = createSearchHarness();
  panel.openSearchPanel();
  panel.searchTerm.value = " ";
  panel.runSearch();
  assert.deepEqual(state.nextCalls, [" "]);
  panel.setSearchResults({ resultIndex: -1, resultCount: 1000 });
  assert.deepEqual(
    [panel.searchResultLabel.value, panel.searchEmpty.value],
    ["terminal.searchResultLimit", false],
  );
});

test("Esc/关闭按钮默认同步回焦前台终端，外部 dismiss({ restoreFocus: false }) 或后台关闭不抢焦", () => {
  const { panel, props, state } = createSearchHarness();
  panel.openSearchPanel();
  panel.closeSearchPanel({ restoreFocus: false });
  assert.equal(state.terminalFocusCalls, 0);
  panel.openSearchPanel();
  panel.closeSearchPanel({});
  panel.openSearchPanel();
  panel.closeSearchPanel(null);
  panel.openSearchPanel();
  panel.closeSearchPanel();
  assert.equal(state.terminalFocusCalls, 3); // 同步回焦，无延迟定时器窗口
  panel.openSearchPanel();
  props.visible = false;
  panel.closeSearchPanel();
  assert.equal(state.terminalFocusCalls, 3);
});

test("隐藏会话不消费搜索请求且切回不自动弹；addon 就绪后同步请求只消费一次且切走取消延迟聚焦", async () => {
  const hidden = createSearchHarness({ token: 1, visible: false });
  assert.equal(hidden.panel.syncSearchOpenRequest(), false);
  hidden.props.visible = true;
  await nextTick();
  assert.equal(hidden.panel.searchOpen.value, false);
  let addonReady: SearchAddon | null = null;
  const lateAddon = createSearchHarness({ token: 1, getAddon: () => addonReady });
  assert.equal(lateAddon.panel.searchOpen.value, false);
  addonReady = { clearDecorations() {} } as SearchAddon;
  assert.equal(lateAddon.panel.syncSearchOpenRequest(), true);
  assert.equal(lateAddon.props.searchRequest, null);
  let focused = 0;
  const late = createSearchHarness({ focusSearchInput: () => focused++ });
  late.props.searchRequest = { sessionId: "a" };
  await nextTick();
  late.props.visible = false;
  late.panel.resetSearchState();
  await nextTick();
  assert.deepEqual(
    [late.panel.searchOpen.value, focused, late.panel.syncSearchOpenRequest()],
    [false, 0, false],
  );
});
