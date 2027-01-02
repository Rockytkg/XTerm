import assert from "node:assert/strict";
import test from "node:test";
import { buildLineNumbers } from "../src/components/sftp/codeLines.ts";
import { renderMarkdown } from "../src/components/sftp/markdownPreview.ts";
import { isAllowedDocumentClass } from "../src/components/sftp/renderDocument.ts";
import { enhanceMarkdownContent } from "../src/components/sftp/markdownEnhancements.ts";

function decodeEntities(text: string) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function extractCodeText(html: string) {
  const match = /<pre><code[^>]*>([\s\S]*)<\/code><\/pre>/.exec(html);
  assert.ok(match, "expected a highlighted code block");
  const inner = match[1];
  assert.ok(!/<(?!span\b|\/span>)/.test(inner), "code block contains unexpected HTML tags");
  return decodeEntities(inner.replaceAll(/<\/?span[^>]*>/g, ""));
}

test("行号忽略末尾换行，保留空白行并跨位数连续编号", () => {
  assert.equal(buildLineNumbers("a\r\nb\r\n\n"), "1\n2");
  assert.equal(buildLineNumbers("a\rb\n\n "), "1\n2\n3\n4");
  assert.equal(buildLineNumbers("x\n".repeat(101)).slice(-10), "99\n100\n101");
  assert.equal(buildLineNumbers(""), "1");
  assert.equal(buildLineNumbers("\n"), "1");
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
  tagName: string;
  localName: string;
  nodeType: number;
  children: FakeNode[];
  parentNode: FakeNode | null;
  className: string;
  dataset: Record<string, string>;
  style: { values: Record<string, string>; setProperty: (k: string, v: string) => string };
  listeners: Record<string, (...args: any[]) => void>;
  attrs: Record<string, string>;
  _text: string;
  classList: { toggle: (name: string, force?: boolean) => void };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.localName = tag;
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.dataset = {};
    this.style = { values: {}, setProperty: (k: string, v: string) => (this.style.values[k] = v) };
    this.listeners = {};
    this.attrs = {};
    this._text = "";
    this.classList = {
      toggle: (name: string, force?: boolean) => {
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
  set textContent(value: string) {
    this._text = value;
    this.children = [];
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.parentNode?.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node: FakeNode) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
  }
  replaceWith(node: FakeNode) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const index = siblings.indexOf(this);
    siblings.splice(index, 1, node);
    node.parentNode = this.parentNode;
    this.parentNode = null;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(type: string, fn: (...args: any[]) => void) {
    this.listeners[type] = fn;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (node: FakeNode) => {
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
    createElement: (tag: string) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
  } as unknown as Document;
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

    enhanceMarkdownContent(root as unknown as HTMLElement, {
      t: (key) => key,
      signal: new AbortController().signal,
    });

    const wrapper = root.children[0];
    assert.equal(root.children[1], sibling);
    assert.equal(wrapper.localName, "div");
    assert.equal(wrapper.className, "markdown-code-block");
    assert.equal(originalOrder.length, 2);

    const preInWrapper = wrapper.querySelector("pre")!;
    assert.equal(preInWrapper, pre, "same <pre> element moved into wrapper");
    assert.equal(preInWrapper.parentNode!.className, "code-scroll");
    const codeInPre = preInWrapper.querySelector("code");
    assert.equal(codeInPre, code, "<code> element identity preserved");
    assert.deepEqual([...code.children], originalCodeChildren, "<code> children untouched");
    assert.equal(code.textContent, originalCodeText, "<code> text unchanged");
    const gutter = wrapper.children[1].children[0];
    assert.equal(gutter.className, "code-gutter");
    assert.equal(gutter.textContent, "1");
  } finally {
    if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else globalThis.document = originalDocument;
  }
});
