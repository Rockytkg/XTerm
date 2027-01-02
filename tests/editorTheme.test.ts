import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorChromeTheme } from "../src/utils/editorTheme.ts";

const chromeRules = EditorState.create({ extensions: [editorChromeTheme] })
  .facet(EditorView.styleModule)
  .flatMap((mod) => (mod as { rules?: string[] }).rules ?? []);

test("empty fold and lint gutters override CodeMirror flex !important base rule", () => {
  const foldRule = chromeRules.find((rule) => rule.includes(".cm-foldGutter:not("));
  const lintRule = chromeRules.find((rule) =>
    rule.includes(".cm-gutter-lint:not(:has(.cm-lint-marker))"),
  );

  assert.ok(foldRule?.includes(":not(:first-child)"), "fold gutter ignores its spacer element");
  assert.ok(foldRule?.includes("display: none !important"));
  assert.ok(lintRule?.includes("display: none !important"));
});

test("bracket highlight rules also cover the focused editor selector", () => {
  const matching = chromeRules.find((rule) => rule.includes(".cm-matchingBracket,"));
  const nonmatching = chromeRules.find((rule) => rule.includes(".cm-nonmatchingBracket,"));

  assert.ok(matching?.includes("cm-focused .cm-matchingBracket"));
  assert.ok(matching?.includes("--success"));
  assert.ok(nonmatching?.includes("cm-focused .cm-nonmatchingBracket"));
  assert.ok(nonmatching?.includes("--danger"));
});
