import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "@stackline/xlsx";

const worker = {};
globalThis.self = worker;
await import("../src/components/sftp/document.worker.js");

async function convert(kind, bytes) {
  let result;
  worker.postMessage = (data) => {
    result = data;
  };
  await worker.onmessage({ data: { file: new Blob([bytes]), kind } });
  return result;
}

test("CSV 保留中文、前导零和字面量", async () => {
  const { sheets } = await convert("csv", "名称,编号\n中文,0012\n<img>,1");
  const { rows } = sheets[0];
  assert.equal(rows[1].cells[0].text, "中文");
  assert.equal(rows[1].cells[1].text, "0012");
  assert.equal(rows[2].cells[0].text, "<img>");
});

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
