import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function collectVueFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectVueFiles(full));
    else if (entry.name.endsWith(".vue")) files.push(full);
  }
  return files;
}

test("原生元素不使用 title 提示属性（提示统一走 AppTooltip）", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const violations: string[] = [];
  for (const file of collectVueFiles(srcRoot)) {
    const template =
      readFileSync(file, "utf8").match(/<template[^>]*>([\s\S]*?)<\/template>/)?.[1] ?? "";
    for (const match of template.matchAll(/<[a-z][a-z0-9-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/g)) {
      if (/\s(?:title|:title|v-bind:title)\s*=/.test(match[0])) {
        violations.push(file);
        break;
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("index.html 首屏内联样式与 index.css 声明相同的 @layer 层序", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const html = readFileSync(join(root, "index.html"), "utf8");
  const indexCss = readFileSync(join(root, "src/styles/index.css"), "utf8");
  const layerOrder = (text: string) => text.match(/@layer\s+([a-z,\s]+);/)?.[1].replace(/\s+/g, "");
  assert.ok(layerOrder(html), "index.html 应声明层序");
  assert.equal(layerOrder(html), layerOrder(indexCss));
});
