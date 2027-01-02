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
  return new TerminalOutputAddon({
    isDisposed: () => false,
    writeChunkChars: 4096,
    ...options,
  });
}

// 写入在微任务合批后进入 xterm：让出一个宏任务确保 write 与解析回调推进。
function settleWrites() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("output queued before the terminal is activated is dropped", async () => {
  const addon = createAddon();
  addon.queue("before-activate");

  const terminal = createTerminal();
  addon.activate(terminal as unknown as Terminal);
  await addon.waitForFlush();

  assert.deepEqual(terminal.writes, []);
});

test("same-turn output is coalesced into one microtask write without timers", async () => {
  const terminal = createTerminal();
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);

  addon.queue("first");
  addon.queue(" second");
  await addon.waitForFlush();

  assert.deepEqual(terminal.writes, ["first second"]);
});

test("rapid sequential batches preserve order", async () => {
  const terminal = createTerminal();
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);

  for (let index = 0; index < 50; index += 1) addon.queue(`chunk${index};`);
  await addon.waitForFlush();

  assert.equal(
    terminal.writes.join(""),
    Array.from({ length: 50 }, (_, index) => `chunk${index};`).join(""),
  );
});

test("a flush writes fixed-size chunks and settles on the last chunk's parse", async () => {
  const terminal = createTerminal({ autoParse: false });
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);

  addon.queue("x".repeat(20_000));
  await settleWrites();

  // 20_000 字符按 4096 分片：4 个整片 + 余量；分片间不 await，一次冲刷内
  // 全部入队。
  assert.equal(terminal.writes.length, 5);
  assert.equal(terminal.callbacks.length, 1);
  assert.equal(terminal.writes[0].length, 4096);
  assert.equal(terminal.writes.at(-1)!.length, 20_000 - 4 * 4096);

  let settled = false;
  const flushed = addon.waitForFlush().then(() => {
    settled = true;
  });
  // 前面的分片解析完成还不收束；最后一片（WriteBuffer FIFO，代表本批全部
  // 解析完成）触发后才收束。
  terminal.callbacks.slice(0, -1).forEach((callback) => callback());
  await Promise.resolve();
  assert.equal(settled, false);
  terminal.callbacks.at(-1)!();
  await flushed;
  assert.equal(settled, true);
});

test("drop releases a write whose callback never fires", async () => {
  const terminal = createTerminal({ autoParse: false });
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);

  addon.queue("pending");
  await settleWrites();
  assert.deepEqual(terminal.writes, ["pending"]);

  // 模拟终端已销毁：xterm 会静默丢弃队列中的 write 回调，drop 必须主动收束。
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

test("does not retain output segments while recording is disabled", async () => {
  const terminal = createTerminal();
  const addon = createAddon({ isRecordingActive: () => false });
  addon.activate(terminal as unknown as Terminal);

  addon.queue("ordinary output", { recordable: true });
  await addon.waitForFlush();
  assert.equal(terminal.writes.join(""), "ordinary output");
});

test("recordable output stays aligned when a batch contains non-recordable text", async () => {
  const terminal = createTerminal();
  const recorded: string[] = [];
  const addon = createAddon({
    isRecordingActive: () => true,
    onRecordChunk: (chunk: string) => recorded.push(chunk),
  });
  addon.activate(terminal as unknown as Terminal);

  addon.queue("status text", { recordable: false });
  addon.queue("shell output", { recordable: true });
  await addon.waitForFlush();

  assert.deepEqual(recorded, ["shell output"]);
  assert.equal(terminal.writes.join(""), "status textshell output");
});

test("does not allocate segments while recording is inactive", async () => {
  const terminal = createTerminal();
  const addon = createAddon({
    isRecordingActive: () => false,
    onRecordChunk: () => {},
  });
  addon.activate(terminal as unknown as Terminal);

  addon.queue("output", { recordable: true });
  await addon.waitForFlush();
  assert.equal(terminal.writes.join(""), "output");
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

test("inactive output is discarded and serial recording respects chunk flags", async () => {
  const recorded: string[] = [];
  const writes: string[] = [];
  const addon = new TerminalOutputAddon({
    isSerial: () => true,
    isDisposed: () => false,
    isRecordingActive: () => true,
    onRecordChunk: (data) => recorded.push(data),
  });
  addon.queue("offline", { recordable: true });
  addon.activate({
    write(data: string, done?: () => void) {
      writes.push(data);
      done?.();
    },
  } as unknown as Terminal);
  addon.queue("status");
  addon.queue("echo", { recordable: true });
  await addon.waitForFlush();
  assert.deepEqual(writes, ["status", "echo"]);
  assert.deepEqual(recorded, ["echo"]);
});

for (const serial of [true, false]) {
  test(`recording follows arrival across toggles and close (serial=${serial})`, async () => {
    let active = false;
    const recorded: string[] = [];
    const addon = new TerminalOutputAddon({
      isSerial: () => serial,
      isDisposed: () => false,
      isRecordingActive: () => active,
      onRecordChunk: (data) => recorded.push(data),
    });
    const terminal = createTerminal({ autoParse: false });
    addon.activate(terminal as unknown as Terminal);
    const receive = (data: string) => addon.queue(data, { recordable: true });
    receive("before");
    active = true;
    receive("中文");
    addon.queue("local status");
    receive("\x1b[0m");
    active = false;
    receive("paused");
    active = true;
    receive("last\r\n");
    const pending = addon.waitForFlush();
    addon.dispose();
    terminal.flushCallbacks();
    await pending;
    receive("after close");
    assert.deepEqual(recorded, ["中文", "\x1b[0m", "last\r\n"]);
  });
}

for (const serial of [false, true]) {
  test(`重连按解析顺序清除旧输出并恢复隐藏光标，串口模式 ${serial}`, async (t) => {
    const terminal = new xterm.Terminal();
    const addon = createAddon({ isSerial: () => serial });
    terminal.loadAddon(addon);
    t.after(() => terminal.dispose());
    const replies: string[] = [];
    terminal.onData((data) => replies.push(data));

    // 旧会话已进入 xterm 的写队列，断开时停在未结束的 OSC 中。
    terminal.write("old\x1b[?25l\x1b]0;unfinished");
    addon.resetViewport();
    addon.queue("new\x1b[?25$p");
    await addon.waitForFlush();
    assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "new");
    assert.deepEqual(replies, ["\x1b[?25;1$y"]);

    addon.queue("\x1b[?25l\x1b[?25$p");
    await addon.waitForFlush();
    assert.equal(replies.at(-1), "\x1b[?25;2$y");
  });
}

test("drop discards same-turn queued batches before microtask drain", async () => {
  const terminal = createTerminal();
  const addon = createAddon();
  addon.activate(terminal as unknown as Terminal);

  addon.queue("stale-1");
  addon.queue("stale-2");
  addon.drop();
  addon.queue("fresh");
  await addon.waitForFlush();

  assert.equal(terminal.writes.join(""), "fresh");
});
