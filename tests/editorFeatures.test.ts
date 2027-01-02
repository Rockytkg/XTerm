import { i18n } from "../src/i18n/index.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { CompletionContext } from "@codemirror/autocomplete";
import type { CompletionResult } from "@codemirror/autocomplete";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { wordFallbackCompletion, wordFallbackSource } from "../src/utils/editorCompletions.ts";
import { collectSyntaxDiagnostics } from "../src/utils/editorDiagnostics.ts";
import { PLAIN_LANGUAGE_VALUE, resolveLanguageDescription } from "../src/utils/editorLanguages.ts";
import { scriptCompletionSource } from "../src/services/scripting/scriptCompletions.ts";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function expandSnippet(apply: unknown, indentWidth = 2) {
  let state = EditorState.create({
    doc: "",
    extensions: [indentUnit.of(" ".repeat(indentWidth))],
  });
  const editor = {
    get state() {
      return state;
    },
    dispatch(transaction: { state: EditorState }) {
      state = transaction.state;
    },
  };
  (apply as (view: unknown, completion: unknown, from: number, to: number) => void)(
    editor,
    null,
    0,
    0,
  );
  return state.doc.toString();
}

const completeScript = (doc: string) =>
  scriptCompletionSource(new CompletionContext(EditorState.create({ doc }), doc.length, true));

function optionApply(result: CompletionResult | null | undefined, label: string) {
  const option = result?.options.find((item) => item.label === label);
  assert.ok(option, label);
  return (option as { apply?: unknown }).apply;
}

test("word completion fallback yields only without language autocomplete sources and syntax diagnostics flag broken JSON", async () => {
  const plainState = EditorState.create({
    doc: "alpha beta alphabet",
    extensions: [wordFallbackCompletion],
  });
  const result = wordFallbackSource(
    new CompletionContext(plainState, 5, false),
  ) as CompletionResult | null;
  assert.ok(result?.options.some((option) => option.label === "beta"));
  const languageState = EditorState.create({
    doc: plainState.doc,
    extensions: [
      wordFallbackCompletion,
      EditorState.languageData.of(() => [
        { autocomplete: () => ({ from: 0, options: [{ label: "provided" }] }) },
      ]),
    ],
  });
  assert.equal(wordFallbackSource(new CompletionContext(languageState, 5, false)), null);

  const support = await resolveLanguageDescription("config.json")!.load();
  const broken = EditorState.create({ doc: '{"a": }', extensions: [support] });
  const diagnostics = collectSyntaxDiagnostics(broken);
  assert.ok(diagnostics.length > 0);
  for (const item of diagnostics)
    assert.ok(item.severity === "error" && item.from >= 0 && item.to > item.from);
  const valid = EditorState.create({ doc: '{"a": [1, 2]}', extensions: [support] });
  assert.deepEqual(collectSyntaxDiagnostics(valid), []);
});

test("language resolution handles dotfiles, shebangs, overrides and plain text", () => {
  const header = "#!/usr/bin/env -S python3.12 -u\nprint(1)";
  assert.equal(resolveLanguageDescription("tool", "", header)?.name, "Python");
  assert.equal(resolveLanguageDescription("tool", "", "#!/bin/bash")?.name, "Shell");
  assert.equal(resolveLanguageDescription("tool.js", "", header)?.name, "JavaScript");
  assert.equal(resolveLanguageDescription("tool", PLAIN_LANGUAGE_VALUE, header), null);
  assert.equal(resolveLanguageDescription("tool", "Rust", header)?.name, "Rust");
  assert.equal(resolveLanguageDescription("/etc/.bashrc")?.name, "Shell");
  assert.equal(resolveLanguageDescription(".env.local")?.name, "Shell");
  assert.equal(resolveLanguageDescription("app/.env.production")?.name, "Shell");
  assert.equal(resolveLanguageDescription("Containerfile.dev")?.name, "Dockerfile");
  assert.equal(resolveLanguageDescription("Jenkinsfile")?.name, "Groovy");
  assert.equal(resolveLanguageDescription("notes.txt", "YAML")?.name, "YAML");
  assert.equal(resolveLanguageDescription("script.js", PLAIN_LANGUAGE_VALUE), null);
  assert.equal(resolveLanguageDescription("README"), null);
});

test("xterm method/member completions and snippets expand to valid JS in supported syntax contexts", async () => {
  const doc = "xterm.sen";
  const result = scriptCompletionSource(
    new CompletionContext(EditorState.create({ doc }), doc.length, false),
  );
  assert.ok(result && result.from === 6);
  assert.equal(expandSnippet(optionApply(result, "sendLine")), 'sendLine("show version")');
  const methods = result.options.filter((option) => option.type === "method");
  assert.ok(methods.length > 0);
  for (const option of methods) {
    const text = expandSnippet((option as { apply?: unknown }).apply);
    assert.ok(!text.includes("\\{") && !text.includes("${"), text);
    assert.doesNotThrow(() => new AsyncFunction("xterm", `return xterm.${text}`), text);
  }

  const session = completeScript("xterm.session.ho");
  assert.ok(session && session.options.some((option) => option.label === "host"));
  assert.equal(session.from, "xterm.session.".length);

  const jsSupport = await resolveLanguageDescription("script.js")!.load();
  const comment = EditorState.create({ doc: "// xterm.sen", extensions: [jsSupport] });
  assert.equal(
    scriptCompletionSource(new CompletionContext(comment, comment.doc.length, false)),
    null,
  );

  const base = completeScript("async")!;
  assert.match(
    expandSnippet(optionApply(base, "async function"), 4),
    /^async function name\(params\) \{\n {4}\n\}$/,
  );
  assert.match(expandSnippet(optionApply(base, "xterm-header")), /==XTermScript==/);
  assert.equal(completeScript("other.foo"), null);
  assert.equal(completeScript("other.xterm."), null);

  const previous = i18n.global.locale.value;
  try {
    i18n.global.locale.value = "en-US";
    const methodsEn = completeScript("xterm.");
    assert.equal(expandSnippet(optionApply(methodsEn, "confirm")), 'confirm("Continue?")');
    assert.match(expandSnippet(optionApply(completeScript("x"), "xterm-header")), /My script/);
    assert.ok(
      methodsEn?.options.every(
        (item) => item.info && !(item.info as string).startsWith("scripts."),
      ),
    );
  } finally {
    i18n.global.locale.value = previous;
  }
});
