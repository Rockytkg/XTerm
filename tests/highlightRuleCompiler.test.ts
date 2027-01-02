import assert from "node:assert/strict";
import test from "node:test";
import { compileHighlightRuleSet } from "../src/utils/terminal/addons/highlight/ruleCompiler.ts";

const spans = (matches: Array<{ index: number; length: number }>) =>
  matches.map(({ index, length }) => ({ index, length }));

const compileLiterals = (pattern: string, ruleCount = 1) =>
  compileHighlightRuleSet(
    Array.from({ length: ruleCount }, (_, i) => ({
      caseSensitive: false,
      matchType: "text",
      pattern: i === 0 ? pattern : `q${i}`,
    })),
    "case-insensitive-literals",
  );

test("dense text matches do not starve regex rules and earlier hits beat dense later hits at limit", () => {
  const mixed = compileHighlightRuleSet(
    [
      { caseSensitive: true, foregroundColor: "#ffffff", matchType: "text", pattern: "x" },
      { backgroundColor: "#ff0000", matchType: "regex", regex: /ALERT/g },
    ],
    "mixed",
  ).collectMatches(`ALERT ${"x".repeat(80)}`, 32);
  assert.equal(
    mixed.some((m) => m.index === 0 && m.length === 5),
    true,
  );
  assert.equal(mixed.length, 32);

  for (const rules of [
    [{ matchType: "text", caseSensitive: true, pattern: "x|WARN" }],
    [{ regex: /x/g }, { regex: /WARN/g }],
  ]) {
    const compiled = compileHighlightRuleSet(rules, "dense");
    assert.deepEqual(spans(compiled.collectMatches("WARN" + "x".repeat(100), 2)), [
      { index: 0, length: 4 },
      { index: 4, length: 1 },
    ]);
  }
});

test("case-insensitive literals map original UTF-16 spans across matcher thresholds", () => {
  for (const ruleCount of [1, 3, 10]) {
    const compiled = compileLiterals("b", ruleCount);
    assert.deepEqual(spans(compiled.collectMatches("AİB", 32)), [{ index: 2, length: 1 }]);
    assert.deepEqual(spans(compiled.collectMatches("BİBİB", 32)), [
      { index: 0, length: 1 },
      { index: 2, length: 1 },
      { index: 4, length: 1 },
    ]);
    for (const pattern of ["i", "\u0307", "i\u0307"]) {
      assert.deepEqual(spans(compileLiterals(pattern, ruleCount).collectMatches("AİB", 32)), [
        { index: 1, length: 1 },
      ]);
    }
  }
  assert.deepEqual(spans(compileLiterals("ς").collectMatches("AΣ", 32)), [{ index: 1, length: 1 }]);
});

test("case-insensitive literals discard matches when lowercase offsets cannot be aligned", (t) => {
  const compiled = compileLiterals("b");
  const original = String.prototype.toLocaleLowerCase;
  String.prototype.toLocaleLowerCase = function () {
    return this.valueOf() === "AB" ? "b" : original.call(this);
  };
  t.after(() => {
    String.prototype.toLocaleLowerCase = original;
  });
  assert.deepEqual(compiled.collectMatches("AB", 32), []);
});

test("regex capture/optional/zero-width/unicode handling, literal overlap and capture group selection", () => {
  for (const [regex, text, index] of [
    [/ERROR|WARN/g, "WARN", 0],
    [/colou?r/g, "color", 0],
    [/(?=😀)|OK/gu, "😀OK", 2],
    [/OK/, "OK", 0],
  ] as Array<[RegExp, string, number]>) {
    const compiled = compileHighlightRuleSet([{ matchType: "regex", regex }], "regex");
    assert.deepEqual(spans(compiled.collectMatches(text, 8)), [
      { index, length: text.length - index },
    ]);
  }
  for (const count of [2, 4, 12]) {
    const patterns = ["aa", "aaa", ...Array(count).keys()].slice(0, count).join("|");
    const compiled = compileHighlightRuleSet(
      [{ matchType: "text", pattern: patterns, caseSensitive: true }],
      "suffix",
    );
    assert.deepEqual(spans(compiled.collectMatches("aaa", 8)), [
      { index: 0, length: 3 },
      { index: 0, length: 2 },
      { index: 1, length: 2 },
    ]);
  }
  assert.deepEqual(
    spans(
      compileHighlightRuleSet([{ regex: /foo:(foo)/g }], "capture").collectMatches("foo:foo", 1),
    ),
    [{ index: 4, length: 3 }],
  );
});
