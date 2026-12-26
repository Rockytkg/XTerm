import { i18n } from "../src/i18n/index.js";
import assert from "node:assert/strict";
import test from "node:test";
import { CompletionContext } from "@codemirror/autocomplete";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { wordFallbackCompletion, wordFallbackSource } from "../src/utils/editorCompletions.js";
import { collectSyntaxDiagnostics } from "../src/utils/editorDiagnostics.js";
import { PLAIN_LANGUAGE_VALUE, resolveLanguageDescription } from "../src/utils/editorLanguages.js";
import { scriptCompletionSource } from "../src/services/scripting/scriptCompletions.js";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function expandSnippet(apply, indentWidth = 2) {
  let state = EditorState.create({
    doc: "",
    extensions: [indentUnit.of(" ".repeat(indentWidth))],
  });
  const editor = {
    get state() {
      return state;
    },
    dispatch(transaction) {
      state = transaction.state;
    },
  };
  apply(editor, null, 0, 0);
  return state.doc.toString();
}

test("word completion fallback runs only when language has no autocomplete sources", () => {
  const doc = "alpha beta alphabet";
  const plainState = EditorState.create({ doc, extensions: [wordFallbackCompletion] });
  const plainContext = new CompletionContext(plainState, 5, false);
  const result = wordFallbackSource(plainContext);
  assert.ok(result);
  assert.ok(result.options.some((option) => option.label === "beta"));

  const providedSource = () => ({ from: 0, options: [{ label: "provided" }] });
  const languageState = EditorState.create({
    doc,
    extensions: [
      wordFallbackCompletion,
      EditorState.languageData.of(() => [{ autocomplete: providedSource }]),
    ],
  });
  assert.equal(wordFallbackSource(new CompletionContext(languageState, 5, false)), null);
});

test("syntax diagnostics report non-empty ranges for broken JSON and none for valid JSON", async () => {
  const support = await resolveLanguageDescription("config.json").load();
  const broken = EditorState.create({ doc: '{"a": }', extensions: [support] });
  const diagnostics = collectSyntaxDiagnostics(broken);
  assert.ok(diagnostics.length > 0);
  for (const item of diagnostics) {
    assert.equal(item.severity, "error");
    assert.ok(item.from >= 0 && item.to > item.from && item.to <= broken.doc.length);
  }

  const valid = EditorState.create({ doc: '{"a": [1, 2]}', extensions: [support] });
  assert.deepEqual(collectSyntaxDiagnostics(valid), []);
});

test("language resolution handles dotfiles, explicit overrides, and plain text", () => {
  assert.equal(resolveLanguageDescription("/etc/.bashrc")?.name, "Shell");
  assert.equal(resolveLanguageDescription("app/.env.production")?.name, "Shell");
  assert.equal(resolveLanguageDescription("Dockerfile")?.name, "Dockerfile");
  assert.equal(resolveLanguageDescription("notes.txt", "YAML")?.name, "YAML");
  assert.equal(resolveLanguageDescription("script.js", PLAIN_LANGUAGE_VALUE), null);
  assert.equal(resolveLanguageDescription("README"), null);
});

test("xterm member completions and method snippets expand to valid JavaScript", () => {
  const state = EditorState.create({ doc: "xterm.sen" });
  const result = scriptCompletionSource(new CompletionContext(state, state.doc.length, false));
  assert.ok(result);
  const sendLine = result.options.find((option) => option.label === "sendLine");
  assert.ok(sendLine);
  assert.equal(result.from, 6);
  const expanded = expandSnippet(sendLine.apply);
  assert.equal(expanded, 'sendLine("show version")');
  assert.doesNotThrow(() => new AsyncFunction("xterm", `return await xterm.${expanded}`));

  const allMethods = result.options.filter((option) => option.type === "method");
  assert.ok(allMethods.length > 0);
  for (const option of allMethods) {
    const text = expandSnippet(option.apply);
    assert.ok(!text.includes("\\{") && !text.includes("${"), text);
    assert.doesNotThrow(() => new AsyncFunction("xterm", `return xterm.${text}`), text);
  }
});

test("session field completions and script snippets respect syntax context", async () => {
  const sessionState = EditorState.create({ doc: "xterm.session.ho" });
  const sessionResult = scriptCompletionSource(
    new CompletionContext(sessionState, sessionState.doc.length, false),
  );
  assert.ok(sessionResult.options.some((option) => option.label === "host"));
  assert.equal(sessionResult.from, "xterm.session.".length);

  const jsSupport = await resolveLanguageDescription("script.js").load();
  const commentState = EditorState.create({
    doc: "// xterm.sen",
    extensions: [jsSupport],
  });
  assert.equal(
    scriptCompletionSource(new CompletionContext(commentState, commentState.doc.length, false)),
    null,
  );

  const baseState = EditorState.create({ doc: "async", extensions: [indentUnit.of("    ")] });
  const baseResult = scriptCompletionSource(new CompletionContext(baseState, 5, false));
  const asyncFn = baseResult.options.find((option) => option.label === "async function");
  assert.ok(asyncFn);
  const expanded = expandSnippet(asyncFn.apply, 4);
  assert.match(expanded, /^async function name\(params\) \{\n {4}\n\}$/);
  assert.doesNotThrow(() => new AsyncFunction("xterm", expanded));

  const headerOption = baseResult.options.find((option) => option.label === "xterm-header");
  const header = expandSnippet(headerOption.apply);
  assert.match(header, /==XTermScript==/);
  assert.match(header, /@name\s+我的脚本/);
});

test("script suggestions follow locale and ignore unrelated members", () => {
  const complete = (doc) =>
    scriptCompletionSource(new CompletionContext(EditorState.create({ doc }), doc.length, true));
  assert.equal(complete("other.foo"), null);
  assert.equal(complete("other.xterm."), null);
  const previous = i18n.global.locale.value;
  try {
    i18n.global.locale.value = "en-US";
    const methods = complete("xterm.").options;
    assert.equal(
      expandSnippet(methods.find((item) => item.label === "confirm").apply),
      'confirm("Continue?")',
    );
    assert.match(
      expandSnippet(complete("x").options.find((item) => item.label === "xterm-header").apply),
      /My script/,
    );
    assert.ok(methods.every((item) => item.info && !item.info.startsWith("scripts.")));
  } finally {
    i18n.global.locale.value = previous;
  }
});

test("language detection respects overrides, filenames, and interpreter headers", () => {
  const header = "#!/usr/bin/env -S python3.12 -u\nprint(1)";
  assert.equal(resolveLanguageDescription("tool", "", header)?.name, "Python");
  assert.equal(resolveLanguageDescription("tool", "", "#!/bin/bash")?.name, "Shell");
  assert.equal(resolveLanguageDescription("tool.js", "", header)?.name, "JavaScript");
  assert.equal(resolveLanguageDescription("tool", PLAIN_LANGUAGE_VALUE, header), null);
  assert.equal(resolveLanguageDescription("tool", "Rust", header)?.name, "Rust");
  assert.equal(resolveLanguageDescription(".env.local")?.name, "Shell");
  assert.equal(resolveLanguageDescription("Containerfile.dev")?.name, "Dockerfile");
  assert.equal(resolveLanguageDescription("Jenkinsfile")?.name, "Groovy");
});
