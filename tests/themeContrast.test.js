import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import scss from "postcss-scss";
import { cssColorToRgb } from "../src/utils/color.js";

const palettes = new Map();
const sheet = scss.parse(
  readFileSync(new URL("../src/styles/tokens.scss", import.meta.url), "utf8"),
);
sheet.walkRules((rule) => {
  const tokens = {};
  rule.walkDecls(/^--/, ({ prop, value }) => {
    tokens[prop.slice(2)] = value;
  });
  if (tokens["bg-primary"]) palettes.set(rule.selectors[0], tokens);
});

function luminance(value) {
  const rgb = cssColorToRgb(value === "white" || value === "#fff" ? "#ffffff" : value);
  assert.ok(rgb, `Unsupported color ${value}`);
  const [r, g, b] = [rgb.r, rgb.g, rgb.b].map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 原配色部分组合低于 4.5:1，按各组最低对比度保留回归检查。
// 顺序为主文字、次文字、辅助文字、白字按钮、终端文字、终端弱化文字。
const contrastFloors = {
  "default-light": [4.5, 4.43, 2.42, 2.03, 4.5, 4.5],
  "default-dark": [4.5, 4.5, 2.98, 1.54, 4.5, 4.5],
  "github-light": [4.5, 4.5, 2.6, 4.5, 4.5, 4.5],
  "github-dark": [4.5, 4.5, 3.31, 1.94, 4.5, 4.5],
  "solarized-light": [3.96, 3.28, 1.97, 3.15, 4.12, 2.47],
  "solarized-dark": [3.93, 3.32, 2.36, 2.75, 4.5, 3.36],
};

for (const mode of ["light", "dark"]) {
  for (const preset of ["default", "github", "solarized"]) {
    test(`${preset} ${mode} preserves original contrast`, () => {
      const base = palettes.get(mode === "dark" ? ':root[data-theme="dark"]' : ":root");
      const overrides = palettes.get(`:root[data-ui-theme="${preset}-${mode}"]`);
      assert.ok(base && (preset === "default" || overrides));
      const tokens = { ...base, ...overrides };
      const [primary, secondary, tertiary, solid, terminal, dim] =
        contrastFloors[`${preset}-${mode}`];
      function check(fg, bg, minimum) {
        const a = luminance(fg === "white" ? fg : tokens[fg]);
        const b = luminance(tokens[bg]);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(ratio >= minimum, `${fg} on ${bg}: ${ratio.toFixed(2)}`);
      }
      for (const surface of ["primary", "secondary", "tertiary"]) {
        check("text-primary", `bg-${surface}`, primary);
        check("text-secondary", `bg-${surface}`, secondary);
        check("text-tertiary", `bg-${surface}`, tertiary);
      }
      for (const tone of [
        "accent",
        "accent-hover",
        "accent-active",
        "danger",
        "info",
        "success",
        "warning",
      ]) {
        check("white", tone, solid);
      }
      if (mode === "light" && preset === "default") {
        check("accent", "accent-light", 3.09);
        for (const [tone, floor] of Object.entries({
          success: 1.85,
          warning: 1.75,
          danger: 2.59,
          info: 2.21,
        })) {
          check(tone, `${tone}-bg`, floor);
        }
      }
      check("text-terminal", "bg-terminal", terminal);
      check("text-terminal-dim", "bg-terminal", dim);
    });
  }
}
