import assert from "node:assert/strict";
import test from "node:test";
import { ref, shallowReactive } from "vue";
import { useSftpVisibleRows } from "../src/composables/useSftpVisibleRows.ts";

function files(count: number) {
  return Array.from({ length: count }, (_, index) => ({ path: "/file-" + index }));
}

test("虚拟列表从 1000 行收缩到 100 行时 clamp 滚动起点且保留可见行", () => {
  const props = shallowReactive({ filteredRemoteFiles: files(1000) });
  const { visibleRange, visibleRows } = useSftpVisibleRows(props, ref(1000 * 34), ref(340));
  assert.equal(visibleRange.value.end, 1000);
  props.filteredRemoteFiles = files(100);
  assert.deepEqual(visibleRange.value, { start: 75, end: 100, top: 75 * 34, bottom: 0 });
  assert.equal(visibleRows.value[0].key, "/file-75");
});

test("虚拟滚动只读取窗口中的文件，同一行内滚动复用结果", () => {
  let reads = 0;
  const entries = new Proxy(files(10000), {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return target[key as unknown as number];
    },
  });
  const props = shallowReactive<{
    filteredRemoteFiles: { path: string }[];
    parentDirectoryEntry: { path: string };
    creatingEntry: boolean;
    loading?: boolean;
  }>({
    filteredRemoteFiles: entries,
    parentDirectoryEntry: { path: "/" },
    creatingEntry: true,
  });
  const scroll = ref(0);
  const { visibleRows } = useSftpVisibleRows(props, scroll, ref(340));
  const initial = visibleRows.value;
  assert.deepEqual(
    initial.slice(0, 3).map((row) => row.key),
    ["parent", "creating", "/file-0"],
  );
  assert.equal(reads, 23);
  scroll.value = 12;
  assert.equal(visibleRows.value, initial);
  scroll.value = 34 * 100;
  assert.equal(visibleRows.value[0].key, "/file-90");
  assert.equal(reads, 48);
  props.loading = true;
  assert.deepEqual(visibleRows.value, []);
  assert.equal(reads, 48);
});
