import assert from "node:assert/strict";
import test from "node:test";
import {
  applyUiTheme,
  resolveEffectiveTheme,
  resolveUiThemeAttribute,
} from "../src/utils/uiThemes.ts";

test("resolveUiThemeAttribute normalizes presets and modes to CSS attribute values", () => {
  assert.equal(resolveUiThemeAttribute("default", "light"), "");
  assert.equal(resolveUiThemeAttribute("default", "dark"), "");
  assert.equal(resolveUiThemeAttribute("solarized", "light"), "solarized-light");
  assert.equal(resolveUiThemeAttribute("solarized", "dark"), "solarized-dark");
  assert.equal(resolveUiThemeAttribute("github", "light"), "github-light");
  assert.equal(resolveUiThemeAttribute("github", "dark"), "github-dark");
  assert.equal(resolveUiThemeAttribute("bogus", "dark"), "");
  assert.equal(resolveUiThemeAttribute(undefined, "dark"), "");
  assert.equal(resolveUiThemeAttribute("github", "other"), "github-light");
});

test("resolveEffectiveTheme and applyUiTheme only update on effective changes and clear stale presets", () => {
  for (const dark of [true, false]) {
    assert.equal(resolveEffectiveTheme("auto", dark), dark ? "dark" : "light");
    assert.equal(resolveEffectiveTheme("light", dark), "light");
    assert.equal(resolveEffectiveTheme("dark", dark), "dark");
    assert.equal(resolveEffectiveTheme("invalid", dark), "light");
  }
  const root = { dataset: {} as Record<string, string | undefined> };
  assert.equal(applyUiTheme(root, "dark", "github-dark"), true);
  assert.equal(applyUiTheme(root, "dark", "github-dark"), false);
  assert.equal(applyUiTheme(root, "dark", "solarized-dark"), true);
  assert.equal(applyUiTheme(root, "light", ""), true);
  assert.deepEqual(root.dataset, { theme: "light" });
  assert.equal(applyUiTheme(root, "light", ""), false);
});
