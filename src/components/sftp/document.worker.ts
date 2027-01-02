import type { WorkbookCell, WorkbookRow, WorkbookSheet } from "./renderDocument.ts";

type WorkerRequest =
  | { kind: "markdown"; file: Blob; requestId?: string | number; data?: unknown }
  | { kind: "sheet" | "csv"; file: Blob; requestId?: string | number; data?: unknown };

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

// 每次预览独占一个 worker，关闭文件即可中断解析并释放工作簿。
async function convert(file: Blob, kind: string) {
  if (kind === "markdown") {
    const { renderMarkdown } = await import("./markdownPreview.ts");
    return renderMarkdown(await file.text());
  }
  const { read, utils } = await import("@stackline/xlsx");
  const book = read(await file.arrayBuffer(), { cellHTML: false, cellStyles: true });
  let count = 0;
  const sheets: WorkbookSheet[] = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet?.["!ref"]) continue;
    const { s, e } = utils.decode_range(sheet["!ref"]);
    // 先检查稀疏区域再展开合并单元格，避免扫描整张空表。
    count += (e.r - s.r + 1) * (e.c - s.c + 1);
    if (count > 50000) throw new RangeError("tooLarge");
    const spans = new Map<string, { rows: number; cols: number } | null>();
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
    const widths: Array<number | undefined> = [];
    for (let c = s.c; c <= e.c; c++) widths.push(sheet["!cols"]?.[c]?.wpx);
    const rows: WorkbookRow[] = [];
    for (let r = s.r; r <= e.r; r++) {
      const cells: WorkbookCell[] = [];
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

scope.onmessage = async ({ data: { file, kind } }: MessageEvent<WorkerRequest>) => {
  try {
    scope.postMessage(await convert(file, kind));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    scope.postMessage({ error: message === "tooLarge" ? "tooLarge" : "loadFailed" });
  }
};
