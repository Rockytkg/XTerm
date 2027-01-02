import assert from "node:assert/strict";
import test from "node:test";
import {
  createCachedPromise,
  createKeyedCache,
  createSingleFlight,
} from "../src/services/ipc/singleFlight.ts";

test("createSingleFlight shares in-flight task synchronously and releases on settle", async () => {
  let calls = 0;
  const gate = Promise.withResolvers<string>();
  const single = createSingleFlight(() => {
    calls += 1;
    return gate.promise;
  });
  const first = single();
  assert.equal(single(), first);
  assert.equal(calls, 1);
  gate.resolve("ok");
  assert.equal(await first, "ok");
  assert.notEqual(single(), first);

  const failing = createSingleFlight(() => {
    throw new Error("sync");
  });
  await assert.rejects(failing(), /sync/);
});

test("createCachedPromise keeps success, clears failure and supports manual clear", async () => {
  let calls = 0;
  let failNext = false;
  const cached = createCachedPromise(async () => {
    calls += 1;
    if (failNext) throw new Error("boom");
    return calls;
  });
  const first = cached();
  assert.equal(cached(), first);
  assert.equal(await first, 1);
  assert.equal(await cached(), 1);
  cached.clear();
  failNext = true;
  await assert.rejects(cached(), /boom/);
  failNext = false;
  assert.equal(await cached(), 3);
});

test("createKeyedCache caches per key, evicts failures and supports fallback and clear", async () => {
  const calls: string[] = [];
  const cached = createKeyedCache<string, string>({
    onError: (error) => `fallback:${(error as Error).message}`,
  });
  const loadA = () => {
    calls.push("a");
    return Promise.resolve("A");
  };
  assert.equal(await cached.get("a", loadA), "A");
  assert.equal(await cached.get("a", loadA), "A");
  cached.clear("a");

  let fail = true;
  const flaky = () => {
    calls.push("b");
    return fail ? Promise.reject(new Error("io")) : Promise.resolve("B");
  };
  assert.equal(await cached.get("b", flaky), "fallback:io");
  fail = false;
  assert.equal(await cached.get("b", flaky), "B");
  assert.deepEqual(calls, ["a", "b", "b"]);
});
