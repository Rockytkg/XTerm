import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import scss from "postcss-scss";
import { createGenerator } from "unocss";
import unoConfig from "../uno.config.ts";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

function effectiveSelectors(rule: any) {
  const chain = [];
  for (let node = rule; node?.type === "rule"; node = node.parent) {
    chain.unshift(node.selectors ?? [node.selector]);
  }
  return chain.map((selectors) => selectors.join(", ")).join(" ");
}

function directDecls(rule: any, prop: string) {
  return rule.nodes
    .filter((node: any) => node.type === "decl" && node.prop === prop)
    .map((node: any) => node.value);
}

function lastDecl(rule: any, prop: string) {
  const values = directDecls(rule, prop);
  return values.at(-1);
}

function checkSingleFocusRing(root: any, sourceLabel: string) {
  const violations: string[] = [];
  root.walkRules((rule: any) => {
    const selector = effectiveSelectors(rule);
    if (!selector.includes(":focus")) return;

    const outlines = [
      ...directDecls(rule, "outline"),
      ...directDecls(rule, "outline-color"),
    ].filter((value) => !value.includes("none") && !value.includes("transparent"));
    const shadows = directDecls(rule, "box-shadow").filter(
      (value: string) => value.includes("--focus-ring") || value.includes("--accent-glow"),
    );
    const accentBorders = ["border", "border-color", "border-top-color", "border-bottom-color"]
      .flatMap((prop) => directDecls(rule, prop))
      .filter((value) => value.includes("var(--accent)"));

    if (outlines.length && shadows.length) {
      violations.push(`${selector}: outline 与 box-shadow 焦点环叠加`);
    }
    if (accentBorders.length && shadows.length) {
      violations.push(`${selector}: accent 边框与焦点光晕叠加`);
    }
  });
  assert.deepEqual(violations, [], `${sourceLabel} 存在多重焦点外框`);
}

test("SCSS focus rules never stack outline, accent border and glow ring", () => {
  const src = join(rootDir, "src");
  for (const file of readdirSync(src, { recursive: true }) as string[]) {
    if (!/\.(scss|vue)$/.test(file)) continue;
    const content = readFileSync(join(src, file), "utf8");
    const blocks = file.endsWith(".vue")
      ? Array.from(content.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g), (match) => match[1])
      : [content];
    for (const css of blocks) {
      if (css.includes(":focus")) checkSingleFocusRing(scss.parse(css, { from: file }), file);
    }
  }
});

test("dialog focus fallback does not override utility outline-none", () => {
  const stylesRoot = scss.parse(readFileSync(join(rootDir, "src/styles.scss"), "utf8"));
  stylesRoot.walkRules((rule) => {
    const selector = rule.selectors.join(",");
    assert.ok(
      !(selector.includes(".dialog-content") && selector.includes(":focus-visible")),
      "弹窗容器不得再用高优先级 :focus-visible 覆盖子控件 outline",
    );
  });

  const baseRoot = scss.parse(readFileSync(join(rootDir, "src/styles/base.scss"), "utf8"));
  let baseFocusFound = false;
  baseRoot.walkRules((rule) => {
    if (!rule.selectors.join(",").includes(":focus-visible")) return;
    baseFocusFound = true;
    assert.equal(rule.parent!.type, "atrule");
    assert.equal((rule.parent as any).name, "layer");
    assert.equal((rule.parent as any).params, "base");
    assert.ok(rule.selector.includes(":where("));
    assert.equal(lastDecl(rule, "outline"), "2px solid var(--accent)");
  });
  assert.ok(baseFocusFound, "base 层应提供统一键盘焦点兜底 outline");
});

test("ui-input and related shortcuts emit only one focus border/ring", async () => {
  const uno = await createGenerator(unoConfig);
  const { css } = await uno.generate(
    "ui-input ui-input-inline conn-protocol-card sftp-inline-name-input ui-button ui-icon-button",
    { preflights: false },
  );
  const root = scss.parse(css);

  function rulesFor(selector: string) {
    const matches: any[] = [];
    root.walkRules(selector, (rule) => {
      matches.push(rule);
    });
    assert.ok(matches.length, `缺少 ${selector} 规则`);
    return matches;
  }

  for (const selector of [".ui-input:focus", ".ui-input-inline:focus"]) {
    for (const rule of rulesFor(selector)) {
      assert.equal(lastDecl(rule, "border-color"), "var(--accent)");
      assert.equal(lastDecl(rule, "box-shadow"), undefined);
      assert.equal(lastDecl(rule, "outline-color"), undefined);
    }
  }

  for (const selector of [".conn-protocol-card:focus-visible", ".sftp-inline-name-input"]) {
    for (const rule of rulesFor(selector)) {
      assert.equal(lastDecl(rule, "box-shadow"), undefined, `${selector} 不应再叠光晕阴影`);
    }
  }

  const inlineRule = rulesFor(".ui-input-inline")[0];
  assert.equal(lastDecl(inlineRule, "height"), "32px");
  assert.equal(lastDecl(inlineRule, "padding-left"), "10px");
  assert.equal(lastDecl(inlineRule, "border-radius"), "7px");

  for (const selector of [".ui-button:focus-visible", ".ui-icon-button:focus-visible"]) {
    const rule = rulesFor(selector)[0];
    assert.equal(lastDecl(rule, "--un-shadow"), "var(--focus-ring)");
    assert.ok(lastDecl(rule, "box-shadow")?.includes("var(--un-shadow)"));
    assert.ok(lastDecl(rule, "outline")!.includes("transparent"));
  }
});
