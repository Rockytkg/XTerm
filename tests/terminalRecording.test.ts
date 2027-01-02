import assert from "node:assert/strict";
import test from "node:test";

import unicode11Package from "@xterm/addon-unicode11";
import xtermPackage from "@xterm/xterm";

import { createTerminalRecordingNormalizer } from "../src/stores/terminalRecording.ts";

const { Unicode11Addon } = unicode11Package;
const { Terminal } = xtermPackage;

async function xtermLine(input: string, chunks: string[]) {
  const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 5 });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  for (const chunk of chunks) {
    await new Promise<void>((resolve) => terminal.write(chunk, resolve));
  }
  const line = terminal.buffer.active.getLine(0)?.translateToString(true) || "";
  terminal.dispose();
  return line;
}

test("录制规范化与真实 xterm 行缓冲逐字一致（宽字符、组合符、回退擦除、emoji 及跨块组合符）", async () => {
  const cases: Array<[string, string[]?]> = [
    ["你\tX\r\n"],
    ["e\u0301\tX\r\n"],
    ["\u0301\u0301A\tX\r\n"],
    ["abc\r你\bX\r\n"],
    ["你A\rX\r\n"],
    ["你\bX\r\n"],
    ["你🙂\tX\r\n"],
    ["👨‍👩‍👧‍👦\tX\r\n"],
    ["🇨🇳\tX\r\n"],
    ["e\u0301\tX\r\n", ["e", "\u0301\tX\r\n"]],
  ];
  for (const [input, customChunks] of cases) {
    const chunks = customChunks ?? [input];
    const normalizer = createTerminalRecordingNormalizer();
    let recorded = "";
    for (const chunk of chunks) recorded += normalizer.normalize(chunk);
    assert.equal(recorded, `${await xtermLine(input, chunks)}\n`, JSON.stringify(input));
  }
});

test("recording limits lines by terminal cells without splitting a wide glyph", () => {
  const fitted = createTerminalRecordingNormalizer();
  assert.equal(fitted.normalize(`${"a".repeat(8190)}你\r\n`), `${"a".repeat(8190)}你\n`);
  const clipped = createTerminalRecordingNormalizer();
  assert.equal(clipped.normalize(`${"a".repeat(8191)}你\r\n`), `${"a".repeat(8191)}\n`);
});
