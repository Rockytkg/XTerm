import assert from "node:assert/strict";
import test from "node:test";
import { registerLineDecorations } from "../src/utils/terminal/addons/highlight/lineDecorations.ts";
import type { IBufferLine, IMarker, Terminal } from "@xterm/xterm";

function cell(chars: string, width: number) {
  return {
    getChars: () => chars,
    getWidth: () => width,
  };
}

test("line decorations map wide and combining characters to terminal columns", () => {
  const registered: Array<{ x: number; width: number }> = [];
  const terminal = {
    cols: 5,
    registerDecoration: (options: { x: number; width: number }) => {
      registered.push(options);
      return { dispose() {} };
    },
  };
  const line = {
    getCell: (column: number) =>
      [cell("A", 1), cell("你", 2), cell("", 0), cell("é", 1), cell("B", 1)][column],
  };
  const rule = { foregroundColor: "#ff0000" };

  registerLineDecorations({
    terminal: terminal as unknown as Terminal,
    marker: {} as IMarker,
    line: line as unknown as IBufferLine,
    matches: [
      { index: 1, length: 1, rule },
      { index: 2, length: 2, rule },
    ],
    limit: 32,
  });

  assert.deepEqual(
    registered.map(({ x, width }) => ({ x, width })),
    [
      { x: 1, width: 2 },
      { x: 3, width: 1 },
    ],
  );
});
