import test from "node:test";
import assert from "node:assert/strict";
import {
  createFrameSender,
  inputSequenceCount,
} from "../src/utils/terminal/transport/frameSender.ts";
import type { SendableFrame } from "../src/utils/terminal/transport/frameSender.ts";

test("慢会话保序不阻塞其它会话，失败批次释放额度且不毒化后续发送", async () => {
  const calls: Array<Array<string | undefined>> = [];
  const gate = Promise.withResolvers<void>();
  let blockFirst = true;
  const sender = createFrameSender(async (frames) => {
    calls.push(frames.map((f) => f.data));
    if (blockFirst) {
      blockFirst = false;
      await gate.promise;
    }
  });
  const send = (data: string) => sender.send({ sessionId: "a", data });
  const first = send("a");
  send("b");
  await Promise.resolve();
  send("c");
  const last = send("d");
  await sender.send({ sessionId: "b", data: "independent" });
  assert.deepEqual(calls, [["a", "b"], ["independent"]]);
  assert.equal(sender.drain("a"), last);
  gate.resolve();
  await Promise.all([first, last]);
  assert.deepEqual(calls[2], ["c", "d"]);
  assert.equal(sender.drain("a"), undefined);
  let count = 0;
  const failing = createFrameSender(() => {
    if (!count++) throw new Error("closed");
  });
  const big = { sessionId: "a", data: "x".repeat(16 * 1024 * 1024) };
  const failed = assert.rejects(failing.send(big), /closed/);
  await assert.rejects(failing.send(big), /full/);
  await failed;
  await failing.send(big);
  assert.equal(count, 1 + inputSequenceCount(big.data.length));
});

test("大粘贴跨背压分片保留代理对/CRLF/序号，base64 二进制在分片边界切分可无损还原", async () => {
  const parts: SendableFrame[] = [];
  const sender = createFrameSender(async ([frame]) => {
    await Promise.resolve();
    parts.push(frame);
  });
  const data = "a".repeat(131071) + "😀" + "b".repeat(131071) + "\r\n" + "end";
  const first = sender.send({ sessionId: "a", inputSequence: 1, data });
  const next = sender.send({
    sessionId: "a",
    inputSequence: 1 + inputSequenceCount(data.length),
    data: "!",
  });
  await Promise.all([first, next]);
  assert.deepEqual(
    parts.map((f) => f.inputSequence),
    [1, 2, 3, 4],
  );
  assert.ok(parts[0].data!.endsWith("😀") && parts[1].data!.endsWith("\r\n"));
  assert.equal(parts.map((f) => f.data).join(""), data + "!");
  const source = Buffer.alloc(1024 * 1024 + 2, 173);
  const chunks: Buffer[] = [];
  const binSender = createFrameSender(async ([frame]) => {
    chunks.push(Buffer.from(frame.dataBase64!, "base64"));
  });
  await binSender.send({
    sessionId: "a",
    inputSequence: 1,
    dataBase64: source.toString("base64").replace(/=+$/, ""),
  });
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks), source);
});

test("部分粘贴失败时同队列回车等后缀一并拒绝，新输入另起队列可继续发送", async () => {
  const sent: Array<string | undefined> = [];
  const sender = createFrameSender(([frame]) => {
    if (frame.data === "tail") throw new Error("write failed");
    sent.push(frame.data);
  });
  const send = (data: string) => sender.send({ sessionId: "a", data });
  const prefix = "x".repeat(131072);
  await Promise.all([
    assert.rejects(send(prefix + "tail"), /write failed/),
    assert.rejects(send("\r"), /write failed/),
  ]);
  await send("fresh");
  assert.deepEqual(sent, [prefix, "fresh"]);
});
