import assert from "node:assert/strict";
import test from "node:test";
import { buildLineNumbers } from "../src/components/sftp/codeLines.js";
import { renderMarkdown } from "../src/components/sftp/markdownPreview.js";
import { isAllowedDocumentClass } from "../src/components/sftp/renderDocument.js";
import { enhanceMarkdownContent } from "../src/components/sftp/markdownEnhancements.js";

function decodeEntities(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function extractCodeText(html) {
  const match = /<pre><code[^>]*>([\s\S]*)<\/code><\/pre>/.exec(html);
  assert.ok(match, "expected a highlighted code block");
  const inner = match[1];
  assert.ok(!/<(?!span\b|\/span>)/.test(inner), "code block contains unexpected HTML tags");
  return decodeEntities(inner.replaceAll(/<\/?span[^>]*>/g, ""));
}

test("行号生成忽略末尾换行并按总行数补齐位数", () => {
  assert.deepEqual(buildLineNumbers("a\nb\n"), { numbers: "1\n2", count: 2, digits: 1 });
  assert.equal(buildLineNumbers("x\n".repeat(12) + "y\n").digits, 2);
  assert.equal(buildLineNumbers("x\n".repeat(105) + "y\n").count, 106);
  assert.equal(buildLineNumbers("a\r\nb").numbers, "1\n2");
  assert.deepEqual(buildLineNumbers(""), { numbers: "1", count: 1, digits: 1 });
  assert.deepEqual(buildLineNumbers("\n"), { numbers: "1", count: 1, digits: 1 });
});

test("代码高亮往返保留原文，HTML 片段与标签字符串不被当作标签过滤", async () => {
  const code = [
    'const html = "<script>alert(1)</script><div class=\\"tok-key\\">&amp;</div>";',
    "/* 多行注释 <b> 不会被拆标签",
    "   & 符号与 > 箭头 */",
    "\treturn html ?? `<style>body{color:red}</style>`;",
  ].join("\n");
  const { html } = await renderMarkdown("```js\n" + code + "\n```");
  // Marked code renderer 固定剥去末尾换行后追加单个 \n。
  assert.equal(extractCodeText(html), code + "\n");
});

test("未知语言代码块同样完整转义保留，不生成高亮 span 标签", async () => {
  const code = '<div id="x">1 & 2</div>\n</pre><script>bad()</script>';
  const { html } = await renderMarkdown("```unknown-lang\n" + code + "\n```");
  assert.equal(extractCodeText(html), code + "\n");
  assert.ok(!html.includes("<div"));
  assert.ok(!html.includes("<script>"));
});

test("表格对齐、任务勾选和图片保留安全结构，不依赖被剥掉的属性或表单", async () => {
  const { html } = await renderMarkdown(
    "| 左 | 中 | 右 |\n|:--|:-:|--:|\n| a | b | c |\n\n- [x] 已完成\n- [ ] 未完成\n\n![架构图](https://example.com/a.png)",
  );
  assert.match(html, /<th class="align-left">/);
  assert.match(html, /<th class="align-center">/);
  assert.match(html, /<td class="align-right">/);
  assert.ok(!html.includes('align="'));
  assert.ok(!html.includes("<input"));
  assert.match(html, /<span class="task-checkbox task-checked"><\/span>/);
  assert.match(html, /<span class="task-checkbox"><\/span>/);
  assert.match(html, /<img src="https:\/\/example\.com\/a\.png" alt="架构图">/);
});

test("文档 class 白名单只放行精确的安全组合", () => {
  assert.equal(isAllowedDocumentClass("th", "align-center"), true);
  assert.equal(isAllowedDocumentClass("td", "align-right"), true);
  assert.equal(isAllowedDocumentClass("div", "align-center"), true);
  assert.equal(isAllowedDocumentClass("p", "align-left"), true);
  assert.equal(isAllowedDocumentClass("span", "task-checkbox"), true);
  assert.equal(isAllowedDocumentClass("span", "task-checkbox task-checked"), true);

  assert.equal(isAllowedDocumentClass("span", "markdown-code-block"), false);
  assert.equal(isAllowedDocumentClass("div", "markdown-code-block"), false);
  assert.equal(isAllowedDocumentClass("code", "align-center"), false);
  assert.equal(isAllowedDocumentClass("span", "image-note"), false);
  assert.equal(isAllowedDocumentClass("span", "task-checkbox extra"), false);
  assert.equal(isAllowedDocumentClass("span", "task-checked"), false);
  assert.equal(isAllowedDocumentClass("th", "align-left align-right"), false);
});

class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.localName = tag;
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.dataset = {};
    this.style = { values: {}, setProperty: (k, v) => (this.style.values[k] = v) };
    this.listeners = {};
    this.attrs = {};
    this._text = "";
    this.classList = {
      toggle: (name, force) => {
        const parts = new Set(this.className.split(/\s+/).filter(Boolean));
        if (force) parts.add(name);
        else parts.delete(name);
        this.className = [...parts].join(" ");
      },
    };
  }
  get textContent() {
    return this._text || this.children.map((c) => c.textContent).join("");
  }
  set textContent(value) {
    this._text = value;
    this.children = [];
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parentNode?.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
  }
  replaceWith(node) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const index = siblings.indexOf(this);
    siblings.splice(index, 1, node);
    node.parentNode = this.parentNode;
    this.parentNode = null;
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (
          (selector === "pre" && child.localName === "pre") ||
          (selector === "table" && child.localName === "table") ||
          (selector === "code" && child.localName === "code")
        )
          out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

test("增强代码块只外层包装，<code> 节点身份与内部内容完全不变", () => {
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
  };
  try {
    const root = new FakeNode("div");
    const pre = new FakeNode("pre");
    pre.dataset.language = "js";
    const code = new FakeNode("code");
    const tokSpan = new FakeNode("span");
    tokSpan.className = "tok-keyword";
    tokSpan._text = "const";
    code.append(tokSpan);
    code.append(Object.assign(new FakeNode("#text"), { nodeType: 3, _text: " x = 1 < 2;\n" }));
    code._text = "";
    pre.append(code);
    const sibling = new FakeNode("p");
    sibling._text = "after";
    root.append(pre, sibling);

    const originalCodeChildren = [...code.children];
    const originalCodeText = code.textContent;
    const originalOrder = [...root.children];

    enhanceMarkdownContent(root, { t: (key) => key, signal: new AbortController().signal });

    const wrapper = root.children[0];
    assert.equal(root.children[1], sibling);
    assert.equal(wrapper.localName, "div");
    assert.equal(wrapper.className, "markdown-code-block");
    assert.equal(originalOrder.length, 2);

    const preInWrapper = wrapper.querySelector("pre");
    assert.equal(preInWrapper, pre, "same <pre> element moved into wrapper");
    assert.equal(preInWrapper.parentNode.className, "code-scroll");
    const codeInPre = preInWrapper.querySelector("code");
    assert.equal(codeInPre, code, "<code> element identity preserved");
    assert.deepEqual([...code.children], originalCodeChildren, "<code> children untouched");
    assert.equal(code.textContent, originalCodeText, "<code> text unchanged");
    const gutter = wrapper.children[1].children[0];
    assert.equal(gutter.className, "code-gutter");
    assert.equal(gutter.textContent, "1");
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});
