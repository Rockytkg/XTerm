import test from "node:test";
import assert from "node:assert/strict";
import {
  createFrameSender,
  inputSequenceCount,
} from "../src/utils/terminal/transport/frameSender.ts";
import type { SendableFrame } from "../src/utils/terminal/transport/frameSender.ts";

test("slow terminal preserves batch order without blocking another session", async () => {
  const calls: Array<Array<string | undefined>> = [];
  let release!: () => void;
  const sender = createFrameSender((frames) => {
    calls.push(frames.map((f) => f.data));
    if (calls.length === 1)
      return new Promise<void>((resolve) => {
        release = resolve;
      });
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
  release();
  await Promise.all([first, last]);
  assert.deepEqual(calls[2], ["c", "d"]);
  assert.equal(sender.drain("a"), undefined);
});

test("failed batch releases capacity and does not poison later sends", async () => {
  let count = 0;
  const sender = createFrameSender(() => {
    if (!count++) throw new Error("closed");
  });
  const frame = { sessionId: "a", data: "x".repeat(16 * 1024 * 1024) };
  const failed = assert.rejects(sender.send(frame), /closed/);
  await assert.rejects(sender.send(frame), /full/);
  await failed;
  await sender.send(frame);
  assert.equal(count, 1 + inputSequenceCount(frame.data.length));
});

test("large paste preserves surrogate pairs, CRLF and ordering across backpressure", async () => {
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
  assert.ok(parts[0].data!.endsWith("😀"));
  assert.ok(parts[1].data!.endsWith("\r\n"));
  assert.equal(parts.map((f) => f.data).join(""), data + "!");
});

test("oversized binary input is sliced lazily at base64 boundaries", async () => {
  const source = Buffer.alloc(1024 * 1024 + 2, 173);
  const chunks: Buffer[] = [];
  const sender = createFrameSender(async ([frame]) => {
    chunks.push(Buffer.from(frame.dataBase64!, "base64"));
  });
  await sender.send({
    sessionId: "a",
    inputSequence: 1,
    dataBase64: source.toString("base64").replace(/=+$/, ""),
  });
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks), source);
});

test("a partial paste failure rejects queued enter and allows fresh input", async () => {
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
