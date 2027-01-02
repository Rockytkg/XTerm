import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLiteralMatcher,
  matchLiteralPatterns,
} from "../src/services/scripting/scriptMatcher.ts";
import type { LiteralMatcher } from "../src/services/scripting/scriptMatcher.ts";

test("多模式匹配与逐项查找的起点和优先级一致", () => {
  for (const patterns of [
    ["abcd", "b", "ab", "abcd"],
    ["he", "she", "hers", "his"],
    ["abcd", "bc", "c"],
    ["😀#", /x/, "#", "提示😀"],
    ["aaa", "aa", "a"],
  ]) {
    const matcher = buildLiteralMatcher(patterns) as LiteralMatcher;
    for (const text of ["xxabcd", "ushers", "abc", "提示😀#", "aaaaaa", ""]) {
      for (let offset = 0; offset <= text.length; offset++) {
        let expected: {
          index: number;
          patternIndex: number;
          text: string;
          groups: string[];
        } | null = null;
        patterns.forEach((pattern, patternIndex) => {
          if (typeof pattern !== "string") return;
          const index = text.indexOf(pattern, offset);
          if (index >= 0 && (!expected || index < expected.index)) {
            expected = { index, patternIndex, text: pattern, groups: [] };
          }
        });
        assert.deepEqual(matchLiteralPatterns(text, matcher, offset), expected);
      }
    }
  }
});
