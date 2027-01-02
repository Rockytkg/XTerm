import assert from "node:assert/strict";
import test from "node:test";
import { undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { findNext, getSearchQuery, replaceAll, replaceNext, search } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import { editorSetup } from "../src/utils/editorSetup.ts";
import { updateSearchQuery } from "../src/utils/editorSearch.ts";

function editor(doc: string, readOnly = false): EditorView {
  let state = EditorState.create({
    doc,
    extensions: [editorSetup, search(), EditorState.readOnly.of(readOnly)],
  });
  return {
    plugin: () => null,
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = (spec as { state?: EditorState }).state ?? state.update(spec).state;
    },
  } as unknown as EditorView;
}

test("updateSearchQuery persists options, skips unchanged input and replaces regex/whole-word matches undoably", () => {
  const view = editor("cat Cat Cats");
  updateSearchQuery(view, { search: "Cat", caseSensitive: true, wholeWord: true });
  const before = view.state;
  updateSearchQuery(view, { search: "Cat" });
  assert.equal(view.state, before);
  updateSearchQuery(view, { replace: "Dog" });
  assert.ok(replaceAll(view));
  assert.equal(view.state.doc.toString(), "cat Dog Cats");

  const regexView = editor("a1 a2");
  updateSearchQuery(regexView, { search: "(", regexp: true });
  assert.equal(getSearchQuery(regexView.state).valid, false);
  updateSearchQuery(regexView, { search: "a([0-9])", replace: "b$1" });
  assert.ok(replaceAll(regexView));
  assert.equal(regexView.state.doc.toString(), "b1 b2");
  assert.ok(undo(regexView));
  assert.equal(regexView.state.doc.toString(), "a1 a2");
});

test("replaceNext advances and read-only views allow navigation but reject replacement", () => {
  const view = editor("x x");
  updateSearchQuery(view, { search: "x" });
  assert.ok(findNext(view) && replaceNext(view));
  assert.equal(view.state.doc.toString(), " x");
  assert.equal(view.state.selection.main.from, 1);

  const readOnly = editor("abc", true);
  updateSearchQuery(readOnly, { search: "b", replace: "x" });
  assert.ok(findNext(readOnly));
  assert.equal(replaceNext(readOnly), false);
  assert.equal(replaceAll(readOnly), false);
  assert.equal(readOnly.state.doc.toString(), "abc");
});
