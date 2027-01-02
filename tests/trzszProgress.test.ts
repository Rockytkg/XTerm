import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import unicode11Package from "@xterm/addon-unicode11";
import xtermPackage from "@xterm/xterm";

import { TextProgressBar } from "../src/utils/terminal/addons/trzsz/progress.ts";

const { Unicode11Addon } = unicode11Package;
const { Terminal } = xtermPackage;

function createBar(t: TestContext, columns = 80, tmuxWidth?: number, output?: (s: string) => void) {
  const terminal = new Terminal({ allowProposedApi: true, cols: columns, rows: 8 });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  t.after(() => terminal.dispose());
  const progress = new TextProgressBar(
    output ?? ((s: string) => terminal.write(s)),
    columns,
    tmuxWidth,
  );
  const flush = () => new Promise<void>((resolve) => terminal.write("", resolve));
  const lines = () =>
    Array.from({ length: terminal.buffer.active.length }, (_, i) =>
      terminal.buffer.active.getLine(i)?.translateToString(true),
    ).filter(Boolean) as string[];
  return { terminal, progress, flush, lines };
}

function forceStep(progress: TextProgressBar, step: number) {
  progress._lastUpdateTime = 0;
  progress.onStep(step);
}

function frame(progress: TextProgressBar, name: string, size: number, step: number) {
  progress.onName(name);
  progress.onSize(size);
  forceStep(progress, step);
}

test("长 Unicode/CJK/组合符/ZWJ 文件名省略后始终占满单行不换行，截断不拆散 grapheme", async (t) => {
  for (const fileName of [
    "demo.bin",
    "测试（大文件）.bin",
    "年度总结（最终版）📊-这是一个用于确认省略号不会拆开Unicode字符的超长文件名.bin",
    "©.bin",
    "e\u0301.bin",
    "𐐀.bin",
    "ꥠꥠ.bin",
    "👨‍👩‍👧‍👦.bin",
  ]) {
    const b = createBar(t, 80);
    b.progress.onNum(1);
    frame(b.progress, fileName, 3000, 0);
    for (const step of [1000, 2000, 3000]) forceStep(b.progress, step);
    await b.flush();
    assert.equal(b.terminal.buffer.active.cursorY, 0, fileName);
    assert.deepEqual([b.lines().length, b.terminal.buffer.active.cursorX], [1, 80], fileName);
    assert.match(b.lines()[0], /100%/);
  }
  for (const [fileName, brokenSuffix] of [
    ["👨‍👩‍👧‍👦".repeat(10), "\u200d..."],
    ["e\u0301".repeat(30), "e..."],
  ]) {
    const writes: string[] = [];
    const b = createBar(t, 50, undefined, (s) => writes.push(s));
    b.progress.onNum(1);
    frame(b.progress, fileName, 100, 0);
    assert.equal(writes.at(-1)!.includes(brokenSuffix), false, writes.at(-1));
  }
});

test("普通与 tmux 模式均擦除上一帧更长内容，2/3 列超窄终端也不换行", async (t) => {
  for (const [tmuxWidth, finalStep, expected] of [
    [undefined, 0, "0%"],
    [10, 50, "50%"],
  ] as const) {
    const b = createBar(t, 10, tmuxWidth);
    b.progress.onNum(2);
    frame(b.progress, "first", 100, 100);
    frame(b.progress, "b", 100, finalStep);
    await b.flush();
    assert.deepEqual(b.lines(), [expected]);
  }
  for (const columns of [2, 3]) {
    const b = createBar(t, columns);
    b.progress.onNum(1);
    frame(b.progress, "a", 100, 0);
    forceStep(b.progress, 50);
    forceStep(b.progress, 100);
    await b.flush();
    assert.equal(b.terminal.buffer.active.cursorY, 0);
    assert.ok(b.lines().every((line) => line.length <= columns));
  }
});

test("非零起始光标先清行再画进度；文件名控制字符转义为可见文本不注入终端", async (t) => {
  const prompt = createBar(t, 40);
  prompt.terminal.write("prompt> ");
  await prompt.flush();
  prompt.progress.onNum(1);
  frame(prompt.progress, "demo.bin", 100, 0);
  await prompt.flush();
  assert.deepEqual([prompt.lines().length, prompt.terminal.buffer.active.cursorY], [1, 0]);
  assert.ok(prompt.lines()[0].includes("0%") && !prompt.lines()[0].includes("prompt>"));
  for (const [fileName, escaped] of [
    ["bad\nname", "\\n"],
    ["a\tb", "\\t"],
    ["a\rname", "\\r"],
    ["a\bname", "\\b"],
    ["a\x1b[2Jname", "\\x1b"],
    ["a\u009b2Jname", "\\x9b"],
  ]) {
    const ctl = createBar(t, 40);
    ctl.terminal.write("keep\r\n");
    await ctl.flush();
    ctl.progress.onNum(1);
    frame(ctl.progress, fileName, 100, 0);
    await ctl.flush();
    assert.deepEqual(
      [ctl.lines().length, ctl.lines()[0], ctl.terminal.buffer.active.cursorY],
      [2, "keep", 1],
      fileName,
    );
    assert.ok(ctl.lines()[1].includes(escaped), ctl.lines()[1]);
  }
});

test("trzsz zero-byte files always publish their final file progress", (t) => {
  t.mock.method(Date, "now", () => 1000);
  const writes: string[] = [];
  const progress = new TextProgressBar((output) => writes.push(output), 80);
  progress.onNum(2);
  for (const fileName of ["empty-a", "empty-b"]) {
    frame(progress, fileName, 0, 0);
    progress.onDone();
  }
  assert.match(writes.at(-1)!, /\(2\/2\) empty-b/);
  assert.match(writes.at(-1)!, /100%/);
});

test("resize 立即替换旧帧且陈旧排队帧不留换行残行", async (t) => {
  const writes: string[] = [];
  const r = createBar(t, 80, undefined, (s) => {
    writes.push(s);
    r.terminal.write(s);
  });
  r.progress.onNum(1);
  frame(r.progress, "resize-long-file-name.bin", 100, 0);
  await r.flush();
  r.terminal.resize(10, 8);
  r.progress.setTerminalColumns(10);
  await r.flush();
  assert.equal(writes.length, 2);
  assert.deepEqual(r.lines(), ["0%"]);
  const pending: string[] = [];
  const s = createBar(t, 80, undefined, (out) => pending.push(out));
  s.progress.onNum(1);
  frame(s.progress, "demo.bin", 3000, 0);
  s.terminal.write(pending[0]);
  await s.flush();
  forceStep(s.progress, 1000);
  s.terminal.write(pending[1]);
  s.terminal.resize(40, 8);
  s.progress.setTerminalColumns(40);
  forceStep(s.progress, 2000);
  for (const out of pending.slice(2)) s.terminal.write(out);
  await s.flush();
  assert.deepEqual([s.lines().length, s.terminal.buffer.active.cursorY], [1, 0]);
  assert.match(s.lines()[0], /67%/);
});
