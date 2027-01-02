import assert from "node:assert/strict";
import test from "node:test";
import { buildLineNumbers } from "../src/components/sftp/codeLines.ts";
import { renderMarkdown } from "../src/components/sftp/markdownPreview.ts";
import { enhanceMarkdownContent } from "../src/components/sftp/markdownEnhancements.ts";

function extractCodeText(html: string) {
  const match = /<pre><code[^>]*>([\s\S]*)<\/code><\/pre>/.exec(html);
  assert.ok(match, "expected a highlighted code block");
  assert.ok(!/<(?!span\b|\/span>)/.test(match[1]), "code block contains unexpected HTML tags");
  const text = match[1].replaceAll(/<\/?span[^>]*>/g, "");
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

test("行号忽略末尾换行，保留空白行并跨位数连续编号", () => {
  assert.equal(buildLineNumbers("a\r\nb\r\n\n"), "1\n2");
  assert.equal(buildLineNumbers("a\rb\n\n "), "1\n2\n3\n4");
  assert.equal(buildLineNumbers("x\n".repeat(101)).slice(-10), "99\n100\n101");
  assert.equal(buildLineNumbers(""), "1");
  assert.equal(buildLineNumbers("\n"), "1");
});

test("代码文本往返保留原文与 HTML 字符串，未知语言不生成高亮 span 或原生标签", async () => {
  const code = [
    'const html = "<script>alert(1)</script><div class=\\"tok-key\\">&amp;</div>";',
    "/* 多行注释 <b> 不会被拆标签\n   & 符号与 > 箭头 */\n\treturn html ?? `<style>body{color:red}</style>`;",
  ].join("\n");
  const highlighted = await renderMarkdown("```js\n" + code + "\n```");
  assert.equal(extractCodeText(highlighted.html), code + "\n");

  const raw = '<div id="x">1 & 2</div>\n</pre><script>bad()</script>';
  const unknown = await renderMarkdown("```unknown-lang\n" + raw + "\n```");
  assert.equal(extractCodeText(unknown.html), raw + "\n");
  assert.ok(!unknown.html.includes("<div") && !unknown.html.includes("<script>"));
});

test("表格对齐与任务勾选输出受限 class，不输出 align 属性或表单控件", async () => {
  const { html } = await renderMarkdown(
    "| 左 | 中 | 右 |\n|:--|:-:|--:|\n| a | b | c |\n\n- [x] 已完成\n- [ ] 未完成\n\n![架构图](https://example.com/a.png)",
  );
  assert.match(html, /<th class="align-left">/);
  assert.match(html, /<th class="align-center">/);
  assert.match(html, /<td class="align-right">/);
  assert.ok(!html.includes('align="') && !html.includes("<input"));
  assert.match(html, /<span class="task-checkbox task-checked"><\/span>/);
  assert.match(html, /<span class="task-checkbox"><\/span>/);
  assert.match(html, /<img src="https:\/\/example\.com\/a\.png" alt="架构图">/);
});

interface FakeNode {
  tagName: string;
  localName: string;
  nodeType: number;
  _text: string;
  textContent: string;
  children: FakeNode[];
  parentNode: FakeNode | null;
  className: string;
  dataset: Record<string, string>;
  style: { values: Record<string, string>; setProperty: (k: string, v: string) => void };
  listeners: Record<string, unknown>;
  attrs: Record<string, string>;
  classList: { toggle: (name: string, force?: boolean) => void };
  append: (...nodes: FakeNode[]) => void;
  removeChild: (child: FakeNode) => void;
  replaceWith: (replacement: FakeNode) => void;
  setAttribute: (name: string, value: string) => void;
  addEventListener: (type: string, fn: unknown) => void;
  querySelector: (selector: string) => FakeNode | null;
  querySelectorAll: (selector: string) => FakeNode[];
}

// 极简 DOM 桩：只实现 markdownEnhancements 包装代码块用到的节点方法。
function makeNode(tag: string, text = "", nodeType = 1): FakeNode {
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    localName: tag,
    nodeType,
    _text: text,
    children: [],
    parentNode: null,
    className: "",
    dataset: {},
    style: {
      values: {},
      setProperty(k, v) {
        this.values[k] = v;
      },
    },
    listeners: {},
    attrs: {},
    classList: {
      toggle(name, force) {
        const parts = new Set(node.className.split(/\s+/).filter(Boolean));
        if (force) parts.add(name);
        else parts.delete(name);
        node.className = [...parts].join(" ");
      },
    },
    get textContent(): string {
      return node._text || node.children.map((c) => c.textContent).join("");
    },
    set textContent(value: string) {
      node._text = value;
      node.children = [];
    },
    append(...nodes) {
      for (const child of nodes) {
        child.parentNode?.removeChild(child);
        child.parentNode = node;
        node.children.push(child);
      }
    },
    removeChild(child) {
      node.children = node.children.filter((item) => item !== child);
      child.parentNode = null;
    },
    replaceWith(replacement) {
      const parent = node.parentNode;
      if (!parent) return;
      parent.children.splice(parent.children.indexOf(node), 1, replacement);
      replacement.parentNode = parent;
      node.parentNode = null;
    },
    setAttribute(name, value) {
      node.attrs[name] = value;
    },
    addEventListener(type, fn) {
      node.listeners[type] = fn;
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const out: FakeNode[] = [];
      const visit = (item: FakeNode) => {
        for (const child of item.children) {
          if (child.localName === selector) out.push(child);
          visit(child);
        }
      };
      visit(node);
      return out;
    },
  };
  return node;
}

test("增强代码块只外层包装，<code> 节点身份与内部内容完全不变", () => {
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag: string) => makeNode(tag),
    createDocumentFragment: () => makeNode("#fragment"),
  } as unknown as Document;
  try {
    const root = makeNode("div");
    const pre = makeNode("pre");
    pre.dataset.language = "js";
    const code = makeNode("code");
    const span = makeNode("span", "const");
    span.className = "tok-keyword";
    code.append(span, makeNode("#text", " x = 1 < 2;\n", 3));
    pre.append(code);
    const sibling = makeNode("p", "after");
    root.append(pre, sibling);

    enhanceMarkdownContent(root as unknown as HTMLElement, {
      t: (key: string) => key,
      signal: new AbortController().signal,
    });

    const wrapper = root.children[0]!;
    assert.deepEqual([root.children[1], wrapper.className], [sibling, "markdown-code-block"]);
    const preInWrapper = wrapper.querySelector("pre")!;
    assert.equal(preInWrapper, pre);
    assert.equal(preInWrapper.parentNode?.className, "code-scroll");
    assert.equal(preInWrapper.querySelector("code"), code);
    assert.deepEqual(code.children, [span, code.children[1]]);
    assert.equal(wrapper.querySelector("code")!.textContent, "const x = 1 < 2;\n");
    const gutter = wrapper.children[1]!.children[0]!;
    assert.deepEqual([gutter.className, gutter.textContent], ["code-gutter", "1"]);
  } finally {
    if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else globalThis.document = originalDocument;
  }
});
