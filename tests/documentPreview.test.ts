import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "@stackline/xlsx";
import {
  highlightMarkdownCode,
  highlightMarkdownCodeBlocks,
} from "../src/components/sftp/markdownCodeHighlight.ts";

interface WorkerStub {
  onmessage: ((event: { data: { file: Blob; kind: string } }) => Promise<void>) | null;
  postMessage: (data: unknown) => void;
}

const worker: WorkerStub = { onmessage: null, postMessage() {} };
globalThis.self = worker as unknown as Window & typeof globalThis;
await import("../src/components/sftp/document.worker.ts");

async function convert(kind: string, bytes: BlobPart): Promise<Record<string, any>> {
  let result: unknown;
  worker.postMessage = (data) => {
    result = data;
  };
  await worker.onmessage!({ data: { file: new Blob([bytes]), kind } });
  return result as Record<string, any>;
}

test("XLSX 保留合并单元格、格式化数值、行高和列宽", async () => {
  const book = utils.book_new();
  const sheet = utils.aoa_to_sheet([["合计"], [0.75, "第二列"]]);
  sheet.A2.z = "0%";
  sheet["!merges"] = [utils.decode_range("A1:B1")];
  sheet["!cols"] = [{ wch: 24 }];
  sheet["!rows"] = [{ hpt: 28 }];
  utils.book_append_sheet(book, sheet, "明细");
  const { sheets } = await convert("sheet", write(book, { type: "array", bookType: "xlsx" }));
  const [{ rows, name, widths }] = sheets;
  assert.equal(name, "明细");
  assert.equal(rows[0].cells.length, 1);
  assert.equal(rows[0].cells[0].span.cols, 2);
  assert.equal(rows[0].height, 28);
  assert.ok(widths[0] > 100);
  assert.equal(rows[1].cells[0].text, "75%");
});

test("稀疏工作表在展开超大区域前停止", async () => {
  const book = utils.book_new();
  const sheet = utils.aoa_to_sheet([[1]]);
  sheet["!ref"] = "A1:Z2000";
  utils.book_append_sheet(book, sheet, "data");
  const result = await convert("sheet", write(book, { type: "array", bookType: "xlsx" }));
  assert.equal(result.error, "tooLarge");
});

test("Markdown 代码高亮保留原文并转义 HTML", async () => {
  const code = 'const title = "<b>&amp;</b>";';
  const { html } = await convert("markdown", "```js\n" + code + "\n```");
  assert.match(html, /class="language-js"/);
  assert.ok(html.includes("&lt;b&gt;&amp;amp;&lt;/b&gt;"));
  assert.ok(!html.includes("<b>"));

  const highlighted = await highlightMarkdownCode(code, "js");
  assert.match(highlighted ?? "", /class="tok-keyword">const/);
  assert.match(highlighted ?? "", /class="tok-string"/);
  assert.ok(highlighted?.includes("&lt;b&gt;"));
  assert.ok(!highlighted?.includes("<b>"));
});

test("Markdown 未知语言及超长代码块保留普通代码格式", async () => {
  for (const [name, text] of [
    ["unknown-lang", "<div>"],
    ["js", "const x = 1;".repeat(10000)],
  ]) {
    const { html } = await convert("markdown", "```" + name + "\n" + text + "\n```");
    assert.ok(html.includes("<pre><code"));
    assert.ok(!html.includes("<span"));
    assert.ok(!html.includes("<div>"));
  }

  const oversized = {
    getAttribute: () => "language-js",
    textContent: "const x = 1;".repeat(10000),
    innerHTML: "untouched",
  };
  const normal = { getAttribute: () => "language-js", textContent: "const ok = 1;", innerHTML: "" };
  await highlightMarkdownCodeBlocks({
    querySelectorAll: () => [oversized, normal],
  } as unknown as DocumentFragment);
  assert.equal(oversized.innerHTML, "untouched");
  assert.match(normal.innerHTML, /tok-keyword/);
});

test("Markdown 行内、独立公式按顺序渲染，跳过行内代码和围栏", async () => {
  const { html, formulas } = await convert(
    "markdown",
    "已知$x^2$，求值。\n\n$$\n\\frac{1}{2}\n$$\n\n$$a+b$$\n\n`$x$`\n\n```txt\n$y$\n```",
  );
  assert.equal(formulas.length, 3);
  assert.match(formulas[0], /<msup>/);
  assert.match(formulas[1], /<mfrac>/);
  assert.match(formulas[2], /katex-display/);
  assert.ok(html.includes("<code>$x$</code>"));
  assert.ok(html.includes("$y$"));
});

test("错误公式、转义和金额保留原文，公式不能加载外部资源", async () => {
  const { html, formulas } = await convert(
    "markdown",
    "支付 $10 和 $20，\\$x\\$。\n\n$\\badcommand{x}$\n\n$\\includegraphics{https://example.org/a}$",
  );
  assert.match(html, /\$10 和 \$20/);
  assert.ok(html.includes("$x$"));
  assert.ok(html.includes("$\\badcommand{x}$"));
  assert.ok(!formulas.join("").includes("<img"));
});
