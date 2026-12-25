import assert from "node:assert/strict";
import test from "node:test";
import { documentSearch } from "../src/components/sftp/documentSearch.js";
import { enhanceMarkdownContent } from "../src/components/sftp/markdownEnhancements.js";

test("首次反向搜索定位最后一处，忽略代码行号和工具栏，重复导航复用索引", (t) => {
  const original = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  t.after(() => {
    if (original === undefined) delete globalThis.NodeFilter;
    else globalThis.NodeFilter = original;
  });
  let walks = 0;
  let offset;
  const selection = { removeAllRanges() {}, addRange() {} };
  const doc = {
    getSelection: () => selection,
    createRange: () => ({ setStart: (_, i) => (offset = i), setEnd() {} }),
    createTreeWalker() {
      walks++;
      const nodes = ["span", "div", null].map((localName) => ({
        data: "1 1",
        parentElement: { closest: () => localName && { localName } },
      }));
      return { nextNode: () => nodes.shift() };
    },
  };
  let result;
  const search = documentSearch({ ownerDocument: doc, contains: () => false }, (v) => (result = v));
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
  const original = globalThis.IntersectionObserver;
  let notify;
  let observed;
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      notify = callback;
    }
    observe(img) {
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
    if (original === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = original;
  });
  const img = { dataset: { src: "a%20b.png" } };
  const root = {
    querySelectorAll: (selector) => (selector === "img" ? [img] : []),
    addEventListener() {},
  };
  const controller = new AbortController();
  const requests = [];
  enhanceMarkdownContent(root, {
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
  assert.equal(img.src, undefined);
});
