import assert from "node:assert/strict";
import test from "node:test";
import { decodeBuffer, encodeBuffer } from "../src/utils/terminal/addons/trzsz/bytes.ts";

test("encodeBuffer/decodeBuffer 往返 UTF-8 与空值，并在解压过程中拒绝超行上限炸弹与非法载荷", () => {
  const value = "hello 世界 ".repeat(1000);
  assert.equal(new TextDecoder().decode(decodeBuffer(encodeBuffer(value))), value);
  assert.equal(decodeBuffer(encodeBuffer("")).length, 0);
  assert.throws(() => decodeBuffer(encodeBuffer("A".repeat(20 * 1024 * 1024))), /too large/);
  assert.throws(() => decodeBuffer("!!!not-base64!!!"));
});
