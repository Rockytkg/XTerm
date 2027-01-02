import assert from "node:assert/strict";
import test from "node:test";
import type { Terminal } from "@xterm/xterm";
import { parseFontFamilies } from "../src/services/terminalLigatures.ts";
import { TauriLigaturesAddon } from "../src/utils/terminal/addons/ligatures/TauriLigaturesAddon.ts";
import { LigatureMatcher } from "../src/utils/terminal/addons/ligatures/ligatureMatcher.ts";

async function flushAsyncWork() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

function createTerminal(fontFamily = '"Fira Code", monospace') {
  const joiners = new Map<number, (text: string) => unknown>();
  const refreshCalls: Array<[number, number]> = [];
  let nextId = 1;
  return {
    element: { style: { fontFeatureSettings: "initial" } },
    options: { fontFamily },
    rows: 24,
    registerCharacterJoiner: (handler: (text: string) => unknown) => {
      const id = nextId++;
      joiners.set(id, handler);
      return id;
    },
    deregisterCharacterJoiner: (id: number) => void joiners.delete(id),
    refresh: (start: number, end: number) => void refreshCalls.push([start, end]),
    join: (text: string) => [...joiners.values()][0]?.(text) || [],
    refreshCalls,
    joinerCount: () => joiners.size,
  };
}

test("连字匹配优先最长不重叠序列，且缓存区间逐次返回副本隔离调用方原地修改", () => {
  const matcher = new LigatureMatcher(["->", "-->", "==", "===", "fi", "="]);
  assert.deepEqual(matcher.findRanges("a-->b===fi"), [
    [1, 4],
    [5, 8],
    [8, 10],
  ]);
  assert.deepEqual(matcher.findRanges("plain text"), []);
  const m2 = new LigatureMatcher(["->"]);
  const a = m2.findRanges("x->y");
  a[0][0] = 99;
  a.shift();
  const b = m2.findRanges("x->y");
  assert.deepEqual(b, [[1, 3]]);
  b[0][1] = 0;
  assert.deepEqual(m2.findRanges("x->y"), [[1, 3]]);
});

test("addon 先用 fallback 连字，解析后替换并全视口刷新；空序列集禁用连字", async (t) => {
  const loading = Promise.withResolvers<string[]>();
  const terminal = createTerminal();
  const addon = new TauriLigaturesAddon({
    fallbackLigatures: ["-->"],
    loadLigatures: () => loading.promise,
  });
  t.after(() => addon.dispose());
  addon.activate(terminal as unknown as Terminal);
  assert.deepEqual(terminal.join("-->"), [[0, 3]]);
  assert.equal(terminal.element.style.fontFeatureSettings, '"calt" on');
  loading.resolve(["fi"]);
  await flushAsyncWork();
  assert.deepEqual(terminal.join("-->"), []);
  assert.deepEqual(terminal.join("fi"), [[0, 2]]);
  assert.deepEqual(terminal.refreshCalls, [[0, 23]]);
  const emptyTerminal = createTerminal();
  const emptyAddon = new TauriLigaturesAddon({ loadLigatures: async () => [] });
  t.after(() => emptyAddon.dispose());
  emptyAddon.activate(emptyTerminal as unknown as Terminal);
  await flushAsyncWork();
  assert.deepEqual(emptyTerminal.join("-->"), []);
});

test("只有最新字体家族的异步连字结果生效；dispose 恢复样式忽略迟到加载且未 open 激活抛错", async (t) => {
  const requests = new Map<string, PromiseWithResolvers<string[]>>();
  const terminal = createTerminal('"Font A"');
  const addon = new TauriLigaturesAddon({
    fallbackLigatures: ["-->"],
    loadLigatures: ({ fontFamily }) => {
      const d = Promise.withResolvers<string[]>();
      requests.set(fontFamily, d);
      return d.promise;
    },
  });
  t.after(() => addon.dispose());
  addon.activate(terminal as unknown as Terminal);
  await flushAsyncWork();
  terminal.options.fontFamily = '"Font B"';
  terminal.join("-->");
  await flushAsyncWork();
  requests.get('"Font B"')!.resolve(["=="]);
  await flushAsyncWork();
  requests.get('"Font A"')!.resolve(["fi"]);
  await flushAsyncWork();
  assert.deepEqual(terminal.join("fi"), []);
  assert.deepEqual(terminal.join("=="), [[0, 2]]);
  assert.equal(terminal.refreshCalls.length, 1);
  const late = Promise.withResolvers<string[]>();
  const lateTerminal = createTerminal();
  const lateAddon = new TauriLigaturesAddon({ loadLigatures: () => late.promise });
  lateAddon.activate(lateTerminal as unknown as Terminal);
  lateAddon.dispose();
  assert.deepEqual(
    [lateTerminal.joinerCount(), lateTerminal.element.style.fontFeatureSettings],
    [0, "initial"],
  );
  late.resolve(["fi"]);
  await flushAsyncWork();
  assert.equal(lateTerminal.refreshCalls.length, 0);
  assert.throws(
    () =>
      new TauriLigaturesAddon({ loadLigatures: async () => null }).activate(
        {} as unknown as Terminal,
      ),
    /before open/,
  );
});

test("CSS font family 解析保留引号内逗号并处理反斜杠转义与空项", () => {
  assert.deepEqual(parseFontFamilies('"My, Font", Fira\\ Code, monospace,,'), [
    "My, Font",
    "Fira Code",
    "monospace",
  ]);
});
