import assert from "node:assert/strict";
import test from "node:test";
import { bytesToBase64 } from "../src/utils/base64.js";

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
