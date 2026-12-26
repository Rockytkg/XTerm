import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createScriptChecker } from "../src/utils/scriptDiagnostics.js";

const directory = new URL(".", import.meta.resolve("typescript"));
const check = createScriptChecker(
  Object.fromEntries(
    readdirSync(directory)
      .filter((name) => name.startsWith("lib.") && name.endsWith(".d.ts"))
      .map((name) => [name, readFileSync(new URL(name, directory), "utf8")]),
  ),
);

test("ESLint checks script bodies without shifting UTF-16 offsets", () => {
  const text = 'await xterm.sendLine("你好👋");\nconst unused = 1;\nreturn 1 == "2";';
  const items = check(text, "js", true);
  const unused = items.filter((item) => item.source === "ESLint no-unused-vars");
  assert.equal(unused.length, 1);
  assert.equal(text.slice(unused[0].from, unused[0].to), "unused");
  assert.ok(items.some((item) => item.source === "ESLint eqeqeq"));
  assert.deepEqual(check("await xterm.sendLine('hello'); return;", "js", true), []);
});

test("single-file type checks reuse standard libraries and refresh after edits", () => {
  assert.ok(check('export const n: number = "1";', "ts").some((item) => item.source === "TS2322"));
  assert.deepEqual(check("export const n: number = 1;", "ts"), []);
  assert.ok(
    check("export const a = [1].map(n => n.toUpperCase());", "js").some(
      (item) => item.source === "TS2339",
    ),
  );
  assert.ok(check("const n = 2;", "ts").some((item) => item.severity === "warning"));
  for (const extension of ["jsx", "tsx"]) {
    assert.deepEqual(check("const Comp = () => <div/>; export default <Comp/>;", extension), []);
  }
  const broken = "const a =";
  const items = check(broken, "js");
  assert.ok(items.length > 0);
  assert.ok(
    items.every((item) => item.from >= 0 && item.from < item.to && item.to <= broken.length),
  );
});
