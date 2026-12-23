import assert from "node:assert/strict";
import test from "node:test";
import {
  applyUiTheme,
  resolveEffectiveTheme,
  normalizeUiThemePreset,
  resolveUiThemeAttribute,
} from "../src/utils/uiThemes.js";

test("normalizeUiThemePreset keeps known presets and falls back to default", () => {
  assert.equal(normalizeUiThemePreset("solarized"), "solarized");
  assert.equal(normalizeUiThemePreset("github"), "github");
  assert.equal(normalizeUiThemePreset("default"), "default");
  assert.equal(normalizeUiThemePreset("unknown"), "default");
  assert.equal(normalizeUiThemePreset(""), "default");
  assert.equal(normalizeUiThemePreset(undefined), "default");
});

test("resolveUiThemeAttribute maps preset and effective mode to the CSS attribute", () => {
  assert.equal(resolveUiThemeAttribute("default", "light"), "");
  assert.equal(resolveUiThemeAttribute("default", "dark"), "");
  assert.equal(resolveUiThemeAttribute("solarized", "light"), "solarized-light");
  assert.equal(resolveUiThemeAttribute("solarized", "dark"), "solarized-dark");
  assert.equal(resolveUiThemeAttribute("github", "light"), "github-light");
  assert.equal(resolveUiThemeAttribute("github", "dark"), "github-dark");
  assert.equal(resolveUiThemeAttribute("bogus", "dark"), "");
});

test("only auto follows changes to the system color scheme", () => {
  for (const dark of [true, false]) {
    assert.equal(resolveEffectiveTheme("auto", dark), dark ? "dark" : "light");
    assert.equal(resolveEffectiveTheme("light", dark), "light");
    assert.equal(resolveEffectiveTheme("dark", dark), "dark");
    assert.equal(resolveEffectiveTheme("invalid", dark), "light");
  }
});

test("theme application skips unchanged palettes and clears stale presets", () => {
  const root = { dataset: {} };
  assert.equal(applyUiTheme(root, "dark", "github-dark"), true);
  assert.deepEqual(root.dataset, { theme: "dark", uiTheme: "github-dark" });
  assert.equal(applyUiTheme(root, "dark", "github-dark"), false);
  assert.equal(applyUiTheme(root, "dark", "solarized-dark"), true);
  assert.equal(applyUiTheme(root, "light", ""), true);
  assert.deepEqual(root.dataset, { theme: "light" });
  assert.equal(applyUiTheme(root, "light", ""), false);
});
