import assert from "node:assert/strict";
import test from "node:test";
import { cssColorToRgb, oklchToHex } from "../src/utils/color.js";

test("oklchToHex converts theme token values to sRGB hex", () => {
  // tokens.scss 的 light/dark --bg-primary
  assert.equal(oklchToHex("oklch(98.2% 0.005 255deg)"), "#f7f9fc");
  assert.equal(oklchToHex("oklch(16% 0.012 260deg)"), "#0a0d12");
});

test("oklchToHex passes through unparseable input", () => {
  assert.equal(oklchToHex("not-a-color"), "not-a-color");
});

test("cssColorToRgb parses oklch computed values", () => {
  assert.deepEqual(cssColorToRgb("oklch(98.2% 0.005 255)"), { r: 247, g: 249, b: 252 });
  assert.deepEqual(cssColorToRgb("oklch(0.982 0.005 255)"), { r: 247, g: 249, b: 252 });
});

test("cssColorToRgb parses rgb()/rgba() with legacy and modern separators", () => {
  assert.deepEqual(cssColorToRgb("rgb(247, 248, 250)"), { r: 247, g: 248, b: 250 });
  assert.deepEqual(cssColorToRgb("rgb(247 248 250)"), { r: 247, g: 248, b: 250 });
  assert.deepEqual(cssColorToRgb("rgba(16, 18, 24, 0.62)"), { r: 16, g: 18, b: 24 });
  assert.deepEqual(cssColorToRgb("rgb(16 18 24 / 62%)"), { r: 16, g: 18, b: 24 });
});

test("cssColorToRgb parses hex and rejects transparent or unknown values", () => {
  assert.deepEqual(cssColorToRgb("#f7f8fa"), { r: 247, g: 248, b: 250 });
  assert.equal(cssColorToRgb("rgba(0, 0, 0, 0)"), null);
  assert.equal(cssColorToRgb("transparent"), null);
  assert.equal(cssColorToRgb(""), null);
  assert.equal(cssColorToRgb("var(--bg-primary)"), null);
});
