import assert from "node:assert/strict";
import test from "node:test";
import { base64ToBytes, bytesToBase64 } from "../src/utils/base64.ts";
import { decodeTerminalOutputBytes } from "../src/utils/terminalOutputPayload.ts";

test("Base64 fallback respects subarray boundaries and partial final blocks", () => {
  const data = Uint8Array.from({ length: 65540 }, (_, i) => (i * 137) ^ (i >> 8));
  for (const size of [0, 1, 2, 255, 256, 257, 258, 12287, 12288, 12289, 12291, 65536]) {
    const bytes = data.subarray(3, 3 + size);
    Object.defineProperty(bytes, "toBase64", { value: undefined });
    const padded = Buffer.from(bytes).toString("base64");
    assert.equal(bytesToBase64(bytes), padded);
    assert.equal(bytesToBase64(bytes, true), padded.replace(/=+$/, ""));
  }
});

test("base64ToBytes strict mode rejects invalid characters while loose mode tolerates them", () => {
  const clean = btoa("hello world");
  assert.deepEqual([...base64ToBytes(clean)], [...Buffer.from("hello world")]);
  assert.throws(() => base64ToBytes("!!!not-base64!!!"));

  const noisy = `!! ${clean.slice(0, 4)}@@${clean.slice(4)}`;
  assert.deepEqual([...base64ToBytes(noisy, { loose: true })], [...Buffer.from("hello world")]);
  assert.deepEqual([...decodeTerminalOutputBytes(noisy)], [...Buffer.from("hello world")]);
  // '=' 填充处即停止手动容错解码，不吞后续内容。
  assert.deepEqual([...base64ToBytes("aGk=YWJj", { loose: true })], [...Buffer.from("hi")]);
});
