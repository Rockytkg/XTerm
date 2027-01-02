import assert from "node:assert/strict";
import test from "node:test";
import { documentSearch } from "../src/components/sftp/documentSearch.ts";
import type { DocumentSearchMatches } from "../src/components/sftp/documentSearch.ts";
import { enhanceMarkdownContent } from "../src/components/sftp/markdownEnhancements.ts";

test("首次反向搜索定位最后一处，忽略代码行号和工具栏，重复导航复用索引", (t) => {
  const globalRef = globalThis as unknown as { NodeFilter?: unknown };
  const original = globalRef.NodeFilter;
  globalRef.NodeFilter = { SHOW_TEXT: 4 };
  t.after(() => {
    if (original === undefined) delete globalRef.NodeFilter;
    else globalRef.NodeFilter = original;
  });
  let walks = 0;
  let offset: number | undefined;
  const selection = { removeAllRanges() {}, addRange() {} };
  const doc = {
    getSelection: () => selection,
    createRange: () => ({ setStart: (_: unknown, i: number) => (offset = i), setEnd() {} }),
    createTreeWalker() {
      walks++;
      const nodes = ["span", "div", null].map((localName) => ({
        data: "1 1",
        parentElement: { closest: () => localName && { localName } },
      }));
      return { nextNode: () => nodes.shift() };
    },
  };
  let result: DocumentSearchMatches | undefined;
  const search = documentSearch(
    { ownerDocument: doc, contains: () => false } as unknown as HTMLElement,
    (v) => (result = v),
  );
  search("1", -1);
  assert.deepEqual(result, { current: 2, total: 2 });
  assert.equal(offset, 2);
  search("1", 1);
  assert.equal(offset, 0);
  assert.equal(walks, 1);
  search("", 0);
  assert.deepEqual(result, { current: 0, total: 0 });
});

test("Markdown 图片进入预加载区域后才读取，关闭后丢弃在途结果", async (t) => {
  const globalRef = globalThis as unknown as { IntersectionObserver?: unknown };
  const original = globalRef.IntersectionObserver;
  let notify!: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void;
  let observed: unknown;
  globalRef.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      notify = callback as unknown as typeof notify;
    }
    observe(img: unknown) {
      observed = img;
    }
    unobserve() {
      observed = null;
    }
    disconnect() {
      observed = null;
    }
  };
  t.after(() => {
    if (original === undefined) delete globalRef.IntersectionObserver;
    else globalRef.IntersectionObserver = original;
  });
  const img = { dataset: { src: "a%20b.png" } };
  const root = {
    querySelectorAll: (selector: string) => (selector === "img" ? [img] : []),
    addEventListener() {},
  };
  const controller = new AbortController();
  const requests: string[] = [];
  enhanceMarkdownContent(root as unknown as HTMLElement, {
    signal: controller.signal,
    loadImage(path) {
      requests.push(path);
      return "blob:test";
    },
  });
  assert.equal(observed, img);
  notify([{ target: img, isIntersecting: false }]);
  assert.deepEqual(requests, []);
  notify([{ target: img, isIntersecting: true }]);
  assert.equal(observed, null);
  assert.deepEqual(requests, ["a b.png"]);
  controller.abort();
  await Promise.resolve();
  assert.equal((img as { src?: string }).src, undefined);
});
