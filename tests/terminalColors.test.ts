import assert from "node:assert/strict";
import test from "node:test";
import {
  TERMINAL_THEME_NAMES,
  getTerminalStatusPalette,
  getTerminalTheme,
} from "../src/utils/terminalColors.ts";

const COLOR_PATTERN = /^(#[0-9a-f]{6}|rgba?\(\d+, \d+, \d+(, 0?\.\d+)?\))$/i;

test("内置主题配色字段完整合法、提示色不与背景撞色，未知主题回退默认主题", () => {
  assert.ok(TERMINAL_THEME_NAMES.length > 0);
  for (const name of TERMINAL_THEME_NAMES) {
    const theme = getTerminalTheme(name);
    for (const [key, value] of Object.entries(theme)) {
      if (key === "extendedAnsi") {
        assert.equal(value.length, 240, name);
        continue;
      }
      if (typeof value === "string" && value !== "transparent")
        assert.match(value, COLOR_PATTERN, `${name}.${key}`);
    }
    const palette = getTerminalStatusPalette(name);
    assert.notEqual(palette.hint.toLowerCase(), theme.background.toLowerCase(), name);
    for (const key of ["boot", "hint", "success", "error", "info"] as const) {
      assert.match(palette[key], COLOR_PATTERN, `${name}.${key}`);
    }
  }
  assert.equal(getTerminalTheme("does-not-exist"), getTerminalTheme("default"));
  assert.equal(getTerminalTheme(undefined as unknown as string), getTerminalTheme("default"));
});
