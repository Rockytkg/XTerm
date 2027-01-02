import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// pnpm 可以成功安装仅修改 TypeScript 的补丁，但 Vite 实际加载的是预编译产物。
// 用补丁自带的 Git blob ID 校验安装结果，无需启动 Git，也无需保留第二份校验表。
for (const patch of readdirSync("patches").filter(
  (name) => name.startsWith("@xterm__") && name.endsWith(".patch"),
)) {
  test(`${patch} matches installed sources and both runtime bundles`, () => {
    const spec = patch.slice(0, -".patch".length).replace("__", "/");
    const dir = join("node_modules", spec.slice(0, spec.lastIndexOf("@")));
    const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    assert.equal(spec, `${name}@${version}`);

    const diff = readFileSync(join("patches", patch), "utf8");
    const expected = new Set(["js", "mjs", "ts"]);
    for (const [, path, hash] of diff.matchAll(
      /^diff --git a\/(\S+) b\/\1\r?\nindex \w+\.\.(\w+)/gm,
    )) {
      const bytes = readFileSync(join(dir, path));
      const actual = createHash("sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
      assert.equal(actual.slice(0, hash.length), hash, path);
      expected.delete(path.split(".").pop()!);
    }
    assert.deepEqual([...expected], [], "缺少源代码或运行时产物补丁");
  });
}
