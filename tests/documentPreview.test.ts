import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "@stackline/xlsx";
import { highlightMarkdownCodeBlocks } from "../src/components/sftp/markdownCodeHighlight.ts";

const worker: {
  onmessage: ((event: { data: { file: Blob; kind: string } }) => Promise<void>) | null;
  postMessage: (data: unknown) => void;
} = { onmessage: null, postMessage() {} };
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

test("XLSX 保留合并单元格、格式化数值、行高列宽，稀疏超大区域提前拒绝", async () => {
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

  const sparse = utils.book_new();
  const sparseSheet = utils.aoa_to_sheet([[1]]);
  sparseSheet["!ref"] = "A1:Z2000";
  utils.book_append_sheet(sparse, sparseSheet, "data");
  assert.equal(
    (await convert("sheet", write(sparse, { type: "array", bookType: "xlsx" }))).error,
    "tooLarge",
  );
});

test("Markdown 代码高亮转义 HTML，未知语言及超长代码块回退普通代码格式", async () => {
  const code = 'const title = "<b>&amp;</b>";';
  const { html } = await convert("markdown", "```js\n" + code + "\n```");
  assert.match(html, /class="language-js"/);
  assert.ok(html.includes("&lt;b&gt;&amp;amp;&lt;/b&gt;") && !html.includes("<b>"));

  for (const [name, text] of [
    ["unknown-lang", "<div>"],
    ["js", "const x = 1;".repeat(10000)],
  ]) {
    const result = await convert("markdown", "```" + name + "\n" + text + "\n```");
    assert.ok(
      result.html.includes("<pre><code") &&
        !result.html.includes("<span") &&
        !result.html.includes("<div>"),
    );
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
  assert.ok(normal.innerHTML.includes("&lt;") || normal.innerHTML.includes("ok"));
});

test("Markdown 行内/独立公式按序渲染，跳过代码，金额/错误公式/外部图片不执行", async () => {
  const { html, formulas } = await convert(
    "markdown",
    "已知$x^2$，求值。\n\n$$\n\\frac{1}{2}\n$$\n\n$$a+b$$\n\n`$x$`\n\n```txt\n$y$\n```",
  );
  assert.equal(formulas.length, 3);
  assert.match(formulas[0], /<msup>/);
  assert.match(formulas[1], /<mfrac>/);
  assert.match(formulas[2], /katex-display/);
  assert.ok(html.includes("<code>$x$</code>") && html.includes("$y$"));

  const bad = await convert(
    "markdown",
    "支付 $10 和 $20，\\$x\\$。\n\n$\\badcommand{x}$\n\n$\\includegraphics{https://example.org/a}$",
  );
  assert.match(bad.html, /\$10 和 \$20/);
  assert.ok(bad.html.includes("$x$") && bad.html.includes("$\\badcommand{x}$"));
  assert.ok(!bad.formulas.join("").includes("<img"));
});
