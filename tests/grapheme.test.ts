import assert from "node:assert/strict";
import test from "node:test";
import {
  graphemeSegments,
  sliceGraphemePrefix,
  sliceGraphemeSuffix,
} from "../src/utils/grapheme.ts";

test("grapheme segments and prefix slicing never split clusters or surrogate pairs", () => {
  assert.deepEqual([...graphemeSegments("e\u0301👨‍👩‍👧‍👦x")], ["e\u0301", "👨‍👩‍👧‍👦", "x"]);
  const truncated = `${sliceGraphemePrefix(`${"a".repeat(21)}🙂x`, 22)}…`;
  assert.equal(truncated, `${"a".repeat(21)}…`);
  assert.ok(truncated.isWellFormed() && encodeURIComponent(truncated).length > 0);
  assert.equal(sliceGraphemePrefix("e\u0301x", 1), "");
  assert.equal(sliceGraphemePrefix("e\u0301x", 2), "e\u0301");
  assert.equal(sliceGraphemePrefix("👨‍👩‍👧‍👦x", 2), "");
  assert.equal(sliceGraphemePrefix("abc", 0), "");
});

test("suffix slicing starts on a complete grapheme boundary including long clusters", () => {
  const low = sliceGraphemeSuffix(`${"a".repeat(65536)}🙂${"b".repeat(65535)}`, 65536);
  assert.equal(low, "b".repeat(65535));
  assert.ok(low.isWellFormed());
  const high = sliceGraphemeSuffix(`${"a".repeat(65537)}🙂${"b".repeat(65534)}`, 65536);
  assert.equal(high, `🙂${"b".repeat(65534)}`);
  assert.ok(high.isWellFormed());
  assert.equal(sliceGraphemeSuffix("x👨‍👩‍👧‍👦y", 12), "👨‍👩‍👧‍👦y");
  assert.equal(sliceGraphemeSuffix("x👨‍👩‍👧‍👦y", 11), "y");
  assert.equal(sliceGraphemeSuffix("abc", 0), "");
  assert.equal(sliceGraphemeSuffix("ba" + "\u0301".repeat(200) + "c", 50), "c");
});
