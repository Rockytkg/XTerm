import assert from "node:assert/strict";
import test from "node:test";
import { createResourceList } from "../src/services/resourceList.js";

function createList(t, invoke) {
  const previous = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return createResourceList({ resource: "scripts", normalize: (item) => item });
}

test("unreadable resources cannot be overwritten with an empty list", async (t) => {
  const calls = [];
  const list = createList(t, (command) => {
    calls.push(command);
    return "{";
  });
  await list.load();
  assert.equal(list.writable.value, false);
  await assert.rejects(list.persistNow());
  assert.deepEqual(calls, ["resource_get"]);
});

test("concurrent loads share one read and queued saves preserve edit order", async (t) => {
  const saved = [];
  let reads = 0;
  const list = createList(t, async (command, { resource, value }) => {
    assert.equal(resource, "scripts");
    if (command === "resource_get") {
      reads++;
      return '[{"code":"a"}]';
    }
    assert.equal(command, "resource_save");
    const [{ code }] = JSON.parse(value);
    if (code === "b") await new Promise((resolve) => setImmediate(resolve));
    saved.push(code);
  });
  await Promise.all([list.load(), list.load()]);
  assert.equal(reads, 1);
  list.items.value[0].code = "b";
  const first = list.persistNow();
  list.items.value[0].code = "c";
  await Promise.all([first, list.persistNow()]);
  assert.deepEqual(saved, ["b", "c"]);
});
