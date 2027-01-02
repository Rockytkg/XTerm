import assert from "node:assert/strict";
import test from "node:test";
import { serializeSanitizedNode } from "../src/utils/sanitizeHtml.ts";

interface FakeNode {
  nodeType: number;
  tagName?: string;
  nodeValue?: string;
  attributes?: Array<{ name: string; value: string }>;
  childNodes?: FakeNode[];
}

// sanitizeHtml 依赖浏览器 DOMParser（Node 测试环境没有），
// 这里用极简伪节点直接驱动安全核心 serializeSanitizedNode。
const el = (tag: string, children: FakeNode[] = [], href?: string): FakeNode => ({
  nodeType: 1,
  tagName: tag.toUpperCase(),
  attributes: href === undefined ? [] : [{ name: "href", value: href }],
  childNodes: children,
});
const text = (value: string): FakeNode => ({ nodeType: 3, nodeValue: value });
const render = (...nodes: FakeNode[]) =>
  nodes.map((node) => serializeSanitizedNode(node as unknown as Node)).join("");

test("escapes text, drops comments/non-elements and strips script/style/embed/form content", () => {
  assert.equal(
    render(text('<img src=x onerror="alert(1)"> & "x"')),
    "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &quot;x&quot;",
  );
  assert.equal(render({ nodeType: 8, nodeValue: "x" }), "");
  assert.equal(render({ nodeType: 11, childNodes: [text("x")] }), "");
  for (const tag of [
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "template",
    "form",
    "input",
    "button",
    "link",
    "meta",
    "base",
  ]) {
    assert.equal(render(el(tag, [text("evil")])), "", tag);
  }
});

test("unwraps unknown tags, keeps allowed tags without attributes and handles void/table tags", () => {
  assert.equal(render(el("marquee", [text("hi"), el("b", [text("!")])])), "hi<b>!</b>");
  assert.equal(
    render({
      ...el("div", [text("x")]),
      attributes: [
        { name: "onclick", value: "alert(1)" },
        { name: "class", value: "c" },
      ],
    }),
    "<div>x</div>",
  );
  assert.equal(
    render(el("p", [text("a"), el("br"), text("b"), el("hr", [text("ignored")])])),
    "<p>a<br>b<hr></p>",
  );
  assert.equal(
    render(
      el("table", [
        el("thead", [el("tr", [el("th", [text("h")])])]),
        el("tbody", [el("tr", [el("td", [text("v")])])]),
      ]),
    ),
    "<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>v</td></tr></tbody></table>",
  );
});

test("links keep only http(s)/mailto hrefs with forced safe target/rel and escape quotes", () => {
  const rel = ' target="_blank" rel="noopener noreferrer"';
  assert.equal(
    render(el("a", [text("ok")], "https://example.com")),
    `<a href="https://example.com"${rel}>ok</a>`,
  );
  assert.equal(render(el("a", [text("m")], "mailto:a@b.c")), `<a href="mailto:a@b.c"${rel}>m</a>`);
  assert.equal(
    render(el("a", [text("t")], 'https://a.b/" onclick="x')),
    `<a href="https://a.b/&quot; onclick=&quot;x"${rel}>t</a>`,
  );
  for (const href of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>",
    "  javascript:x",
    "jav\tascript:x",
    "#frag",
    "",
  ]) {
    assert.equal(render(el("a", [text("t")], href)), "<a>t</a>", href);
  }
});
