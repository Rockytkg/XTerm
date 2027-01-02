import assert from "node:assert/strict";
import test from "node:test";
import { TransferBuffer } from "../src/utils/terminal/addons/trzsz/terminalBuffer.ts";

function utf8(value: string) {
  return new TextEncoder().encode(value);
}

test("readLine 跨分片拼接去换行，readWindowsLine 停在 ! 标记并剥离 VT 序列", async () => {
  const buffer = new TransferBuffer();
  buffer.add(utf8("#SU"));
  buffer.add(utf8("CC:42"));
  buffer.add(utf8("\nrest\n"));
  assert.equal(await buffer.readLine(), "#SUCC:42");
  assert.equal(await buffer.readLine(), "rest");
  buffer.add(utf8("#SUCC:42!\n#SU\x1b[2KCC:42!\n"));
  assert.equal(await buffer.readWindowsLine(), "#SUCC:42");
  assert.equal(await buffer.readWindowsLine(), "#SUCC:42");
});

test("readBinary 跨分片精确读取指定字节数，drain 清空已排队旧数据", async () => {
  const buffer = new TransferBuffer();
  buffer.add(Uint8Array.from([1, 2, 3]));
  buffer.add(Uint8Array.from([4, 5, 6, 7]));
  assert.deepEqual(Array.from(await buffer.readBinary(5)), [1, 2, 3, 4, 5]);
  assert.deepEqual(Array.from(await buffer.readBinary(2)), [6, 7]);
  buffer.add(utf8("old\n"));
  buffer.drain();
  buffer.add(utf8("new\n"));
  assert.equal(await buffer.readLine(), "new");
});

test("中断字节 0x03、stop 后待处理/后续读取、队列压缩后残余数据均拒绝为 Stopped", async () => {
  const interrupted = new TransferBuffer();
  interrupted.add(utf8("abc\x03def\n"));
  await assert.rejects(interrupted.readLine(), /Interrupted/);
  const pendingBuffer = new TransferBuffer();
  const pending = pendingBuffer.readLine();
  pendingBuffer.stop();
  await assert.rejects(pending, /Stopped/);
  pendingBuffer.add(utf8("ignored\n"));
  await assert.rejects(pendingBuffer.readLine(), /Stopped/);
  const compacted = new TransferBuffer();
  for (let i = 0; i < 600; i++) compacted.add(utf8(i + "\n"));
  for (let i = 0; i < 599; i++) assert.equal(await compacted.readLine(), String(i));
  compacted.stop();
  await assert.rejects(compacted.readLine(), /Stopped/);
});

test("excess transfer backlog rejects the pending read and clears the queue", async () => {
  const buffer = new TransferBuffer();
  const pending = buffer.readLine();
  const chunk = new Uint8Array(1024 * 1024);
  for (let i = 0; i < 33; i++) buffer.add(chunk);
  await assert.rejects(pending, /buffer limit/);
});
