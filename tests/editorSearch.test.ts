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

test("search options persist and unchanged input skips dispatch", () => {
  const view = editor("cat Cat Cats");
  updateSearchQuery(view, { search: "Cat", caseSensitive: true, wholeWord: true });
  const before = view.state;
  updateSearchQuery(view, { search: "Cat" });
  assert.equal(view.state, before);
  updateSearchQuery(view, { replace: "Dog" });
  assert.ok(replaceAll(view));
  assert.equal(view.state.doc.toString(), "cat Dog Cats");
});

test("regex replacement preserves captures and undoes as one edit", () => {
  const view = editor("a1 a2");
  updateSearchQuery(view, { search: "(", regexp: true });
  assert.equal(getSearchQuery(view.state).valid, false);
  updateSearchQuery(view, { search: "a([0-9])", replace: "b$1" });
  assert.ok(replaceAll(view));
  assert.equal(view.state.doc.toString(), "b1 b2");
  assert.ok(undo(view));
  assert.equal(view.state.doc.toString(), "a1 a2");
});

test("replace next advances to the next match and supports empty replacement", () => {
  const view = editor("x x");
  updateSearchQuery(view, { search: "x" });
  assert.ok(findNext(view));
  assert.ok(replaceNext(view));
  assert.equal(view.state.doc.toString(), " x");
  assert.equal(view.state.selection.main.from, 1);
});

test("read-only search permits navigation and rejects replacement", () => {
  const view = editor("abc", true);
  updateSearchQuery(view, { search: "b", replace: "x" });
  assert.ok(findNext(view));
  assert.equal(replaceNext(view), false);
  assert.equal(replaceAll(view), false);
  assert.equal(view.state.doc.toString(), "abc");
});
