// 每次预览独占一个 worker，关闭文件即可中断解析并释放工作簿。
async function convert(file, kind) {
  if (kind === "markdown") {
    const { marked } = await import("marked");
    return { html: marked.parse(await file.text()) };
  }
  const { read, utils } = await import("@stackline/xlsx");
  // CSV 保留前导零和日期原文，工作簿使用保存时的数字格式与缓存公式结果。
  const book =
    kind === "csv"
      ? read(await file.text(), { type: "string", raw: true, cellHTML: false })
      : read(await file.arrayBuffer(), { cellHTML: false, cellStyles: true });
  let count = 0;
  const sheets = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet?.["!ref"]) continue;
    const { s, e } = utils.decode_range(sheet["!ref"]);
    // 先检查稀疏区域再展开合并单元格，避免扫描整张空表。
    count += (e.r - s.r + 1) * (e.c - s.c + 1);
    if (count > 50000) throw new RangeError("tooLarge");
    const spans = new Map();
    for (const { s: start, e: end } of sheet["!merges"] || []) {
      if (start.r < s.r || start.c < s.c || end.r > e.r || end.c > e.c) continue;
      for (let r = start.r; r <= end.r; r++) {
        for (let c = start.c; c <= end.c; c++) {
          const key = utils.encode_cell({ r, c });
          if (spans.has(key)) throw new Error("Overlapping merged cells");
          spans.set(
            key,
            r === start.r && c === start.c ? { rows: end.r - r + 1, cols: end.c - c + 1 } : null,
          );
        }
      }
    }
    const widths = [];
    for (let c = s.c; c <= e.c; c++) widths.push(sheet["!cols"]?.[c]?.wpx);
    const rows = [];
    for (let r = s.r; r <= e.r; r++) {
      const cells = [];
      for (let c = s.c; c <= e.c; c++) {
        const key = utils.encode_cell({ r, c });
        const span = spans.get(key);
        if (span === null) continue;
        const cell = sheet[key];
        cells.push({
          text: utils.format_cell(cell),
          numeric: cell?.t === "n",
          fill: cell?.s?.fgColor?.rgb,
          span,
        });
      }
      rows.push({ height: sheet["!rows"]?.[r]?.hpt, cells });
    }
    sheets.push({ name, widths, rows });
  }
  return { sheets };
}

self.onmessage = async ({ data: { file, kind } }) => {
  try {
    self.postMessage(await convert(file, kind));
  } catch (error) {
    self.postMessage({ error: error.message === "tooLarge" ? "tooLarge" : "loadFailed" });
  }
};
