export interface GridAxis {
  length: number;
  scale: number;
  offset: number;
  first: number;
  end: number;
  size: number;
}

export interface GridRange {
  sheet: number;
  row: number;
  col: number;
  rows: number;
  cols: number;
}

// WebView 的滚动元素有像素上限。仅压缩滚动条行程，首尾仍精确对齐逻辑坐标。
export function gridAxis(count: number, size: number, extent: number, scroll: number): GridAxis {
  const length = Math.min(16_000_000, count * size);
  const scale = length > extent ? (count * size - extent) / (length - extent) : 1;
  const offset = Math.max(0, Math.min(scroll * scale, count * size - extent));
  const first = Math.floor(offset / size);
  const end = Math.min(count, Math.ceil((offset + extent) / size));
  return { length, scale, offset, first, end, size };
}

export function gridWindow(sheet: number, x: GridAxis, y: GridAxis): GridRange {
  const row = Math.max(0, y.first - 12);
  const col = Math.max(0, x.first - 4);
  return { sheet, row, col, rows: y.end + 12 - row, cols: x.end + 4 - col };
}

export function covers(
  range: GridRange | null | undefined,
  sheet: number,
  x: GridAxis,
  y: GridAxis,
): boolean {
  return (
    range?.sheet === sheet &&
    range.row <= y.first &&
    range.col <= x.first &&
    range.row + range.rows >= y.end &&
    range.col + range.cols >= x.end
  );
}

export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}
