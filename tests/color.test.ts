import assert from "node:assert/strict";
import test from "node:test";
import { cssColorToRgb } from "../src/utils/color.ts";

test("cssColorToRgb parses oklch, rgb/rgba and hex while rejecting transparent/invalid input", () => {
  assert.deepEqual(cssColorToRgb("oklch(98.2% 0.005 255)"), { r: 247, g: 249, b: 252 });
  assert.deepEqual(cssColorToRgb("oklch(0.16 0.012 260deg)"), { r: 10, g: 13, b: 18 });
  assert.deepEqual(cssColorToRgb("rgb(247, 248, 250)"), { r: 247, g: 248, b: 250 });
  assert.deepEqual(cssColorToRgb("rgb(247 248 250 / 62%)"), { r: 247, g: 248, b: 250 });
  assert.deepEqual(cssColorToRgb("rgba(16, 18, 24, 0.62)"), { r: 16, g: 18, b: 24 });
  assert.deepEqual(cssColorToRgb("#f7f8fa"), { r: 247, g: 248, b: 250 });
  for (const value of ["rgba(0, 0, 0, 0)", "transparent", "", "var(--bg-primary)", "#fff"]) {
    assert.equal(cssColorToRgb(value), null, value);
  }
});
