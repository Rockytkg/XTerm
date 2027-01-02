import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Vue 对缺省 Boolean prop 强转为 false 的前提是声明对象没有 default 键；
// 受控/非受控双模 open 必须保留 default: undefined，否则 props.open ?? internalOpen 恒为 false。
for (const file of ["src/components/AddConnectionDialog.vue", "src/components/ConnectDialog.vue"]) {
  test(`${file} 为双模 open 显式声明 default: undefined`, () => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const propsBlock =
      source.match(/defineProps<\{[\s\S]*?\}>\(\)|defineProps<\{[\s\S]*?>\(\)/)?.[0] ?? "";
    assert.match(propsBlock, /open\?:\s*boolean/);
    assert.match(source, /\bopen:\s*undefined,/);
    assert.match(source, /props\.open\s*\?\?\s*internalOpen\.value/);
  });
}
