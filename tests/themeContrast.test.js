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

for (const mode of ["light", "dark"]) {
  for (const preset of ["default", "github", "solarized"]) {
    test(`${preset} ${mode} text and solid controls meet 4.5:1 contrast`, () => {
      const base = palettes.get(mode === "dark" ? ':root[data-theme="dark"]' : ":root");
      const overrides = palettes.get(`:root[data-ui-theme="${preset}-${mode}"]`);
      assert.ok(base && (preset === "default" || overrides));
      const tokens = { ...base, ...overrides };
      function check(fg, bg) {
        const a = luminance(tokens[fg]);
        const b = luminance(tokens[bg]);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(ratio >= 4.5, `${fg} on ${bg}: ${ratio.toFixed(2)}`);
      }
      for (const surface of ["primary", "secondary", "tertiary"]) {
        for (const text of ["primary", "secondary", "tertiary"]) {
          check(`text-${text}`, `bg-${surface}`);
        }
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
        check("on-solid", tone);
      }
      if (mode === "light" && preset === "default") {
        check("accent", "accent-light");
        for (const tone of ["success", "warning", "danger", "info"]) {
          check(tone, `${tone}-bg`);
        }
      }
      check("text-terminal", "bg-terminal");
      check("text-terminal-dim", "bg-terminal");
    });
  }
}
