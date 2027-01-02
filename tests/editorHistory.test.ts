import assert from "node:assert/strict";
import test from "node:test";
import { redo, undo } from "@codemirror/commands";
import { Compartment, EditorState } from "@codemirror/state";
import type { Extension, Transaction } from "@codemirror/state";
import { highlightActiveLine } from "@codemirror/view";
import { activeLineExtension, editorSetup } from "../src/utils/editorSetup.ts";

function createCommandTarget(content: string) {
  let state = EditorState.create({ doc: content, extensions: editorSetup });
  return {
    get state() {
      return state;
    },
    dispatch(transaction: Transaction) {
      state = transaction.state;
    },
  };
}

test("editor history can undo and redo a formatting replacement", () => {
  const target = createCommandTarget("const value={answer:42}");
  target.dispatch(
    target.state.update({
      changes: {
        from: 0,
        to: target.state.doc.length,
        insert: "const value = { answer: 42 };\n",
      },
    }),
  );

  assert.equal(undo(target), true);
  assert.equal(target.state.doc.toString(), "const value={answer:42}");
  assert.equal(redo(target), true);
  assert.equal(target.state.doc.toString(), "const value = { answer: 42 };\n");
});

test("current line highlighting can be disabled without resetting editor history", () => {
  const line = new Compartment();
  let state = EditorState.create({ extensions: [editorSetup, line.of(activeLineExtension(true))] });
  state = state.update({ changes: { from: 0, insert: "text" } }).state;
  assert.ok((line.get(state) as readonly Extension[]).includes(highlightActiveLine()));
  state = state.update({ effects: line.reconfigure(activeLineExtension(false)) }).state;
  assert.deepEqual(line.get(state), []);
  assert.ok(undo({ state, dispatch: (transaction) => (state = transaction.state) }));
  assert.equal(state.doc.length, 0);
});
