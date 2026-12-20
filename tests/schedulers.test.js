import test from "node:test";
import assert from "node:assert/strict";
import { createLatestWriter } from "../src/utils/schedulers.js";

test("slow clipboard writes keep only the newest pending text and cancel on disconnect", async () => {
  const writes = [];
  const schedule = createLatestWriter(async (text) => {
    writes.push(text);
  });
  const first = schedule("first");
  schedule("obsolete");
  schedule("last");
  assert.deepEqual(writes, ["first"]);
  await first;
  assert.deepEqual(writes, ["first", "last"]);
  const current = schedule("current");
  schedule("stale");
  schedule.cancel();
  await current;
  assert.deepEqual(writes, ["first", "last", "current"]);
});
