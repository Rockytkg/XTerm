import assert from "node:assert/strict";
import test from "node:test";
import { createResourceList } from "../src/services/resourceList.ts";
import type { TestContext } from "node:test";

function createList(t: TestContext, invoke: (command: string, payload: any) => any) {
  const previous = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke } } as unknown as Window & typeof globalThis;
  t.after(() => {
    if (previous === undefined) delete (globalThis as unknown as { window?: unknown }).window;
    else globalThis.window = previous;
  });
  return createResourceList({ resource: "scripts", normalize: (item) => item });
}

test("unreadable resources cannot be overwritten with an empty list", async (t) => {
  const calls: string[] = [];
  const list = createList(t, (command: string) => {
    calls.push(command);
    return "{";
  });
  await list.load();
  assert.equal(list.writable.value, false);
  await assert.rejects(list.persistNow());
  assert.deepEqual(calls, ["resource_get"]);
});

test("concurrent loads share one read and queued saves preserve edit order", async (t) => {
  const saved: string[] = [];
  let reads = 0;
  const list = createList(
    t,
    async (command: string, { resource, value }: { resource: string; value: string }) => {
      assert.equal(resource, "scripts");
      if (command === "resource_get") {
        reads++;
        return '[{"code":"a"}]';
      }
      assert.equal(command, "resource_save");
      const [{ code }] = JSON.parse(value);
      if (code === "b") await new Promise((resolve) => setImmediate(resolve));
      saved.push(code);
    },
  );
  await Promise.all([list.load(), list.load()]);
  assert.equal(reads, 1);
  list.items.value[0].code = "b";
  const first = list.persistNow();
  list.items.value[0].code = "c";
  await Promise.all([first, list.persistNow()]);
  assert.deepEqual(saved, ["b", "c"]);
});
