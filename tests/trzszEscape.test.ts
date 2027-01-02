import assert from "node:assert/strict";
import test from "node:test";
import {
  escapeCodes,
  escapeData,
  unescapeData,
} from "../src/utils/terminal/addons/trzsz/escape.ts";

test("转义配置往返一致（含转义引导字节自身被转义、全部 256 字节），无规则时原样返回引用", () => {
  const raw = Uint8Array.from([0, 1, 2, 255, 128]);
  const noCodes = escapeCodes([]);
  assert.equal(escapeData(raw, noCodes), raw);
  assert.equal(unescapeData(raw, noCodes), raw);
  const pairCodes = escapeCodes([
    ["\x03", "\x7f1"],
    ["\x1d", "\x7f2"],
  ]);
  const escaped = escapeData(Uint8Array.from([1, 2, 3, 4, 0x1d, 5]), pairCodes);
  assert.deepEqual(Array.from(escaped), [1, 2, 0x7f, 0x31, 4, 0x7f, 0x32, 5]);
  assert.deepEqual(Array.from(unescapeData(escaped, pairCodes)), [1, 2, 3, 4, 0x1d, 5]);
  for (const escapeChars of [
    [
      ["\x03", "\x7f1"],
      ["\x7f", "\x7f7"],
    ],
    [
      ["\x00", "\xee0"],
      ["\x0a", "\xee1"],
      ["\xff", "\xee2"],
    ],
  ]) {
    const codes = escapeCodes(escapeChars);
    const data = Uint8Array.from({ length: 256 }, (_, i) => i);
    assert.deepEqual(Array.from(unescapeData(escapeData(data, codes), codes)), Array.from(data));
  }
});

test("unescapeData 遇到末尾孤立引导字节或未知转义对时保留字面字节", () => {
  const codes = escapeCodes([["\x03", "\x7f1"]]);
  assert.deepEqual(Array.from(unescapeData(Uint8Array.from([1, 0x7f]), codes)), [1, 0x7f]);
  assert.deepEqual(
    Array.from(unescapeData(Uint8Array.from([0x7f, 0x99, 2]), codes)),
    [0x7f, 0x99, 2],
  );
});
