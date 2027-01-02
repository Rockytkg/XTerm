import assert from "node:assert/strict";
import test from "node:test";
import { clampNumber, normalizeNumberPreference } from "../src/utils/numberPreference.ts";
import {
  normalizeIntegerOption,
  normalizeNumberOption,
} from "../src/utils/terminalPanelHelpers.ts";

test("number clamping shares clampNumber across preference and terminal helpers", () => {
  for (const value of [undefined, "abc", Infinity, -Infinity]) {
    assert.equal(clampNumber(value, 7, 0, 10, true), 7);
    assert.equal(normalizeNumberOption(value, 7, 0, 10), 7);
    assert.equal(normalizeIntegerOption(value, 7, 0, 10), 7);
  }
  assert.equal(normalizeNumberOption(4.6, 7, 0, 10), 4.6);
  assert.equal(normalizeIntegerOption(4.6, 7, 0, 10), 5);
  assert.equal(normalizeNumberOption(99, 7, 0, 10), 10);

  const target = { fontSize: "20.4", ratio: "0.2" };
  normalizeNumberPreference(target, "fontSize", 14, 12, 18, true);
  normalizeNumberPreference(target, "ratio", 1, 1, 2);
  assert.deepEqual(target, { fontSize: 18, ratio: 1 });
});
