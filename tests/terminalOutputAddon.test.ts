import assert from "node:assert/strict";
import test from "node:test";
import xterm from "@xterm/xterm";
import type { Terminal } from "@xterm/xterm";
import { TerminalOutputAddon } from "../src/utils/terminal/addons/output/TerminalOutputAddon.ts";

// autoParse 模式模拟 xterm：write 的解析回调在后续事件循环回合触发。
// 关闭后回调由测试手动触发，用于断言收束时机。
function createTerminal({ autoParse = true }: { autoParse?: boolean } = {}) {
  const callbacks: Array<() => void> = [];
  const writes: string[] = [];
  return {
    callbacks,
    writes,
    write(data: string, callback?: () => void) {
      writes.push(data);
      if (!callback) return;
      if (autoParse) setTimeout(callback, 0);
      else callbacks.push(callback);
    },
    flushCallbacks() {
      while (callbacks.length) callbacks.shift()!();
    },
  };
}

function createAddon(options = {}) {
  return new TerminalOutputAddon({ isDisposed: () => false, writeChunkChars: 4096, ...options });
}

function settleWrites() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("同轮输出微任务合批为一次 write，连续批量写入保持顺序", async () => {
  const terminal = createTerminal();
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);
  addon.queue("first");
  addon.queue(" second");
  for (let index = 0; index < 50; index += 1) addon.queue(`chunk${index};`);
  await addon.waitForFlush();
  assert.equal(terminal.writes.length, 1);
  const expected = "first second" + Array.from({ length: 50 }, (_, i) => `chunk${i};`).join("");
  assert.equal(terminal.writes[0], expected);
});

test("a flush writes fixed-size chunks and settles on the last chunk's parse", async () => {
  const terminal = createTerminal({ autoParse: false });
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);
  addon.queue("x".repeat(20_000));
  await settleWrites();
  // 20_000 字符按 4096 分片为 5 片；一次冲刷内全部入队，只等最后一片回调（WriteBuffer FIFO）。
  assert.equal(terminal.writes.length, 5);
  assert.equal(terminal.callbacks.length, 1);
  assert.equal(terminal.writes[0].length, 4096);
  assert.equal(terminal.writes.at(-1)!.length, 20_000 - 4 * 4096);
  let settled = false;
  const flushed = addon.waitForFlush().then(() => {
    settled = true;
  });
  terminal.callbacks.slice(0, -1).forEach((callback) => callback());
  await Promise.resolve();
  assert.equal(settled, false);
  terminal.callbacks.at(-1)!();
  await flushed;
  assert.equal(settled, true);
});

test("drop 丢弃微任务排空前的同轮批次、释放回调挂起的写入并支持继续写入", async () => {
  const sameTurn = createTerminal();
  const firstAddon = createAddon();
  firstAddon.activate(sameTurn as unknown as Terminal);
  firstAddon.queue("stale-1");
  firstAddon.drop();
  firstAddon.queue("fresh");
  await firstAddon.waitForFlush();
  assert.deepEqual(sameTurn.writes, ["fresh"]);

  const terminal = createTerminal({ autoParse: false });
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);
  addon.queue("pending");
  await settleWrites();
  assert.deepEqual(terminal.writes, ["pending"]);
  const flushed = addon.waitForFlush();
  addon.drop();
  await flushed;
  addon.queue("after");
  const second = addon.waitForFlush();
  await settleWrites();
  terminal.flushCallbacks();
  await second;
  assert.deepEqual(terminal.writes, ["pending", "after"]);
});

test("serial submits both echoes before the first parse callback and releases on drop", async () => {
  const addon = new TerminalOutputAddon({ isSerial: () => true, isDisposed: () => false });
  const writes: Array<{ data: unknown; done?: () => void }> = [];
  addon.activate({
    write: (data: unknown, done?: () => void) => writes.push({ data, done }),
  } as unknown as Terminal);
  addon.queue("a");
  const first = addon.waitForFlush();
  addon.queue("b");
  const second = addon.waitForFlush();
  assert.deepEqual(
    writes.map(({ data }) => data),
    ["a", "b"],
  );
  writes[0].done?.();
  await first;
  addon.drop();
  await second;
});

for (const serial of [true, false]) {
  test(`recording follows arrival, chunk flags and close across serial=${serial}`, async () => {
    let active = false;
    const recorded: string[] = [];
    const addon = createAddon({
      isSerial: () => serial,
      isRecordingActive: () => active,
      onRecordChunk: (data: string) => recorded.push(data),
    });
    const terminal = createTerminal({ autoParse: false });
    addon.queue("pre-activate", { recordable: true });
    addon.activate(terminal as unknown as Terminal);
    const receive = (data: string) => addon.queue(data, { recordable: true });
    receive("before");
    active = true;
    receive("中文");
    addon.queue("local status"); // 状态提示写入屏幕但不进录制
    receive("\x1b[0m");
    active = false;
    receive("paused");
    active = true;
    receive("last\r\n");
    if (!serial) {
      await settleWrites();
      assert.equal(terminal.writes.join("").includes("local status"), true);
      assert.equal(terminal.writes.join("").includes("paused"), true);
    }
    const pending = addon.waitForFlush();
    addon.dispose();
    terminal.flushCallbacks();
    await pending;
    receive("after close");
    assert.deepEqual(recorded, ["中文", "\x1b[0m", "last\r\n"]);
  });
}

test("重连按解析顺序清除旧输出并恢复隐藏光标（serial 两种模式）", async () => {
  for (const serial of [false, true]) {
    const terminal = new xterm.Terminal();
    const addon = createAddon({ isSerial: () => serial });
    terminal.loadAddon(addon);
    try {
      const replies: string[] = [];
      terminal.onData((data) => replies.push(data));
      terminal.write("old\x1b[?25l\x1b]0;unfinished");
      addon.resetViewport();
      addon.queue("new\x1b[?25$p");
      await addon.waitForFlush();
      assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "new");
      assert.deepEqual(replies, ["\x1b[?25;1$y"]);
      addon.queue("\x1b[?25l\x1b[?25$p");
      await addon.waitForFlush();
      assert.equal(replies.at(-1), "\x1b[?25;2$y");
    } finally {
      terminal.dispose();
    }
  }
});
